import type { CoveragePlan } from "./coverage";
import { TILE_SIZE, type LayerGrid, type TileArea } from "./loose-layers";
import type { Box } from "./drawings";
import { runsOf, withLayers, type MapPlaces } from "./map-textures";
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
import { compileShaders } from "./shaders";
import { edgesOf, trackNumbers } from "./sorter";
import { blockAt, blockFormatOf, type BlockFormat } from "./map-blocks";
import type { TileCache, TilePart } from "./tile-cache";
import { squaresInView, type Eye, type Heights } from "./tiles-in-view";

/** The most blocks to draw or copy per frame. */
const MOST_BLOCKS = 256;
/** Copying blocks from the page's memory may take about so long per frame, in ms. */
const COPY_TIME = 4;
/** They are copied ahead, once the camera is so many times as far away as where it needs them. */
const COPY_AHEAD = 4;
/** How many of them the GPU draws at once, before it copies them to the texture. */
const BLOCKS_PER_PASS = 32;
/** A frame may take about so long with the blocks it draws, in ms. That leaves some room at 60 Hz. */
const FRAME_TIME = 13;
/** Drawing blocks may take at least and at most so long per frame, in ms. */
const LEAST_TIME = 4;
const MOST_TIME = 9;
/** How long a block takes until that is known, in ms. */
const EXPECTED_TIME = 0.1;
/**
 * There is room for one block per so many pixels of the image, and for some more. Views from a flat
 * angle need the most, which is about three quarters of that.
 */
const PIXELS_PER_BLOCK = 1100 * NEAR_PIXELS ** 2;
/** The least number of blocks side by side in the texture. */
const LEAST_ACROSS = 8;

/** The finest squares are 2 ** -5 times as wide as the smallest bins of metal. That is 8 nm in ASAP7. */
const SQUARES_PER_BIN = 5;

// Sizes of the WGSL structs, in numbers.
const LAYERS_HEADER = 4;
const LAYER_NUMBERS = 28;
const BLOCK_NUMBERS = 6;
const PART_NUMBERS = 12;
const NEAR_HEADER = 4;
const NEAR_LEVEL_NUMBERS = 4;
const NEAR_NUMBERS = NEAR_HEADER + NEAR_LEVELS * NEAR_LEVEL_NUMBERS;

/** Which widths of squares the maps near the camera have. */
export interface NearPlan {
  /** The finest squares are 2 ** squareBits grid units wide. */
  squareBits: number;
  /** Each of the others is twice as wide as the one before. The last ones are those of the whole layout. */
  levels: number;
}

/**
 * Plans maps from those of the whole layout down to finer ones. `mapped` are the layers that have one,
 * as indices into `loose`.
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
  const finer = Math.min(Math.max(coarser - finest, 0), NEAR_LEVELS - 1);
  return { squareBits: coarser - finer, levels: finer + 1 };
}

/** Compiles the shader that draws blocks. There is another one for while a net is highlighted. */
export async function compileNearMaps(
  device: GPUDevice,
  hasNet: boolean,
): Promise<GPUComputePipeline> {
  const isCompressed = device.features.has("texture-compression-bc");
  const constants = { COMPRESSED: isCompressed ? 1 : 0, HAS_NET: hasNet ? 1 : 0 };
  return (await compileShaders(device, NEAR_MAPS_WGSL, ["draw"], constants)).draw;
}

interface BlockPlace {
  level: number;
  /** Counts blocks of this level from the corner of the first site. */
  x: number;
  y: number;
}

/** A block that rays need. */
interface WantedBlock extends BlockPlace {
  key: number;
  parts: TilePart[];
  /** Rays don't need it yet. */
  isAhead: boolean;
}

/**
 * Maps of how much of each square is covered, but only where the camera needs them. The GPU draws them
 * in blocks from the tiles in its memory. Those with the widest squares are copied from the maps of the
 * whole layout instead, which are in the page's memory.
 *
 * However far away the camera is, it sees about the same number of blocks, because the squares are
 * always one to three pixels wide. So all widths of squares share the room for a fixed number.
 */
