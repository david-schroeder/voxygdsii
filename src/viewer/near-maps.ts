import type { CoveragePlan } from "./coverage";
import { TILE_SIZE, type LayerGrid, type LooseLayer, type TileArea } from "./loose-layers";
import type { Box } from "./drawings";
import {
  BLOCK_SIDE,
  BLOCK_SQUARES,
  BORDER,
  EMPTY_BLOCK,
  MAX_MAPPED_LAYERS,
  NEAR_LEVELS,
  NEAR_MAPS_WGSL,
  NEAR_PIXELS,
  WINDOW,
} from "./near-maps.wgsl";
import { BLOCK, WORKGROUP_BLOCKS } from "./coverage.wgsl";
import { GpuTimer } from "./gpu-timer";
import { edgesOf, trackNumbers } from "./sorter";
import type { TileCache, TilePart } from "./tile-cache";
import { squaresInView, type Eye, type Heights } from "./tiles-in-view";

/** The most blocks to draw per frame. */
const MOST_BLOCKS = 64;
/** Drawing blocks may take about so long per frame, in ms. */
const TIME_PER_FRAME = 4;
/** How long a block takes until that is known, in ms. */
const EXPECTED_TIME = 0.1;
/**
 * There is room for one block per so many pixels of the image, and for some more. Views from a flat
 * angle need the most, which is about three quarters of that.
 */
const PIXELS_PER_BLOCK = 950 * NEAR_PIXELS ** 2;
/** The least number of blocks side by side in the texture. */
const LEAST_ACROSS = 8;
/** Rows of texture data have to start at multiples of this many bytes. */
const ROW_BYTES = 256;

/** The finest squares are 2 ** -5 times as wide as the smallest bins of metal. That is 8 nm in ASAP7. */
const SQUARES_PER_BIN = 5;

// Sizes of the WGSL structs, in numbers.
const LAYERS_HEADER = 4;
const LAYER_NUMBERS = 24;
const BLOCK_NUMBERS = 6;
const PART_NUMBERS = 12;
const NEAR_HEADER = 4;
const NEAR_LEVEL_NUMBERS = 4;
const NEAR_NUMBERS = NEAR_HEADER + NEAR_LEVELS * NEAR_LEVEL_NUMBERS;

/** Which widths of squares the maps near the camera have. */
export interface NearPlan {
  /** The finest squares are 2 ** squareBits grid units wide. */
  squareBits: number;
  /** Each of the others is twice as wide as the one before. */
  levels: number;
}

/**
 * Plans maps that are finer than those of the whole layout. `mapped` are the layers that have one, as
 * indices into `loose`.
 */
export function planNearMaps(
  loose: LayerGrid[],
  mapped: number[],
  { squareBits: coarser }: CoveragePlan,
): NearPlan {
  if (mapped.length === 0) return { squareBits: coarser, levels: 0 };
  const layers = mapped.map((index) => loose[index]);
  const metal = layers.filter(({ tracks }) => tracks);
  const bits = (metal.length > 0 ? metal : layers).map(({ binBits }) => binBits);
  const finest = Math.min(...bits) - SQUARES_PER_BIN;
  const levels = Math.min(Math.max(coarser - finest, 0), NEAR_LEVELS);
  return { squareBits: coarser - levels, levels };
}

/** A block that rays need. */
interface WantedBlock {
  key: number;
  level: number;
  /** Counts blocks of this level from the corner of the first site. */
  x: number;
  y: number;
  parts: TilePart[];
}

/**
 * Maps of how much of each square is covered, like those of the whole layout, but with finer squares
 * and only where the camera needs them. The GPU draws them in blocks from the tiles in its memory.
 *
 * However far away the camera is, it sees about the same number of blocks, because the squares are
 * always one to three pixels wide. So all widths of squares share the room for a fixed number.
 */
export class NearMaps {
  /** One layer for each map. */
  readonly texture: GPUTexture;
  /** Where the blocks are in it. The shader calls it `nearWindow`. */
  readonly window: GPUTexture;
  /** The WGSL struct `NearMaps`. */
  readonly uniforms: GPUBuffer;
  private readonly layerCount: number;
  private readonly pipeline: GPUComputePipeline;
  private readonly layers: GPUBuffer;
  private readonly blocks: GPUBuffer;
  private readonly drawn: GPUBuffer;
  private parts: GPUBuffer;
  private readonly timer: GpuTimer | null;
  private readonly bytesPerRow: number;
  private readonly rows: number;
  /** Where each block is in the texture, by its key. The ones that rays needed last are at the end. */
  private readonly slots = new Map<number, number>();
  private readonly freeSlots: number[];
  /** Whether rays need more blocks than those that were found last. */
  private hasMore = false;
  /** Blocks without any shapes. */
  private readonly empty = new Set<number>();
  /** The lowest corner of each level's window, in blocks. */
  private readonly corners: [x: number, y: number][];
  private timePerBlock = EXPECTED_TIME;
  private latestTime: Promise<number> | null = null;

