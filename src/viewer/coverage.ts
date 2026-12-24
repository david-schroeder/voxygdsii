import type { Tech, TechLayer } from "@/pdk/tech";

import type { CellLibrary } from "./cell-library";
import { BLOCK, COVERAGE_WGSL, WORKGROUP_BLOCKS } from "./coverage.wgsl";
import type { Layout } from "./layout";
import type { LooseLayer } from "./loose-layers";
import { checkSize } from "./sorter";

/** Most memory that the maps of a layout may take. Larger layouts get coarser ones. */
const MAX_BYTES = 256e6;
/** Versions of each map. In each one, squares are twice as wide as in the one before. */
const LEVELS = 6;
/** Maps are a multiple of this wide and high, so that even the coarsest has whole blocks. */
const SIZE_STEP = BLOCK * 2 ** (LEVELS - 1);
/** Rows of texture data have to start at multiples of this many bytes. */
const ROW_BYTES = 256;

// Ends of a via that metal covers.
const COVERED_TOP = 1;
const COVERED_BOTTOM = 2;

/** The lists of a layer that rays search, in GPU memory. Null if it has no such shapes. */
export interface LooseLists {
  /** As in `SortedWires`. */
  wires: { starts: GPUBufferBinding; wires: GPUBufferBinding } | null;
  /** As in `SortedBoxes`. */
  boxes: { starts: GPUBufferBinding; pieces: GPUBufferBinding } | null;
}

/**
 * How to map which share of each square of a layer is covered by its shapes. Rays from far away
 * read these maps instead of searching the shapes.
 */
export interface CoveragePlan {
  /** Which of the layout's loose layers have a map. */
  layers: number[];
  /** The finest squares are 2 ** squareBits grid units wide. */
  squareBits: number;
  /** Number of squares side by side and on top of each other in the finest version. */
  width: number;
  height: number;
}

/**
 * Plans the maps of all layers that aren't hidden. Vias with metal on both ends only get one if
 * they are taller than a square is wide. The metal hides most of the others, and colors are as
 * close to those of the real shapes without them. `hidden` has indices into `Tech.layers`.
 */
export function planCoverage(
  loose: LooseLayer[],
  { tech, nmPerUnit }: Pick<CellLibrary, "tech" | "nmPerUnit">,
  bytesPerSquare: number,
  largestSize: number,
  hidden: ReadonlySet<number> = new Set(),
): CoveragePlan {
  const visible = [...loose.keys()].filter((index) => !hidden.has(loose[index].layer));
  const always = visible.filter(
    (index) => coveredEnds(tech, loose[index].layer, hidden) !== (COVERED_TOP | COVERED_BOTTOM),
  );
  if (always.length === 0) {
    return { layers: [], squareBits: 0, width: SIZE_STEP, height: SIZE_STEP };
  }
  // The narrowest wires are about 8 times narrower than these squares.
  let squareBits = Math.min(...always.map((index) => loose[index].bins.bits)) - 1;
  for (; ; squareBits++) {
    const square = 2 ** squareBits;
    const layers = visible.filter(
      (index) =>
        always.includes(index) || tech.layers[loose[index].layer].thickness > square * nmPerUnit,
    );
    const [width, height] = (["width", "height"] as const).map((side) => {
      const squares = Math.max(...layers.map((index) => loose[index].bins[side])) / square;
      return Math.max(Math.ceil(squares / SIZE_STEP), 1) * SIZE_STEP;
    });
    const bytes = layers.length * mapBytes(width, height, bytesPerSquare);
    if (bytes <= MAX_BYTES && Math.max(width, height) <= largestSize) {
      return { layers, squareBits, width, height };
    }
  }
}

/** Size of a map with all its versions. All coarser ones together add a third. */
function mapBytes(width: number, height: number, bytesPerSquare: number): number {
  return (width * height * bytesPerSquare * 4) / 3;
}

/**
 * Which ends of a via can't be seen because of the metal there, as the shader has it: 1 for the
 * top, plus 2 for the bottom. It is 0 for all layers that aren't vias.
 */
export function coveredEnds({ layers }: Tech, layer: number, hidden: ReadonlySet<number>): number {
  const { tracks, bottom } = layers[layer];
  // Vias lie on the tracks of the metal above, so they name that layer.
  if (!tracks || !("of" in tracks)) return 0;
  const isCovered = (isMetal: (layer: TechLayer) => boolean) =>
    !hidden.has(layers.findIndex(isMetal));
  const above = isCovered(({ name }) => name === tracks.of);
  const below = isCovered((metal) => Math.abs(metal.bottom + metal.thickness - bottom) < 0.001);
  return (above ? COVERED_TOP : 0) | (below ? COVERED_BOTTOM : 0);
}

/** Draws the maps on the GPU, from the sorted shapes. */
export class CoverageMapper {
  /** Bytes per square. Compressed textures take half as much, but not every GPU has them. */
  private readonly bytesPerSquare: number;
  private readonly format: GPUTextureFormat;
  private readonly measure: GPUComputePipeline;
  private readonly halve: GPUComputePipeline;

