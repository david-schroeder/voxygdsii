import type { LayerGrid, TileArea } from "./loose-layers";
import type { Box } from "./drawings";
import {
  boxInCopy,
  boxInTile,
  COPY_NUMBERS,
  copyMapOf,
  tilesAt,
  type CopyMap,
  type Macro,
} from "./macros";
import type { StoredLayout, StoredTiles } from "./stored-layout";

/** Numbers per layer at the start of a tile. The shader's struct `Lists` has them. */
export const TILE_HEADER = 10;
/** Numbers per macro. The shader's struct `Macro` has them. */
export const MACRO_NUMBERS = 10;
/**
 * What the table has for a tile that isn't loaded, and for one without shapes. No tile can start
 * there, because of the table.
 */
export const NOT_LOADED = 0;
export const EMPTY = 1;

/** Tiles can get a bit larger when `LargeNets` are found. There is room for this share of all. */
const SPARE_ROOM = 1 / 64;

/** A stretch of the buffer. Both are counted in numbers. */
interface Stretch {
  at: number;
  size: number;
}

/** What a layer has in the tiles of the design or of a macro. */
interface TiledLayer {
  tiles: StoredTiles;
  tracks: LayerGrid["tracks"];
}

/** Where rays find the copies of macros in the buffer. The shader's struct `Copies` has the same. */
export interface CopyLists {
  /** Where the grid of squares starts that finds them, from the corner of the first site. */
  corner: [x: number, y: number];
  /** Number of squares. There are none without macros. */
  size: [columns: number, rows: number];
  /** The squares are 2 ** bits units wide. */
  bits: number;
  /** Where the list of each square starts, followed by all of these lists. */
  starts: number;
  listed: number;
  /**
   * COPY_NUMBERS + 1 numbers per copy: those in `Macro.copies`, and the index of the macro. From bit 8
   * of the orientation on, there is a bit for each number that stands for the highlighted net there.
   */
  copies: number;
  /** MACRO_NUMBERS for each macro. */
  macros: number;
  /** One bit for each layer that the design has outside of macros, by its place in a tile. */
  ownLayers: number;
}

/** A part of the design that is in one tile: of the design itself, or of a copy of a macro. */
export interface TilePart {
  /** The tile's number in the table, and its place in the grid of the design or macro. */
  tile: number;
  x: number;
  y: number;
  /** Where the macro's corner is and how it is turned. All are 0 for the design. */
  copy: ArrayLike<number>;
  /** The number of the copy in `CopyMap`, or -1 for the design. */
  index: number;
  /** What the design or macro can have in the tile, from its own corner. */
  box: Box;
}

/** A tile that is being copied. Those of dense designs have some 30 MB, too much for a single frame. */
interface OpenCopy {
  tile: number;
  stretch: Stretch;
  /** What is still missing, and where it goes. */
  lists: Uint32Array<ArrayBuffer>[];
  next: number;
}

/** Tiles with fewer bytes than this are copied at once, because every call takes time, too. */
const SMALL_TILE = 1e6;

/**
 * Keeps the tiles that rays need in GPU memory, and drops others when there is no more room.
 *
 * All of them are in one buffer. After an unused number, it has a table that tells where each tile
 * is, first those of the design and then those of each macro. After that, it has the lists that find
 * copies of macros. A tile starts with a few numbers per layer, which tell where its lists are.
 */
export class TileCache {
  /** The tiles in the buffer. Those that rays needed last are at the end. */
  private readonly loaded = new Map<number, Stretch>();
  /** Those whose shapes don't have the numbers of their nets yet. */
  private readonly outdated = new Set<number>();
  /** Whether rays need these numbers. */
  private needsNets = false;
  /** The tile that isn't complete yet, if any. */
  private open: OpenCopy | null = null;
  private readonly room: Room;

  private constructor(
    private readonly device: GPUDevice,
    private readonly source: TileSource,
    readonly buffer: GPUBuffer,
  ) {
    const { fixed } = source;
    device.queue.writeBuffer(buffer, 0, fixed);
    this.room = new Room(fixed.length, buffer.size / 4 - fixed.length);
  }

  get copyLists(): CopyLists {
    return this.source.copyLists;
  }