  constructor(
    private readonly device: GPUDevice,
    private readonly tiles: TileCache,
    private readonly area: TileArea,
    readonly plan: NearPlan,
    loose: { place: number; layer: LooseLayer }[],
    readonly across: number,
  ) {
    const layerCount = loose.length;
    this.layerCount = layerCount;
    const isCompressed = device.features.has("texture-compression-bc");
    const side = across * BLOCK_SIDE;
    this.texture = device.createTexture({
      label: "near maps",
      size: [side, side, Math.max(layerCount, 1)],
      format: isCompressed ? "bc4-r-unorm" : "r8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    this.window = device.createTexture({
      label: "window of blocks",
      size: [WINDOW, WINDOW, NEAR_LEVELS],
      format: "r16uint",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    this.freeSlots = Array.from({ length: across * across }, (_, i) => i).reverse();
    this.corners = Array.from({ length: plan.levels }, () => [0, 0]);
    // Compressed textures come in rows of blocks, and others in rows of squares.
    this.rows = isCompressed ? BLOCK_SIDE / BLOCK : BLOCK_SIDE;
    const rowBytes = isCompressed ? (BLOCK_SIDE / BLOCK) * 8 : BLOCK_SIDE;
    this.bytesPerRow = Math.ceil(rowBytes / ROW_BYTES) * ROW_BYTES;

    const { UNIFORM, STORAGE, COPY_SRC, COPY_DST } = GPUBufferUsage;
    const create = (label: string, size: number, usage: number) =>
      device.createBuffer({ label, size, usage });
    this.uniforms = create("near maps", NEAR_NUMBERS * 4, UNIFORM | COPY_DST);
    this.layers = create(
      "mapped layers",
      (LAYERS_HEADER + MAX_MAPPED_LAYERS * LAYER_NUMBERS) * 4,
      UNIFORM | COPY_DST,
    );
    this.blocks = create("blocks to draw", MOST_BLOCKS * BLOCK_NUMBERS * 4, STORAGE | COPY_DST);
    this.parts = this.createParts(256);
    const drawnBytes = MOST_BLOCKS * Math.max(layerCount, 1) * this.rows * this.bytesPerRow;
    this.drawn = create("drawn blocks", drawnBytes, STORAGE | COPY_SRC);
    device.queue.writeBuffer(this.layers, 0, this.describe(loose));

    const shader = device.createShaderModule({ code: NEAR_MAPS_WGSL });
    this.pipeline = device.createComputePipeline({
      layout: "auto",
      compute: {
        ...{ module: shader, entryPoint: "draw" },
        constants: { COMPRESSED: isCompressed ? 1 : 0 },
      },
    });
    this.timer = GpuTimer.create(device, 1);
  }

  /** How many blocks should be side by side in the texture for an image of this size. */
  static acrossFor(width: number, height: number): number {
    const across = Math.ceil(Math.sqrt((width * height) / PIXELS_PER_BLOCK)) + 1;
    return Math.max(across, LEAST_ACROSS);
  }

  /** Size in GPU memory, in bytes. */
  get bytes(): number {
    const { width, height, depthOrArrayLayers, format } = this.texture;
    const share = format === "r8unorm" ? 1 : 0.5;
    return width * height * depthOrArrayLayers * share + this.drawn.size;
  }

  /**
   * Finds blocks that rays need which aren't drawn yet, the closest first, and as many as can be drawn
   * at once. `position` is in grid units, and `pixelWidth` the width of a pixel at a depth of 1. Around
   * the distances where the width of the squares changes, rays use both, up to a factor of `mix`.
   */
  find(eye: Eye, pixelWidth: number, mix: number, heights: Heights): WantedBlock[] {
    const { plan, area, slots, corners } = this;
    const missing: (WantedBlock & { depth: number })[] = [];
    let present = 0;
    for (let level = 0; level < plan.levels; level++) {
      const square = 2 ** (plan.squareBits + level);
      const size = square * BLOCK_SQUARES;
      const [narrowest, widest] = [square / NEAR_PIXELS, (2 * square) / NEAR_PIXELS];
      const scale = TILE_SIZE / size;
      const [x, y] = [area.x, area.y].map((v) => Math.floor(v * scale));
      const columns = Math.ceil((area.x + area.columns) * scale) - x;
      const rows = Math.ceil((area.y + area.rows) * scale) - y;
      const range: [number, number] = [narrowest / mix / pixelWidth, (widest * mix) / pixelWidth];
      const seen = squaresInView(eye, range, { x, y, columns, rows }, size, heights);
      let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
      for (const { number, depth } of seen) {
        const [column, row] = [x + (number % columns), y + Math.floor(number / columns)];
        [x0, y0] = [Math.min(x0, column), Math.min(y0, row)];
        [x1, y1] = [Math.max(x1, column), Math.max(y1, row)];
        const key = keyOf(level, column, row);
        const slot = slots.get(key);
        if (slot !== undefined) {
          slots.delete(key);
          slots.set(key, slot);
          present++;
        } else if (!this.empty.has(key)) {
          missing.push({ ...{ key, level, x: column, y: row, parts: [], depth } });
        }
      }
      if (seen.length > 0) {
        corners[level] = [x0 + x1, y0 + y1].map((sum) => Math.ceil((sum + 1 - WINDOW) / 2)) as [
          number,
          number,
        ];
      }
    }
    missing.sort((a, b) => a.depth - b.depth);
    // Only as many as fit in without dropping one that is needed, too.
    const room = Math.min(this.across ** 2 - present, MOST_BLOCKS);
    const wanted: WantedBlock[] = [];
    this.hasMore = false;
    for (const block of missing) {
      if (wanted.length === room) {
        this.hasMore = room === MOST_BLOCKS;
        break;
      }
      block.parts = this.tiles.partsIn(this.boxOf(block));
      if (block.parts.length === 0) this.empty.add(block.key);
      else wanted.push(block);
    }
    return wanted;
  }

  /**
   * Draws the first of these blocks whose tiles are loaded. Returns whether that is all that can be
   * done for now.
   */
  draw(wanted: WantedBlock[]): boolean {
    const { device, tiles, layerCount } = this;
    if (layerCount === 0) return true;
    const ready = wanted.filter(({ parts }) =>
      parts.every(({ tile }) => tiles.startOf(tile) !== undefined),
    );
    const most = Math.floor(TIME_PER_FRAME / this.timePerBlock);
    const chosen = ready.slice(0, Math.max(most, 1));
    if (chosen.length === 0) return wanted.length === 0 || !this.hasMore;

    const partCount = chosen.reduce((sum, { parts }) => sum + parts.length, 0);
    if (this.parts.size < partCount * PART_NUMBERS * 4) {
      this.parts.destroy();
      this.parts = this.createParts(partCount * 2);
    }
    const blockData = new Int32Array(chosen.length * BLOCK_NUMBERS);
    const partData = new Int32Array(partCount * PART_NUMBERS);
    let next = 0;
    for (const [i, block] of chosen.entries()) {
      const [x, y] = this.boxOf(block);
      const squareBits = this.plan.squareBits + block.level;
      blockData.set([x, y, squareBits, next, block.parts.length], i * BLOCK_NUMBERS);
      for (const { tile, x, y, copy, box } of block.parts) {
        const [cornerX, cornerY, orientation] = [copy[0], copy[1], copy[2]];
        const numbers = [cornerX, cornerY, orientation, tiles.startOf(tile)!, x, y, 0, 0, ...box];
        partData.set(numbers, next++ * PART_NUMBERS);
      }
    }
    device.queue.writeBuffer(this.blocks, 0, blockData);
    device.queue.writeBuffer(this.parts, 0, partData);

    const timer = this.timer?.start() ?? null;
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass({ timestampWrites: timer?.pass(0) });
    const buffers = [this.layers, tiles.buffer, this.blocks, this.parts, this.drawn];
    pass.setPipeline(this.pipeline);
    pass.setBindGroup(
      0,
      device.createBindGroup({
        layout: this.pipeline.getBindGroupLayout(0),
        entries: buffers.map((buffer, binding) => ({ binding, resource: { buffer } })),
      }),
    );
    const groups = Math.ceil(BLOCK_SIDE / BLOCK / WORKGROUP_BLOCKS);
    pass.dispatchWorkgroups(groups, groups, chosen.length * layerCount);
    pass.end();
    for (const [i, { key }] of chosen.entries()) {
      const slot = this.takeSlot();
      this.slots.set(key, slot);
      const [column, row] = [slot % this.across, Math.floor(slot / this.across)];
      encoder.copyBufferToTexture(
        {
          ...{ buffer: this.drawn, bytesPerRow: this.bytesPerRow, rowsPerImage: this.rows },
          offset: i * layerCount * this.rows * this.bytesPerRow,
        },
        { texture: this.texture, origin: [column * BLOCK_SIDE, row * BLOCK_SIDE, 0] },
        [BLOCK_SIDE, BLOCK_SIDE, layerCount],
      );
    }
    timer?.finish(encoder);
    device.queue.submit([encoder.finish()]);
    this.latestTime = (timer?.read() ?? Promise.resolve(null)).then((times) => {
      if (!times) return 0;
      this.timePerBlock = (this.timePerBlock + times[0] / chosen.length) / 2;
      return times[0];
    });
    return chosen.length === wanted.length && !this.hasMore;
  }

  /** Tells the shader where the blocks are. `corner` is where x and y of rays start, in grid units. */
  update(corner: [x: number, y: number]): void {
    const { plan, across, corners } = this;
    const numbers = new Uint32Array(NEAR_NUMBERS);
    const floats = new Float32Array(numbers.buffer);
    numbers.set([plan.levels, 0, across]);
    floats[1] = 2 ** plan.squareBits;
    floats[3] = floats[1] / NEAR_PIXELS;
    for (const [level, own] of corners.entries()) {
      const size = 2 ** (plan.squareBits + level) * BLOCK_SQUARES;
      const origin = own.map((v, axis) => corner[axis] - v * size);
      floats.set([...origin, size], NEAR_HEADER + level * NEAR_LEVEL_NUMBERS);
    }
    this.device.queue.writeBuffer(this.uniforms, 0, numbers);
    const list = new Uint16Array(plan.levels * WINDOW * WINDOW);
    const put = (key: number, value: number) => {
      const { level, x, y } = placeOf(key);
      const [column, row] = [x - corners[level][0], y - corners[level][1]];
      if (column < 0 || row < 0 || column >= WINDOW || row >= WINDOW) return;
      list[(level * WINDOW + row) * WINDOW + column] = value;
    };
    for (const [key, slot] of this.slots) put(key, EMPTY_BLOCK + 1 + slot);
    for (const key of this.empty) put(key, EMPTY_BLOCK);
    if (plan.levels === 0) return;
    this.device.queue.writeTexture(
      { texture: this.window },
      list,
      { bytesPerRow: WINDOW * 2, rowsPerImage: WINDOW },
      [WINDOW, WINDOW, plan.levels],
    );
  }

  /** How long it took to draw blocks since the last call, in ms. */
  async takeTime(): Promise<number> {
    const time = this.latestTime;
    this.latestTime = null;
    return time ?? 0;
  }

  destroy(): void {
    const { texture, window, uniforms, layers, blocks, drawn, parts } = this;
    [texture, window, uniforms, layers, blocks, drawn, parts].forEach((part) => part.destroy());
  }

  /** Finds room for a block. If there is none, it drops the one that rays haven't needed for longest. */
  private takeSlot(): number {
    const free = this.freeSlots.pop();
    if (free !== undefined) return free;
    const [[key, slot]] = this.slots;
    this.slots.delete(key);
    return slot;
  }

  /** What a block covers with its border, in grid units from the corner of the first site. */
  private boxOf({ level, x, y }: Pick<WantedBlock, "level" | "x" | "y">): Box {
    const square = 2 ** (this.plan.squareBits + level);
    const [low, high] = [-BORDER, BLOCK_SQUARES + BORDER];
    return [
      ...[(x * BLOCK_SQUARES + low) * square, (y * BLOCK_SQUARES + low) * square],
      ...[(x * BLOCK_SQUARES + high) * square, (y * BLOCK_SQUARES + high) * square],
    ] as Box;
  }

  private createParts(count: number): GPUBuffer {
    return this.device.createBuffer({
      ...{ label: "parts of blocks", size: count * PART_NUMBERS * 4 },
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
  }

  /** The WGSL struct `Layers`. */
  private describe(loose: { place: number; layer: LooseLayer }[]): Int32Array<ArrayBuffer> {
    const numbers = new Int32Array(LAYERS_HEADER + MAX_MAPPED_LAYERS * LAYER_NUMBERS);
    const stride = this.bytesPerRow / 4;
    numbers.set([loose.length, stride, stride * this.rows]);
    for (const [i, { place, layer }] of loose.entries()) {
      const at = LAYERS_HEADER + i * LAYER_NUMBERS;
      numbers.set([place, layer.binBits], at);
      if (!layer.tracks) continue;
      numbers.set(trackNumbers(layer.tracks), at + 2);
      numbers.set(edgesOf(layer.tracks.tracks), at + 8);
    }
    return numbers;
  }
}

/** One number for a block. The place can be negative, but has at most 20 bits. */
function keyOf(level: number, x: number, y: number): number {
  return (level * 2 ** 21 + y + 2 ** 20) * 2 ** 21 + x + 2 ** 20;
}

function placeOf(key: number): { level: number; x: number; y: number } {
  const rest = Math.floor(key / 2 ** 21);
  return {
    level: Math.floor(rest / 2 ** 21),
    x: (key % 2 ** 21) - 2 ** 20,
    y: (rest % 2 ** 21) - 2 ** 20,
  };
}