  constructor(private readonly device: GPUDevice) {
    const isCompressed = device.features.has("texture-compression-bc");
    this.bytesPerSquare = isCompressed ? 0.5 : 1;
    this.format = isCompressed ? "bc4-r-unorm" : "r8unorm";
    const shader = device.createShaderModule({ code: COVERAGE_WGSL });
    [this.measure, this.halve] = ["measure", "halve"].map((entryPoint) =>
      device.createComputePipeline({
        layout: "auto",
        compute: { module: shader, entryPoint, constants: { COMPRESSED: isCompressed ? 1 : 0 } },
      }),
    );
  }

  plan({ loose, library }: Layout, hidden: ReadonlySet<number>): CoveragePlan {
    const { maxTextureDimension2D } = this.device.limits;
    return planCoverage(loose, library, this.bytesPerSquare, maxTextureDimension2D, hidden);
  }

  /** Size of a single layer's map, in bytes. */
  sizeOf({ width, height }: CoveragePlan): number {
    return mapBytes(width, height, this.bytesPerSquare);
  }

  /** Creates an empty texture for the maps, with one layer for each. */
  createTexture({ layers, width, height }: CoveragePlan): GPUTexture {
    return this.device.createTexture({
      label: "coverage",
      size: [width, height, Math.max(layers.length, 1)],
      format: this.format,
      mipLevelCount: LEVELS,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
  }

  /** Draws all versions of a layer's map. `index` is its place in the plan. */
  draw(
    texture: GPUTexture,
    index: number,
    { squareBits, width, height }: CoveragePlan,
    layer: LooseLayer,
    { wires, boxes }: LooseLists,
  ): void {
    const { device } = this;
    const encoder = device.createCommandEncoder();
    const temporary: GPUBuffer[] = [];
    const createBuffer = (size: number, usage: number) => {
      checkSize(device, size);
      const buffer = device.createBuffer({ size, usage });
      temporary.push(buffer);
      return buffer;
    };
    const { STORAGE, UNIFORM, COPY_SRC, COPY_DST } = GPUBufferUsage;
    // Stands in for the lists that the layer doesn't have.
    const nothing = { buffer: createBuffer(16, STORAGE) };
    let finer: GPUBufferBinding = nothing;
    for (let level = 0; level < LEVELS; level++) {
      const columns = width / BLOCK / 2 ** level;
      const rows = height / BLOCK / 2 ** level;
      const blockBytes = BLOCK * BLOCK * this.bytesPerSquare;
      // Compressed textures come in rows of blocks, and others in rows of squares.
      const lines = this.bytesPerSquare < 1 ? rows : rows * BLOCK;
      const lineBytes = (columns * blockBytes * rows) / lines;
      const bytesPerRow = Math.ceil(lineBytes / ROW_BYTES) * ROW_BYTES;
      const sizes = new Int32Array(32);
      sizes.set([columns, rows, bytesPerRow / 4, squareBits]);
      sizes.set(shapeSizes(layer), 4);
      const uniform = createBuffer(sizes.byteLength, UNIFORM | COPY_DST);
      device.queue.writeBuffer(uniform, 0, sizes);
      const coarser = { buffer: createBuffer(Math.max(columns * rows * 8, 16), STORAGE) };
      const data = createBuffer(bytesPerRow * lines, STORAGE | COPY_SRC);

      const pipeline = level === 0 ? this.measure : this.halve;
      const lists = [wires?.starts, wires?.wires, boxes?.starts, boxes?.pieces];
      const inputs: [number, GPUBufferBinding][] =
        level === 0
          ? lists.map((list, i) => [i + 1, list ?? nothing] as [number, GPUBufferBinding])
          : [[5, finer]];
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(
        0,
        device.createBindGroup({
          layout: pipeline.getBindGroupLayout(0),
          entries: [
            [0, { buffer: uniform }] as const,
            ...inputs,
            [6, coarser] as const,
            [7, { buffer: data }] as const,
          ].map(([binding, resource]) => ({ binding, resource })),
        }),
      );
      pass.dispatchWorkgroups(
        Math.ceil(columns / WORKGROUP_BLOCKS),
        Math.ceil(rows / WORKGROUP_BLOCKS),
      );
      pass.end();
      encoder.copyBufferToTexture(
        { buffer: data, bytesPerRow },
        { texture, mipLevel: level, origin: [0, 0, index] },
        [columns * BLOCK, rows * BLOCK],
      );
      finer = coarser;
    }
    device.queue.submit([encoder.finish()]);
    // Work that was submitted still finishes.
    temporary.forEach((buffer) => buffer.destroy());
  }
}

/** The part of the shader's `Sizes` that describes the shapes of a layer. */
function shapeSizes({ bins, wires, boxes }: LooseLayer): number[] {
  const grid = [bins.bits, bins.columns, boxes ? bins.rows : 0];
  if (!wires) return grid;
  const { tracks, trackCount, origin, repeat } = wires;
  const { direction, period, width, offsets } = tracks;
  const isHorizontal = direction === "horizontal";
  const [along, across] = isHorizontal ? [bins.x, bins.y] : [bins.y, bins.x];
  return [
    ...[...grid, trackCount, isHorizontal ? 0 : 1, origin.along - along, period, width],
    ...[offsets.length, repeat?.length ?? 0, repeat?.step ?? 1, 0],
    ...offsets.map((offset) => origin.across - across + offset - width / 2),
  ];
}