  /** Takes up to so much memory. If the GPU has less, it makes do with that. */
  static async create(
    device: GPUDevice,
    stored: StoredLayout,
    mostBytes: number,
  ): Promise<TileCache> {
    const source = new TileSource(stored);
    const { sizes } = source;
    const table = source.fixed.length * 4;
    const { maxStorageBufferBindingSize, maxBufferSize } = device.limits;
    const allowed = Math.min(mostBytes, maxStorageBufferBindingSize, maxBufferSize);
    const inTiles = sizes.reduce((sum, size) => sum + size * 4, 0);
    const total = table + Math.ceil((inTiles * (1 + SPARE_ROOM)) / 4) * 4;
    // There has to be room for at least one tile.
    const least = sizes.reduce((most, size) => Math.max(most, table + size * 4), 16);
    let size = Math.max(Math.min(total, Math.floor(allowed / 4) * 4), least);
    for (;;) {
      device.pushErrorScope("out-of-memory");
      const buffer = device.createBuffer({
        ...{ label: "tiles", size },
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      const error = await device.popErrorScope();
      if (!error) return new TileCache(device, source, buffer);
      buffer.destroy();
      if (size === least) throw new Error("The GPU doesn't have enough memory for this layout");
      size = Math.max(Math.floor(size / 8) * 4, least);
    }
  }

  get loadedCount(): number {
    return this.loaded.size;
  }

  /** Where a tile is in the buffer, or undefined if it isn't there with all that is needed. */
  startOf(tile: number): number | undefined {
    if (this.needsNets && this.outdated.has(tile)) return undefined;
    return this.loaded.get(tile)?.at;
  }

  /** Has to be called when shapes have got the numbers of their nets. */
  takeNets(): void {
    // Its shapes are other ones now.
    this.giveUp();
    for (const tile of this.loaded.keys()) this.outdated.add(tile);
  }

  /**
   * Highlights a net, or none. `masks` has a number for the design, and then for each copy in `CopyMap`,
   * with a bit for each number that stands for the net there.
   */
  highlight(masks: Uint8Array | null): void {
    const { copyLists, fixed } = this.source;
    this.needsNets = masks !== null;
    const [first, end] = [copyLists.copies, copyLists.macros];
    if (first === end) return;
    const copies = fixed.slice(first, end);
    for (let i = 0; i * (COPY_NUMBERS + 1) < copies.length; i++) {
      copies[i * (COPY_NUMBERS + 1) + 2] |= (masks?.[i + 1] ?? 0) << 8;
    }
    this.device.queue.writeBuffer(this.buffer, first * 4, copies);
  }

  /** Finds all tiles with shapes that reach into a box of the design. */
  partsIn(box: Box): TilePart[] {
    return this.source.partsIn(box);
  }

  /**
   * Loads tiles of the design in the given order, and those of macros that are in them, up to about
   * as many bytes as given. `others` come last, and can be any tiles in the table. Returns whether
   * that is all that can be done: either they are all there, or there is no room for more.
   */
  load(tiles: number[], mostBytes: number, others: Iterable<number> = []): boolean {
    const wanted = [...new Set([...this.source.withMacros(tiles), ...others])];
    const ranks = new Map(wanted.map((tile, rank) => [tile, rank]));
    for (const tile of wanted) {
      const stretch = this.loaded.get(tile);
      if (!stretch) continue;
      this.loaded.delete(tile);
      this.loaded.set(tile, stretch);
    }
    let left = mostBytes;
    if (this.open && !ranks.has(this.open.tile)) this.giveUp();
    if (this.open) left -= this.copy(left);
    if (this.open) {
      // It may only be missing the numbers of nets, and nobody needs them.
      if (this.needsNets) return false;
      return wanted.every((tile) => this.source.sizes[tile] === 0 || this.loaded.has(tile));
    }
    for (const [rank, tile] of wanted.entries()) {
      if (this.source.sizes[tile] === 0 || this.loaded.has(tile)) continue;
      if (left <= 0) return false;
      const size = this.source.sizeOf(tile);
      const at = this.makeRoom(size, ranks, rank);
      if (at === null) break;
      left -= this.write(tile, { at, size }, left);
      if (this.open) return false;
    }
    for (const tile of wanted) {
      if (!this.outdated.has(tile)) continue;
      if (left <= 0) return !this.needsNets;
      const size = this.source.sizeOf(tile);
      if (size !== this.loaded.get(tile)!.size) {
        // It needs more room now, so load it like any other.
        this.drop(tile);
        return false;
      }
      left -= this.write(tile, this.loaded.get(tile)!, left);
      if (this.open) return !this.needsNets;
    }
    return true;
  }

  /** Starts to copy a tile, and returns how many bytes that were. */
  private write(tile: number, stretch: Stretch, mostBytes: number): number {
    const lists = this.source.listsOf(tile, stretch.at).filter(({ length }) => length > 0);
    const isSmall = stretch.size * 4 < SMALL_TILE;
    this.open = {
      ...{ tile, stretch, next: stretch.at },
      lists: isSmall ? [joined(lists, stretch.size)] : lists,
    };
    return this.copy(isSmall ? SMALL_TILE : mostBytes);
  }

  /** Copies more of the open tile, but always some of it. Rays find it once all is there. */
  private copy(mostBytes: number): number {
    const open = this.open!;
    const most = Math.max(Math.floor(mostBytes / 4), 1);
    let left = most;
    while (left > 0 && open.lists.length > 0) {
      const [list] = open.lists;
      const part = list.subarray(0, left);
      this.device.queue.writeBuffer(this.buffer, open.next * 4, part);
      open.next += part.length;
      left -= part.length;
      if (part.length < list.length) open.lists[0] = list.subarray(part.length);
      else open.lists.shift();
    }
    if (open.lists.length === 0) {
      const { tile, stretch } = open;
      this.open = null;
      this.loaded.set(tile, stretch);
      this.outdated.delete(tile);
      this.writeTable(tile, stretch.at);
    }
    return (most - left) * 4;
  }

  /** Stops copying the open tile. If it was there before, only some shapes have got their nets. */
  private giveUp(): void {
    if (this.open && !this.loaded.has(this.open.tile)) this.room.give(this.open.stretch);
    this.open = null;
  }

  private drop(tile: number): void {
    this.room.give(this.loaded.get(tile)!);
    this.loaded.delete(tile);
    this.outdated.delete(tile);
    this.writeTable(tile, NOT_LOADED);
  }

  destroy(): void {
    this.buffer.destroy();
  }

  /** Drops tiles that are needed less than the one of a rank, until there is enough room. */
  private makeRoom(size: number, ranks: Map<number, number>, rank: number): number | null {
    for (;;) {
      const at = this.room.take(size);
      if (at !== null) return at;
      let worst: { tile: number; rank: number } | null = null;
      for (const tile of this.loaded.keys()) {
        const other = ranks.get(tile) ?? Infinity;
        if (other > (worst?.rank ?? rank)) worst = { tile, rank: other };
        if (other === Infinity) break;
      }
      if (!worst) return null;
      this.drop(worst.tile);
    }
  }

  private writeTable(tile: number, value: number): void {
    this.device.queue.writeBuffer(this.buffer, (1 + tile) * 4, Uint32Array.of(value));
  }
}

/**
 * All tiles of a layout, in the form that the GPU needs. They are numbered: first those of the
 * design, and then those of each macro.
 */
class TileSource {
  /** How many numbers each tile takes at first, or 0 if it has no shapes. */
  readonly sizes: Uint32Array;
  /** What the buffer starts with: the table, and the lists that find copies of macros. */
  readonly fixed: Uint32Array<ArrayBuffer>;
  readonly copyLists: CopyLists;
  /** The design and its macros, with the number of their first tile. */
  private readonly groups: { first: number; layers: TiledLayer[] }[] = [];
  /** The tiles of macros that rays need in a tile of the design, for those that were needed so far. */
  private readonly inMacros = new Map<number, number[]>();
  /** The grids of the design and of each macro, and the box around what is in them. */
  private readonly areas: { area: TileArea; extent: Box }[];
  private readonly copyMap: CopyMap;
  private readonly macros: Macro[];

  constructor({ layout, tiles, loose, macros }: StoredLayout) {
    let count = 0;
    const add = (tileCount: number, layers: TiledLayer[]) => {
      this.groups.push({ first: count, layers });
      count += tileCount;
      return count - tileCount;
    };
    add(
      tiles.columns * tiles.rows,
      loose.map(({ tiles }, i) => ({ tiles, tracks: layout.loose[i].tracks })),
    );
    const firstTiles = macros.map(({ tiles, layers }, macro) => {
      const grids = new Map(layout.macros[macro].layers.map((grid) => [grid.layer, grid]));
      const own = layers.map((tiles, i) => {
        return { tiles, tracks: grids.get(layout.loose[i].layer)?.tracks ?? null };
      });
      return add(tiles.columns * tiles.rows, own);
    });
    this.sizes = new Uint32Array(count);
    for (const { first, layers } of this.groups) {
      for (const tile of new Set(layers.flatMap(({ tiles }) => [...tiles.keys()]))) {
        this.sizes[first + tile] = this.sizeOf(first + tile);
      }
    }

    this.macros = layout.macros;
    this.areas = [
      { area: tiles, extent: [-Infinity, -Infinity, Infinity, Infinity] },
      ...macros.map(({ tiles }, i) => ({ area: tiles, extent: layout.macros[i].extent })),
    ];
    this.copyMap = copyMapOf(layout.macros);
    const { map, macroOf, placeOf, count: copyCount } = this.copyMap;
    // Without copies, there is nothing to find.
    const [firsts, list] = copyCount > 0 ? [map.starts, map.listed] : [[], []];
    const starts = 1 + count;
    const listed = starts + firsts.length;
    const copies = listed + list.length;
    const macroNumbers = copies + copyCount * (COPY_NUMBERS + 1);
    this.copyLists = {
      ...{ corner: [map.x, map.y], bits: map.bits, starts, listed, copies, macros: macroNumbers },
      size: copyCount > 0 ? [map.columns, map.rows] : [0, 0],
      ownLayers: layersIn(loose.map(({ tiles }) => tiles)),
    };
    this.fixed = new Uint32Array(macroNumbers + macros.length * MACRO_NUMBERS);
    const signed = new Int32Array(this.fixed.buffer);
    this.sizes.forEach((size, i) => (this.fixed[1 + i] = size > 0 ? NOT_LOADED : EMPTY));
    this.fixed.set(firsts, starts);
    this.fixed.set(list, listed);
    for (let i = 0, next = copies; i < copyCount; i++) {
      const place = layout.macros[macroOf[i]].copies;
      for (let k = 0; k < COPY_NUMBERS; k++) signed[next++] = place[placeOf[i] + k];
      signed[next++] = macroOf[i];
    }
    for (const [i, { extent }] of layout.macros.entries()) {
      const { x, y, columns, rows } = macros[i].tiles;
      const { layers } = macros[i];
      const numbers = [...extent, x, y, columns, rows, 1 + firstTiles[i], layersIn(layers)];
      signed.set(numbers, macroNumbers + i * MACRO_NUMBERS);
    }
  }

  /** Finds the tiles of macros that are in a tile of the design. */
  private tilesInCopies(tile: number): number[] {
    const known = this.inMacros.get(tile);
    if (known) return known;
    const [design] = this.areas;
    const box = boxInTile(design, design.area, tile);
    const { map, macroOf, placeOf } = this.copyMap;
    const found = new Set<number>();
    map.find(box, (index) => {
      const macro = macroOf[index];
      const { area, extent } = this.areas[1 + macro];
      const { first } = this.groups[1 + macro];
      const [x0, y0, x1, y1] = boxInCopy(box, this.macros[macro].copies, placeOf[index]);
      const own: Box = [
        Math.max(x0, extent[0]),
        Math.max(y0, extent[1]),
        Math.min(x1, extent[2]),
        Math.min(y1, extent[3]),
      ];
      for (const i of tilesAt(own, area)) if (this.sizes[first + i] > 0) found.add(first + i);
    });
    const tiles = [...found];
    this.inMacros.set(tile, tiles);
    return tiles;
  }

  /** Adds the tiles of macros that are in some tiles of the design. */
  withMacros(tiles: number[]): number[] {
    if (this.copyMap.count === 0) return tiles;
    return [...new Set(tiles.flatMap((tile) => [tile, ...this.tilesInCopies(tile)]))];
  }

  partsIn(box: Box): TilePart[] {
    const parts: TilePart[] = [];
    const add = (group: number, own: Box, copy: ArrayLike<number>, index: number) => {
      const { area, extent } = this.areas[group];
      const { first } = this.groups[group];
      for (const i of tilesAt(own, area)) {
        if (this.sizes[first + i] === 0) continue;
        const [x, y] = [area.x + (i % area.columns), area.y + Math.floor(i / area.columns)];
        const place = { tile: first + i, x, y, copy, index };
        parts.push({ ...place, box: boxInTile({ extent }, area, i) });
      }
    };
    add(0, box, [0, 0, 0], -1);
    const { map, macroOf, placeOf, count } = this.copyMap;
    if (count === 0) return parts;
    const found = new Set<number>();
    map.find(box, (index) => void found.add(index));
    for (const index of found) {
      const { copies } = this.macros[macroOf[index]];
      const at = placeOf[index];
      const copy = copies.subarray(at, at + COPY_NUMBERS);
      add(1 + macroOf[index], boxInCopy(box, copies, at), copy, index);
    }
    return parts;
  }

  /** How many numbers a tile takes now. */
  sizeOf(tile: number): number {
    const { first, layers } = this.groupOf(tile);
    let size = layers.length * TILE_HEADER;
    for (const { tiles } of layers) {
      const { wires, boxes } = tiles.get(tile - first) ?? {};
      if (wires) size += wires.marks.length + wires.starts.length + wires.wires.length;
      if (boxes) size += boxes.marks.length + boxes.starts.length + boxes.pieces.length;
    }
    return size;
  }

  private groupOf(tile: number) {
    return this.groups.findLast(({ first }) => first <= tile)!;
  }

  /** All lists of a tile, one after the other, for a certain place in the buffer. */
  listsOf(tile: number, at: number): Uint32Array<ArrayBuffer>[] {
    const { first, layers } = this.groupOf(tile);
    const numbers = new Uint32Array(layers.length * TILE_HEADER);
    const lists = [numbers];
    let next = at + numbers.length;
    const add = (list: Uint32Array) => {
      lists.push(list as Uint32Array<ArrayBuffer>);
      next += list.length;
      return next - list.length;
    };
    for (const [index, { tiles, tracks }] of layers.entries()) {
      const { bins = [0, 0], wires, boxes } = tiles.get(tile - first) ?? {};
      const header = index * TILE_HEADER;
      numbers.set(bins, header + 8);
      const marks = [wires, boxes].flatMap((lists) => (lists ? [lists.marks] : []));
      if (marks.length > 0) numbers[header] = add(interleave(marks));
      // The tracks and rows count from the start of a batch, and this makes up for it.
      if (wires) {
        const [starts, shapes] = [wires.starts, wires.wires].map(add);
        numbers.set([starts, shapes - wires.starts[0] * 2], header + 1);
        const { repeat } = tracks!;
        numbers.set([wires.origin, repeat?.length ?? 0, repeat?.step ?? 0], header + 5);
      }
      if (boxes) {
        const [starts, shapes] = [boxes.starts, boxes.pieces].map(add);
        numbers.set([starts, shapes - boxes.starts[0] * 2], header + 3);
      }
    }
    return lists;
  }
}

/** Takes numbers from lists of the same length in turns, so that one read gets those of all. */
function interleave(lists: Uint32Array[]): Uint32Array {
  if (lists.length === 1) return lists[0];
  const numbers = new Uint32Array(lists.length * lists[0].length);
  lists.forEach((list, k) => list.forEach((v, i) => (numbers[i * lists.length + k] = v)));
  return numbers;
}

function joined(lists: Uint32Array[], size: number): Uint32Array<ArrayBuffer> {
  const all = new Uint32Array(size);
  let next = 0;
  for (const list of lists) {
    all.set(list, next);
    next += list.length;
  }
  return all;
}

/** Keeps track of which parts of a buffer are free. */
export class Room {
  /** In order, and with something between them. */
  private readonly free: Stretch[];

  constructor(at: number, size: number) {
    this.free = [{ at, size }];
  }

  /** Returns where there is room, or null if there is none in one piece. */
  take(size: number): number | null {
    const index = this.free.findIndex((stretch) => stretch.size >= size);
    if (index < 0) return null;
    const stretch = this.free[index];
    const { at } = stretch;
    if (stretch.size === size) this.free.splice(index, 1);
    else this.free[index] = { at: at + size, size: stretch.size - size };
    return at;
  }

  give({ at, size }: Stretch): void {
    const { free } = this;
    let next = free.findIndex((stretch) => stretch.at > at);
    if (next < 0) next = free.length;
    const given = { at, size };
    const [before, after] = [free[next - 1], free[next]];
    let [first, count] = [next, 0];
    if (after && at + size === after.at) {
      given.size += after.size;
      count++;
    }
    if (before && before.at + before.size === at) {
      given.at = before.at;
      given.size += before.size;
      first--;
      count++;
    }
    free.splice(first, count, given);
  }
}

/** One bit for each layer that has any tiles. */
function layersIn(layers: StoredTiles[]): number {
  return layers.reduce((bits, tiles, i) => (tiles.size > 0 ? bits | (1 << i) : bits), 0) >>> 0;
}
