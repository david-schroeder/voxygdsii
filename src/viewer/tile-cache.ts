import type { StoredLayout } from "./stored-layout";

/** Numbers per layer at the start of a tile. The shader's struct `Lists` has them. */
export const TILE_HEADER = 8;
/**
 * What the table has for a tile that isn't loaded, and for one without shapes. No tile can start
 * there, because of the table.
 */
export const NOT_LOADED = 0;
export const EMPTY = 1;

/** A stretch of the buffer. Both are counted in numbers. */
interface Stretch {
  at: number;
  size: number;
}

/**
 * Keeps the tiles that rays need in GPU memory, and drops others when there is no more room.
 *
 * All of them are in one buffer. After an unused number, it has a table that tells where each tile
 * is. A tile starts with a few numbers per layer, which tell where its lists are.
 */
export class TileCache {
  /** The tiles in the buffer. Those that rays needed last are at the end. */
  private readonly loaded = new Map<number, Stretch>();
  private readonly room: Room;

  /** `sizes` has how many numbers each tile takes, or 0 if it has no shapes. */
  private constructor(
    private readonly device: GPUDevice,
    private readonly stored: StoredLayout,
    private readonly sizes: Uint32Array,
    readonly buffer: GPUBuffer,
  ) {
    const table = new Uint32Array(1 + sizes.length);
    sizes.forEach((size, tile) => (table[1 + tile] = size > 0 ? NOT_LOADED : EMPTY));
    device.queue.writeBuffer(buffer, 0, table);
    this.room = new Room(table.length, buffer.size / 4 - table.length);
  }

  /** Takes up to so much memory. If the GPU has less, it makes do with that. */
  static async create(
    device: GPUDevice,
    stored: StoredLayout,
    mostBytes: number,
  ): Promise<TileCache> {
    const sizes = sizesOf(stored);
    const table = (1 + sizes.length) * 4;
    const { maxStorageBufferBindingSize, maxBufferSize } = device.limits;
    const allowed = Math.min(mostBytes, maxStorageBufferBindingSize, maxBufferSize);
    const total = sizes.reduce((sum, size) => sum + size * 4, table);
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
      if (!error) return new TileCache(device, stored, sizes, buffer);
      buffer.destroy();
      if (size === least) throw new Error("The GPU doesn't have enough memory for this layout");
      size = Math.max(Math.floor(size / 8) * 4, least);
    }
  }

  get loadedCount(): number {
    return this.loaded.size;
  }

  /**
   * Loads tiles in the given order, up to about as many bytes as given. Returns whether that is
   * all that can be done: either they are all there, or there is no room for more.
   */
  load(wanted: number[], mostBytes: number): boolean {
    const ranks = new Map(wanted.map((tile, rank) => [tile, rank]));
    for (const tile of wanted) {
      const stretch = this.loaded.get(tile);
      if (!stretch) continue;
      this.loaded.delete(tile);
      this.loaded.set(tile, stretch);
    }
    let left = mostBytes;
    for (const [rank, tile] of wanted.entries()) {
      const size = this.sizes[tile];
      if (size === 0 || this.loaded.has(tile)) continue;
      if (left <= 0) return false;
      const at = this.makeRoom(size, ranks, rank);
      if (at === null) return true;
      this.loaded.set(tile, { at, size });
      this.device.queue.writeBuffer(this.buffer, at * 4, this.assemble(tile, at));
      this.writeTable(tile, at);
      left -= size * 4;
    }
    return true;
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
      this.room.give(this.loaded.get(worst.tile)!);
      this.loaded.delete(worst.tile);
      this.writeTable(worst.tile, NOT_LOADED);
    }
  }

  private writeTable(tile: number, value: number): void {
    this.device.queue.writeBuffer(this.buffer, (1 + tile) * 4, Uint32Array.of(value));
  }

  /** Puts all lists of a tile together, for a certain place in the buffer. */
  private assemble(tile: number, at: number): Uint32Array<ArrayBuffer> {
    const { loose } = this.stored;
    const numbers = new Uint32Array(this.sizes[tile]);
    let next = loose.length * TILE_HEADER;
    const add = (list: Uint32Array) => {
      numbers.set(list, next);
      next += list.length;
      return at + next - list.length;
    };
    for (const [index, { tiles }] of loose.entries()) {
      const { wires, boxes } = tiles.get(tile) ?? {};
      const header = index * TILE_HEADER;
      const marks = [wires, boxes].flatMap((lists) => (lists ? [lists.marks] : []));
      if (marks.length > 0) numbers[header] = add(interleave(marks));
      // The tracks and rows count from the start of a batch, and this makes up for it.
      if (wires) {
        const [starts, shapes] = [wires.starts, wires.wires].map(add);
        numbers.set([starts, shapes - wires.starts[0] * 2], header + 1);
      }
      if (boxes) {
        const [starts, shapes] = [boxes.starts, boxes.pieces].map(add);
        numbers.set([starts, shapes - boxes.starts[0] * 2], header + 3);
      }
    }
    return numbers;
  }
}

/** How many numbers each tile takes. */
function sizesOf({ tiles, loose }: StoredLayout): Uint32Array {
  const sizes = new Uint32Array(tiles.columns * tiles.rows);
  for (const { tiles } of loose) {
    for (const [tile, { wires, boxes }] of tiles) {
      if (!sizes[tile]) sizes[tile] = loose.length * TILE_HEADER;
      for (const list of [...Object.values(wires ?? {}), ...Object.values(boxes ?? {})]) {
        sizes[tile] += list.length;
      }
    }
  }
  return sizes;
}

/** Takes numbers from lists of the same length in turns, so that one read gets those of all. */
function interleave(lists: Uint32Array[]): Uint32Array {
  if (lists.length === 1) return lists[0];
  const numbers = new Uint32Array(lists.length * lists[0].length);
  lists.forEach((list, k) => list.forEach((v, i) => (numbers[i * lists.length + k] = v)));
  return numbers;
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