export class NearMaps {
  /** One layer for each map. If there are more of them, another texture replaces it. */
  texture: GPUTexture;
  /** Where the blocks are in it. The shader calls it `nearWindow`. */
  readonly window: GPUTexture;
  /** The WGSL struct `NearMaps`. */
  readonly uniforms: GPUBuffer;
  /** The layers of the texture that have a map. */
  private shown: number[];
  private readonly layers: GPUBuffer;
  private readonly blocks: GPUBuffer;
  private drawn: GPUBuffer;
  private parts: GPUBuffer;
  private readonly timer: GpuTimer | null;
  private readonly format: BlockFormat;
  /** Where each block is in the texture, by its key. The ones that rays needed last are at the end. */
  private readonly slots = new Map<number, number>();
  private readonly freeSlots: number[];
  /** How many of the last ones rays need now. */
  private inView = 0;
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
    private maps: MapPlaces,
    readonly across: number,
    /** From `compileNearMaps`. */
    private readonly pipeline: GPUComputePipeline,
    /** As in `NetMarks`, if a large net is highlighted. */
    private readonly masks: Uint8Array | null,
  ) {
    this.shown = shownIn(maps);
    const isCompressed = device.features.has("texture-compression-bc");
    const side = across * BLOCK_SIDE;
    this.texture = device.createTexture({
      label: "near maps",
      size: [side, side, Math.max(maps.length, 1)],
      format: isCompressed ? "bc4-r-unorm" : "r8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST,
    });
    this.window = device.createTexture({
      label: "window of blocks",
      size: [WINDOW, WINDOW, NEAR_LEVELS],
      format: "r16uint",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    this.freeSlots = Array.from({ length: across * across }, (_, i) => i).reverse();
    this.corners = Array.from({ length: plan.levels }, () => [0, 0]);
    this.format = blockFormatOf(isCompressed);

    const { UNIFORM, STORAGE, COPY_DST } = GPUBufferUsage;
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
    this.drawn = this.createDrawn();
    this.timer = GpuTimer.create(device, 1);
  }

  /**
   * Shows other maps, which are new at `added`. Only those are drawn, for the blocks that rays need now,
   * so that it takes a few ms. All other blocks come back once the camera gets there.
   */
  change(maps: MapPlaces, added: number[]): void {
    const { device, format, slots, texture } = this;
    this.maps = maps;
    this.shown = shownIn(maps);
    this.texture = withLayers(device, texture, maps.length);
    if (this.texture !== texture) {
      this.drawn.destroy();
      this.drawn = this.createDrawn();
    }
    if (added.length === 0) return;
    for (const key of this.empty) {
      const { level, x, y } = placeOf(key);
      const hasAny = () => added.some((i) => blockAt(maps[i]!.map.finest, format, x, y));
      if (this.isStored(level) && hasAny()) this.empty.delete(key);
    }
    const blocks: (BlockPlace & { slot: number; parts: TilePart[] })[] = [];
    let unused = slots.size - this.inView;
    for (const [key, slot] of slots) {
      const place = placeOf(key);
      const isNeeded = unused-- <= 0;
      if (isNeeded && this.isStored(place.level)) {
        this.write(place, slot, added);
        continue;
      }
      const parts = isNeeded ? this.tiles.partsIn(this.boxOf(place)) : [];
      if (isNeeded && this.areLoaded(parts)) {
        blocks.push({ ...place, slot, parts });
        continue;
      }
      slots.delete(key);
      this.freeSlots.push(slot);
      if (isNeeded) this.inView--;
    }
    for (let first = 0; first < blocks.length; first += MOST_BLOCKS) {
      this.drawLayers(blocks.slice(first, first + MOST_BLOCKS), added, null);
    }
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
   * Finds blocks that rays need which aren't drawn yet, and as many as can be drawn at once. `position`
   * is in grid units, and `pixelWidth` the width of a pixel at a depth of 1. Around the distances where
   * the width of the squares changes, rays use both, up to a factor of `mix`. Up to a depth of `sharp`,
   * rays find the shapes without a block, so those behind it come first. While the camera rests, rays
   * also need what is copied ahead. They average many samples per pixel, which finer squares improve.
   */
  find(
    eye: Eye,
    pixelWidth: number,
    mix: number,
    heights: Heights,
    sharp: number,
    isMoving: boolean,
  ): WantedBlock[] {
    const { plan, area, slots, corners } = this;
    if (this.shown.length === 0) return [];
    const missing: (WantedBlock & { depth: number })[] = [];
    // How many are there already, and how many of them rays need.
    let [present, needed] = [0, 0];
    // From the ones that rays need least to those that they need most. So the last ones stay longest.
    for (let level = plan.levels - 1; level >= 0; level--) {
      const square = 2 ** (plan.squareBits + level);
      const size = square * BLOCK_SQUARES;
      const [narrowest, widest] = [square / NEAR_PIXELS, (2 * square) / NEAR_PIXELS];
      const scale = TILE_SIZE / size;
      const [x, y] = [area.x, area.y].map((v) => Math.floor(v * scale));
      const columns = Math.ceil((area.x + area.columns) * scale) - x;
      const rows = Math.ceil((area.y + area.rows) * scale) - y;
      const range: [number, number] = [narrowest / mix / pixelWidth, (widest * mix) / pixelWidth];
      // While the camera rests, rays only use the last one, wherever they don't look for shapes.
      const farthest = range[1];
      if (this.isStored(level)) {
        range[0] = Math.min(range[0], sharp / mix);
        range[1] *= COPY_AHEAD;
      }
      const seen = squaresInView(eye, range, { x, y, columns, rows }, size, heights);
      let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
      for (const { number, depth } of seen.reverse()) {
        const isAhead = isMoving && depth > farthest;
        const [column, row] = [x + (number % columns), y + Math.floor(number / columns)];
        [x0, y0] = [Math.min(x0, column), Math.min(y0, row)];
        [x1, y1] = [Math.max(x1, column), Math.max(y1, row)];
        const key = keyOf(level, column, row);
        const slot = slots.get(key);
        if (slot !== undefined) {
          slots.delete(key);
          slots.set(key, slot);
          present++;
          if (!isAhead) needed++;
        } else if (!this.empty.has(key)) {
          missing.push({ ...{ key, level, x: column, y: row, parts: [], isAhead, depth } });
        }
      }
      if (seen.length > 0) {
        corners[level] = [x0 + x1, y0 + y1].map((sum) => Math.ceil((sum + 1 - WINDOW) / 2)) as [
          number,
          number,
        ];
      }
    }
    this.inView = present;
    // Those that rays need most have the lowest number.
    const rankOf = ({ isAhead, depth }: { isAhead: boolean; depth: number }) =>
      isAhead ? 2 : depth > sharp ? 0 : 1;
    missing.sort((a, b) => rankOf(a) - rankOf(b) || a.depth - b.depth);
    // Only as many as fit in without dropping one that is needed as well.
    const total = this.across ** 2;
    const wanted: WantedBlock[] = [];
    this.hasMore = false;
    for (const block of missing) {
      if (wanted.length === total - (block.isAhead ? present : needed)) break;
      if (wanted.length === MOST_BLOCKS) {
        this.hasMore = !block.isAhead;
        break;
      }
      if (!this.isStored(block.level)) {
        block.parts = this.tiles.partsIn(this.boxOf(block));
        if (block.parts.length === 0) {
          this.empty.add(block.key);
          continue;
        }
      }
      wanted.push(block);
    }
    return wanted;
  }

  /**
   * Adds the first of these blocks: those from the page's memory, and those whose tiles are loaded.
   * `otherTime` is how long the rest of a frame takes, in ms. Returns whether that is all that can be
   * done for now.
   */
  add(wanted: WantedBlock[], otherTime: number): boolean {
    if (this.shown.length === 0) return true;
    const stored = wanted.filter(({ level }) => this.isStored(level));
    const hasStored = this.copy(stored);
    const hasDrawn = this.draw(
      wanted.filter(({ level }) => !this.isStored(level)),
      otherTime,
    );
    return hasStored && hasDrawn && !this.hasMore;
  }

  /** Whether the maps of the whole layout have squares of this width. */
  private isStored(level: number): boolean {
    return level === this.plan.levels - 1;
  }

  /** Copies blocks from the page's memory. Returns whether that was all that rays need. */
  private copy(wanted: WantedBlock[]): boolean {
    const { maps, shown, format } = this;
    const start = performance.now();
    for (const block of wanted) {
      if (performance.now() - start > COPY_TIME) return block.isAhead;
      const { key, x, y } = block;
      if (shown.some((i) => blockAt(maps[i]!.map.finest, format, x, y))) {
        this.write(block, this.takeSlot(key), shown);
      } else {
        this.empty.add(key);
      }
    }
    return true;
  }

  /** Copies these layers of a block from the page's memory. */
  private write({ x, y }: BlockPlace, slot: number, layers: number[]): void {
    const { device, texture, maps, format } = this;
    const { rows, rowBytes } = format;
    const layerBytes = rows * rowBytes;
    // Where there is nothing, it has to be cleared, because other blocks were there before.
    const all = new Uint8Array(layerBytes * layers.length);
    for (const [i, layer] of layers.entries()) {
      const data = blockAt(maps[layer]!.map.finest, format, x, y);
      if (data) all.set(data, i * layerBytes);
    }
    let next = 0;
    for (const { first, count } of runsOf(layers)) {
      device.queue.writeTexture(
        { texture, origin: this.originOf(slot, first) },
        all,
        { offset: next * layerBytes, bytesPerRow: rowBytes, rowsPerImage: rows },
        [BLOCK_SIDE, BLOCK_SIDE, count],
      );
      next += count;
    }
  }

  private areLoaded(parts: TilePart[]): boolean {
    return parts.every(({ tile }) => this.tiles.startOf(tile) !== undefined);
  }
  /** Draws the first of these blocks whose tiles are loaded. Returns whether that was all of those. */
  private draw(wanted: WantedBlock[], otherTime: number): boolean {
    const ready = wanted.filter(({ parts }) => this.areLoaded(parts));
    const time = Math.min(Math.max(FRAME_TIME - otherTime, LEAST_TIME), MOST_TIME);
    const most = Math.floor(time / this.timePerBlock);
    const chosen = ready.slice(0, Math.max(most, 1));
    if (chosen.length === 0) return true;
    const timer = this.timer?.start() ?? null;
    const placed = chosen.map((block) => ({ ...block, slot: this.takeSlot(block.key) }));
    this.drawLayers(placed, this.shown, timer);
    this.latestTime = (timer?.read() ?? Promise.resolve(null)).then((times) => {
      if (!times) return 0;
      this.timePerBlock = (this.timePerBlock + times[0] / chosen.length) / 2;
      return times[0];
    });
    return chosen.length === ready.length;
  }

  /** Draws these layers of up to `MOST_BLOCKS` blocks, whose tiles are all loaded. */
  private drawLayers(
    chosen: (BlockPlace & { slot: number; parts: TilePart[] })[],
    layers: number[],
    timer: ReturnType<GpuTimer["start"]>,
  ): void {
    const { device, tiles, format } = this;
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
      for (const { tile, x, y, copy, index, box } of block.parts) {
        const place = [copy[0], copy[1], copy[2], tiles.startOf(tile)!, x, y];
        const numbers = [...place, this.masks?.[index + 1] ?? 0, 0, ...box];
        partData.set(numbers, next++ * PART_NUMBERS);
      }
    }
    device.queue.writeBuffer(this.layers, 0, this.describe(layers));
    device.queue.writeBuffer(this.blocks, 0, blockData);
    device.queue.writeBuffer(this.parts, 0, partData);

    // There is room for all layers of the texture. With fewer, more blocks fit in.
    const perPass = BLOCKS_PER_PASS * Math.floor(this.texture.depthOrArrayLayers / layers.length);
    const layerBytes = format.rows * format.bytesPerRow;
    const runs = runsOf(layers);
    const encoder = device.createCommandEncoder();
    const groups = Math.ceil(BLOCK_SIDE / BLOCK / WORKGROUP_BLOCKS);
    for (let first = 0; first < chosen.length; first += perPass) {
      const some = chosen.slice(first, first + perPass);
      const ends = { isFirst: first === 0, isLast: first + some.length === chosen.length };
      const pass = encoder.beginComputePass({ timestampWrites: timer?.passes(0, ends) });
      const blocks = { buffer: this.blocks, offset: first * BLOCK_NUMBERS * 4 };
      const others = [this.parts, this.drawn].map((buffer) => ({ buffer }));
      const resources = [{ buffer: this.layers }, { buffer: tiles.buffer }, blocks, ...others];
      pass.setPipeline(this.pipeline);
      pass.setBindGroup(
        0,
        device.createBindGroup({
          layout: this.pipeline.getBindGroupLayout(0),
          entries: resources.map((resource, binding) => ({ binding, resource })),
        }),
      );
      pass.dispatchWorkgroups(groups, groups, some.length * layers.length);
      pass.end();
      let offset = 0;
      for (const { slot } of some) {
        for (const { first, count } of runs) {
          encoder.copyBufferToTexture(
            {
              ...{ buffer: this.drawn, offset },
              ...{ bytesPerRow: format.bytesPerRow, rowsPerImage: format.rows },
            },
            { texture: this.texture, origin: this.originOf(slot, first) },
            [BLOCK_SIDE, BLOCK_SIDE, count],
          );
          offset += count * layerBytes;
        }
      }
    }
    timer?.finish(encoder);
    device.queue.submit([encoder.finish()]);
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
  private takeSlot(key: number): number {
    let slot = this.freeSlots.pop();
    if (slot === undefined) {
      const [[oldest, own]] = this.slots;
      this.slots.delete(oldest);
      slot = own;
    }
    this.slots.set(key, slot);
    this.inView++;
    return slot;
  }

  /** Where a block is in a layer of the texture. */
  private originOf(slot: number, layer: number): [x: number, y: number, layer: number] {
    const { across } = this;
    return [(slot % across) * BLOCK_SIDE, Math.floor(slot / across) * BLOCK_SIDE, layer];
  }
  /** What a block covers with its border, in grid units from the corner of the first site. */
  private boxOf({ level, x, y }: BlockPlace): Box {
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

  /** Creates the buffer that blocks are drawn into, with room for all layers of the texture. */
  private createDrawn(): GPUBuffer {
    const { rows, bytesPerRow } = this.format;
    return this.device.createBuffer({
      label: "drawn blocks",
      size: BLOCKS_PER_PASS * this.texture.depthOrArrayLayers * rows * bytesPerRow,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    });
  }

  /** The WGSL struct `Layers`, with these layers of the texture. */
  private describe(layers: number[]): Int32Array<ArrayBuffer> {
    const numbers = new Int32Array(LAYERS_HEADER + MAX_MAPPED_LAYERS * LAYER_NUMBERS);
    const stride = this.format.bytesPerRow / 4;
    numbers.set([layers.length, stride, stride * this.format.rows]);
    for (const [i, index] of layers.entries()) {
      const { place, layer, isNet } = this.maps[index]!;
      const at = LAYERS_HEADER + i * LAYER_NUMBERS;
      numbers.set([place, layer.binBits], at);
      numbers[at + 8] = isNet ? 1 : 0;
      if (!layer.tracks) continue;
      numbers.set(trackNumbers(layer.tracks), at + 2);
      numbers.set(edgesOf(layer.tracks.tracks), at + 12);
    }
    return numbers;
  }
}

/** Lists the layers of a texture that have a map. */
function shownIn(maps: MapPlaces): number[] {
  return [...maps.keys()].filter((i) => maps[i]);
}

/** One number for a block. The place can be negative, but has at most 20 bits. */
function keyOf(level: number, x: number, y: number): number {
  return (level * 2 ** 21 + y + 2 ** 20) * 2 ** 21 + x + 2 ** 20;
}

function placeOf(key: number): BlockPlace {
  const rest = Math.floor(key / 2 ** 21);
  return {
    level: Math.floor(rest / 2 ** 21),
    x: (key % 2 ** 21) - 2 ** 20,
    y: (rest % 2 ** 21) - 2 ** 20,
  };
}
