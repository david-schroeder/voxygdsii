import type { Tech, TechLayer } from "@/pdk/tech";

import type { CellLibrary } from "./cell-library";
import { BLOCK, COVERAGE_WGSL, WORKGROUP_BLOCKS } from "./coverage.wgsl";
import {
  blockFormatOf,
  blockGridOf,
  blockParts,
  keepBlocks,
  ROW_BYTES,
  type MapBlocks,
} from "./map-blocks";
import { BLOCK_SIDE } from "./near-maps.wgsl";
import {
  TILE_BITS,
  type BatchGrid,
  type Extent,
  type LayerGrid,
  type TileArea,
} from "./loose-layers";
import { MacroStamps } from "./macro-stamps";
import type { Macro } from "./macros";
import { compileShaders } from "./shaders";
import { checkSize, edgesOf, trackNumbers, type ShapesOnGpu } from "./sorter";

/** Most memory that the maps of a layout may take. Larger layouts get coarser ones. */
const MAX_BYTES = 256e6;
/** Versions of each map. In each one, squares are twice as wide as in the one before. */
const LEVELS = 6;
/** Maps are a multiple of this wide and high, so that even the coarsest has whole blocks. */
const SIZE_STEP = BLOCK * 2 ** (LEVELS - 1);
/** Size of the shader's struct `Sizes`. */
const SIZES_BYTES = 160;
/** Where `Sizes.first` is, counted in numbers. */
const FIRST_NUMBER = 18;

// Ends of a via that metal covers.
const COVERED_TOP = 1;
const COVERED_BOTTOM = 2;

/**
 * How to map which share of each square of a layer is covered by its shapes. Rays from far away
 * read these maps instead of searching the shapes. All layers have a map of the same size.
 */
export interface CoveragePlan {
  /** The finest squares are 2 ** squareBits grid units wide. */
  squareBits: number;
  /** Where the maps start, in grid units from the corner of the first site. */
  corner: [x: number, y: number];
  /** Number of squares side by side and on top of each other in the finest version. */
  width: number;
  height: number;
}

/** Stands in for the maps of layouts that have none. */
export const NO_MAPS: CoveragePlan = {
  ...{ squareBits: 0, corner: [0, 0], width: SIZE_STEP, height: SIZE_STEP },
};

/** A layer that gets a map, and how wide its bins are. */
type PlannedLayer = Pick<LayerGrid, "layer" | "binBits">;

/**
 * Plans the maps for an extent, with as fine squares as there is memory for. It counts those
 * maps that are needed while no layer is hidden.
 */
export function planCoverage(
  loose: PlannedLayer[],
  extent: Extent,
  library: Pick<CellLibrary, "tech" | "nmPerUnit">,
  bytesPerSquare: number,
  largestSize: number,
): CoveragePlan {
  const nothing: ReadonlySet<number> = new Set();
  // The narrowest wires are about 8 times narrower than these squares.
  const flat = mappedLayers(loose, library, Infinity, nothing).map((index) => loose[index]);
  let squareBits = Math.min(...(flat.length > 0 ? flat : loose).map(({ binBits }) => binBits)) - 1;
  for (; ; squareBits++) {
    // Tiles have to consist of whole blocks.
    if (squareBits > TILE_BITS - Math.log2(BLOCK)) throw new Error("The layout is too large");
    const square = 2 ** squareBits;
    const step = square * BLOCK;
    const corner = [extent[0], extent[1]].map((v) => Math.floor(v / step) * step);
    const [width, height] = corner.map((v, axis) => {
      const squares = (extent[axis + 2] - v) / square;
      return Math.max(Math.ceil(squares / SIZE_STEP), 1) * SIZE_STEP;
    });
    const maps = mappedLayers(loose, library, squareBits, nothing).length;
    const bytes = maps * mapBytes(width, height, bytesPerSquare);
    if (bytes <= MAX_BYTES && Math.max(width, height) <= largestSize) {
      return { squareBits, corner: [corner[0], corner[1]], width, height };
    }
  }
}

/**
 * Finds the layers that rays need a map of, as indices into `loose`. Vias with metal on both ends
 * only do if they are taller than a square is wide. The metal hides most of the others, and
 * colors are as close to those of the real shapes without them. `hidden` has indices into
 * `Tech.layers`.
 */
export function mappedLayers(
  loose: Pick<LayerGrid, "layer">[],
  { tech, nmPerUnit }: Pick<CellLibrary, "tech" | "nmPerUnit">,
  squareBits: number,
  hidden: ReadonlySet<number>,
): number[] {
  return [...loose.keys()].filter((index) => {
    const { layer } = loose[index];
    if (hidden.has(layer)) return false;
    const isCovered = coveredEnds(tech, layer, hidden) === (COVERED_TOP | COVERED_BOTTOM);
    return !isCovered || tech.layers[layer].thickness > 2 ** squareBits * nmPerUnit;
  });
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

/** One version of a map in the page's memory, in the texture's format. */
interface MapLevel {
  data: Uint8Array<ArrayBuffer>;
  bytesPerRow: number;
  /** Size in squares. */
  width: number;
  height: number;
}

/** A map in the page's memory. */
export interface StoredMap {
  finest: MapBlocks;
  /** Each version has squares that are twice as wide as in the one before. */
  coarser: MapLevel[];
}

/** A map that is being drawn. */
export interface Drawing {
  /** The shares of squares in the next coarser version, and the finest version's texture. */
  coarser: GPUBuffer;
  data: GPUBuffer;
}

/** The shader's entry points. */
const STEPS = [
  "measure",
  "halve",
  "addTiles",
  "addCopies",
  "measureCells",
  "addCells",
  "pack",
] as const;
type Step = (typeof STEPS)[number];
interface StepOptions {
  plan: CoveragePlan;
  /** The shapes that it needs, if any, and how their tiles are arranged. */
  grid?: BatchGrid;
  shapes?: ShapesOnGpu;
  /** The first square, and the number of squares side by side and on top of each other. */
  region?: [x: number, y: number, width: number, height: number];
  /** By the number of their binding. */
  buffers: [number, GPUBuffer][];
  /** How many workgroups to run. */
  groups: [x: number, y: number, z: number];
}

/** Draws the maps on the GPU, from sorted shapes. */
export class CoverageMapper {
  /** Bytes per square. Compressed textures take half as much, but not every GPU has them. */
  private readonly bytesPerSquare: number;
  private readonly format: GPUTextureFormat;
  /** Done once the shaders are compiled. Nothing can be drawn before that. */
  readonly ready: Promise<void>;
  private pipelines!: Record<Step, GPUComputePipeline>;
  constructor(private readonly device: GPUDevice) {
    const isCompressed = device.features.has("texture-compression-bc");
    this.bytesPerSquare = isCompressed ? 0.5 : 1;
    this.format = isCompressed ? "bc4-r-unorm" : "r8unorm";
    const constants = { COMPRESSED: isCompressed ? 1 : 0 };
    this.ready = compileShaders(device, COVERAGE_WGSL, [...STEPS], constants).then(
      (pipelines) => void (this.pipelines = pipelines),
    );
  }

  plan(
    loose: PlannedLayer[],
    extent: Extent,
    library: Pick<CellLibrary, "tech" | "nmPerUnit">,
  ): CoveragePlan {
    const { maxTextureDimension2D } = this.device.limits;
    return planCoverage(loose, extent, library, this.bytesPerSquare, maxTextureDimension2D);
  }

  /** Starts an empty map. */
  start(plan: CoveragePlan): Drawing {
    const { columns, rows, bytesPerRow, lines } = this.levelOf(plan, 0);
    const { STORAGE, COPY_SRC } = GPUBufferUsage;
    return {
      coarser: this.createBuffer(columns * rows * 8, STORAGE),
      data: this.createBuffer(bytesPerRow * lines, STORAGE | COPY_SRC),
    };
  }

  /** Gets ready to draw macros at all their places. `area` has the tiles of the design. */
  stampMacros(
    plan: CoveragePlan,
    area: TileArea,
    macros: Pick<Macro, "extent" | "copies">[],
  ): MacroStamps {
    return new MacroStamps(this.device, this, plan, area, macros);
  }

  /** Draws some tiles on the finest version of a map. */
  draw({ coarser, data }: Drawing, plan: CoveragePlan, grid: BatchGrid, shapes: ShapesOnGpu): void {
    const encoder = this.device.createCommandEncoder();
    const blocks = 2 ** (TILE_BITS - plan.squareBits) / BLOCK;
    const groups = Math.ceil(blocks / WORKGROUP_BLOCKS);
    const free = this.run(encoder, "measure", {
      ...{ plan, grid, shapes },
      buffers: [
        [6, coarser],
        [7, data],
      ],
      groups: [groups, groups, shapes.tileCount],
    });
    this.device.queue.submit([encoder.finish()]);
    free();
  }

  /**
   * Runs a step for the finest version of a map. `region` has the squares to add up. Returns what
   * frees its memory, once the work is submitted.
   */
  run(encoder: GPUCommandEncoder, step: Step, options: StepOptions): () => void {
    const { plan, grid, shapes, region = [0, 0, 0, 0], buffers, groups } = options;
    const { wires, boxes } = shapes?.onGpu ?? { wires: null, boxes: null };
    const tracks = grid ? shapeNumbers(grid) : [];
    const numbers = [
      ...plan.corner.map((v) => v / (BLOCK * 2 ** plan.squareBits)),
      ...[...(grid?.bins ?? [0, 0]), wires ? 1 : 0, boxes ? 1 : 0],
      ...tracks,
    ];
    // Stands in for the lists that the tiles don't have.
    const nothing = this.createBuffer(16, GPUBufferUsage.STORAGE);
    const own: [number, GPUBuffer][] = [];
    if (shapes) {
      const lists = [wires?.starts, wires?.wires, boxes?.starts, boxes?.pieces];
      lists.forEach((list, i) => own.push([i + 1, list ?? nothing]));
      own.push([8, shapes.tiles]);
    }
    const pipeline = this.pipelines[step];
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    const temporary = [nothing];
    // Large chips have more tiles than there can be workgroups along one axis.
    const most = this.device.limits.maxComputeWorkgroupsPerDimension;
    const [across, up, count] = groups;
    for (let first = 0; first < count; first += most) {
      const sizes = this.createSizes(plan, 0, numbers, region, first);
      temporary.push(sizes);
      pass.setBindGroup(0, this.createGroup(pipeline, [[0, sizes], ...own, ...buffers]));
      pass.dispatchWorkgroups(across, up, Math.min(count - first, most));
    }
    pass.end();
    // Work that was submitted still finishes.
    return () => temporary.forEach((buffer) => buffer.destroy());
  }

  /** Makes the coarser versions of a map, and moves all of it to the page's memory. */
  async finish(drawing: Drawing, plan: CoveragePlan): Promise<StoredMap> {
    const { device } = this;
    const { STORAGE, COPY_SRC, COPY_DST, MAP_READ } = GPUBufferUsage;
    const encoder = device.createCommandEncoder();
    const levels = Array.from({ length: LEVELS }, (_, level) => this.levelOf(plan, level));
    const parts = blockParts(plan);
    const format = blockFormatOf(this.bytesPerSquare < 1);
    const blockBytes = format.rows * format.bytesPerRow;
    const total = levels
      .slice(1)
      .reduce(
        (sum, { bytesPerRow, lines }) => sum + bytesPerRow * lines,
        parts.length * blockBytes,
      );
    const copy = this.createBuffer(total, MAP_READ | COPY_DST);
    const temporary = [drawing.coarser, drawing.data, copy];
    // Buffers can't be cut into blocks, but textures can.
    const whole = device.createTexture({
      ...{ size: [plan.width, plan.height], format: this.format },
      usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC,
    });
    const [{ bytesPerRow }] = levels;
    const source = { buffer: drawing.data, bytesPerRow };
    encoder.copyBufferToTexture(source, { texture: whole }, [plan.width, plan.height]);
    const squaresPerRow = BLOCK_SIDE / format.rows;
    for (const [i, { from, to, size }] of parts.entries()) {
      const offset =
        i * blockBytes +
        (to[1] / squaresPerRow) * format.bytesPerRow +
        (to[0] * format.rowBytes) / BLOCK_SIDE;
      encoder.copyTextureToBuffer(
        { texture: whole, origin: from },
        { buffer: copy, offset, bytesPerRow: format.bytesPerRow },
        size,
      );
    }
    let finer = drawing.coarser;
    let at = parts.length * blockBytes;
    for (const [i, { columns, rows, bytesPerRow, lines }] of levels.slice(1).entries()) {
      const sizes = this.createSizes(plan, i + 1, []);
      const coarser = this.createBuffer(columns * rows * 8, STORAGE);
      const data = this.createBuffer(bytesPerRow * lines, STORAGE | COPY_SRC);
      temporary.push(sizes, coarser, data);
      const pass = encoder.beginComputePass();
      pass.setPipeline(this.pipelines.halve);
      pass.setBindGroup(
        0,
        this.createGroup(this.pipelines.halve, [
          [0, sizes],
          [5, finer],
          [6, coarser],
          [7, data],
        ]),
      );
      const groups = [columns, rows].map((blocks) => Math.ceil(blocks / WORKGROUP_BLOCKS));
      pass.dispatchWorkgroups(groups[0], groups[1]);
      pass.end();
      finer = coarser;
      encoder.copyBufferToBuffer(data, 0, copy, at, bytesPerRow * lines);
      at += bytesPerRow * lines;
    }
    device.queue.submit([encoder.finish()]);
    whole.destroy();
    await copy.mapAsync(GPUMapMode.READ);
    const all = new Uint8Array(copy.getMappedRange());
    const finest = keepBlocks(blockGridOf(plan), format, all);
    at = parts.length * blockBytes;
    const others = all.slice(at);
    temporary.forEach((buffer) => buffer.destroy());

    at = 0;
    return {
      finest,
      coarser: levels.slice(1).map(({ columns, rows, bytesPerRow, lines }) => {
        const data = others.subarray(at, (at += bytesPerRow * lines));
        return { data, bytesPerRow, width: columns * BLOCK, height: rows * BLOCK };
      }),
    };
  }

  /**
   * Creates a texture with room for so many maps. It leaves out the finest version, which takes three
   * quarters of the memory. `NearMaps` has what the camera needs of it.
   */
  createTexture({ width, height }: CoveragePlan, count: number): GPUTexture {
    const { TEXTURE_BINDING, COPY_SRC, COPY_DST } = GPUTextureUsage;
    return this.device.createTexture({
      label: "coverage",
      size: [width / 2, height / 2, count],
      format: this.format,
      mipLevelCount: LEVELS - 1,
      usage: TEXTURE_BINDING | COPY_SRC | COPY_DST,
    });
  }

  /** Copies a map to a layer of such a texture. */
  write(texture: GPUTexture, index: number, { coarser }: StoredMap): void {
    for (const [mipLevel, { data, bytesPerRow, width, height }] of coarser.entries()) {
      this.device.queue.writeTexture(
        { texture, mipLevel, origin: [0, 0, index] },
        data,
        { bytesPerRow },
        [width, height],
      );
    }
  }
  /** Size of a single layer's map in the texture, in bytes. */
  sizeOf({ width, height }: CoveragePlan): number {
    return mapBytes(width / 2, height / 2, this.bytesPerSquare);
  }

  /** Size of a version of a map, in blocks, and how its data is arranged. */
  private levelOf({ width, height }: CoveragePlan, level: number) {
    const [columns, rows] = [width, height].map((v) => v / BLOCK / 2 ** level);
    const blockBytes = BLOCK * BLOCK * this.bytesPerSquare;
    // Compressed textures come in rows of blocks, and others in rows of squares.
    const lines = this.bytesPerSquare < 1 ? rows : rows * BLOCK;
    const lineBytes = (columns * blockBytes * rows) / lines;
    return { columns, rows, lines, bytesPerRow: Math.ceil(lineBytes / ROW_BYTES) * ROW_BYTES };
  }

  /** Creates the shader's `Sizes`. */
  private createSizes(
    plan: CoveragePlan,
    level: number,
    others: number[],
    region: number[] = [],
    first = 0,
  ): GPUBuffer {
    const { columns, rows, bytesPerRow } = this.levelOf(plan, level);
    const sizes = new Int32Array(SIZES_BYTES / 4);
    sizes.set([columns, rows, bytesPerRow / 4, plan.squareBits, ...others]);
    sizes.set(region, SIZES_BYTES / 4 - 4);
    sizes[FIRST_NUMBER] = first;
    const { UNIFORM, COPY_DST } = GPUBufferUsage;
    const buffer = this.createBuffer(sizes.byteLength, UNIFORM | COPY_DST);
    this.device.queue.writeBuffer(buffer, 0, sizes);
    return buffer;
  }

  private createBuffer(bytes: number, usage: number): GPUBuffer {
    const size = Math.max(bytes, 16);
    checkSize(this.device, size);
    return this.device.createBuffer({ size, usage });
  }

  private createGroup(pipeline: GPUComputePipeline, buffers: [number, GPUBuffer][]): GPUBindGroup {
    return this.device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: buffers.map(([binding, buffer]) => ({ binding, resource: { buffer } })),
    });
  }
}

/** The part of the shader's `Sizes` that describes the tracks of a layer. */
function shapeNumbers({ tracks }: LayerGrid): number[] {
  if (!tracks) return [];
  const { repeat } = tracks;
  return [
    ...trackNumbers(tracks),
    ...[repeat?.length ?? 0, repeat?.step ?? 1, 0, 0],
    ...edgesOf(tracks.tracks),
  ];
}
