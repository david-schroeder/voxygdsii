import { beforeAll, describe, expect, test, vi } from "vitest";

import { TILE_SIZE } from "./loose-layers";
import type { StoredLayout } from "./stored-layout";
import { EMPTY, MACRO_NUMBERS, NOT_LOADED, Room, TILE_HEADER, TileCache } from "./tile-cache";

describe("Room", () => {
  test("finds the first place that is large enough", () => {
    const room = new Room(10, 100);
    expect([room.take(30), room.take(30), room.take(30)]).toEqual([10, 40, 70]);
    expect(room.take(11)).toBeNull();
    room.give({ at: 40, size: 30 });
    expect(room.take(31)).toBeNull();
    expect([room.take(20), room.take(11), room.take(10)]).toEqual([40, null, 60]);
    expect([room.take(10), room.take(1)]).toEqual([100, null]);
  });

  test("joins what is free, in any order", () => {
    const orders = [
      [0, 1, 2],
      [0, 2, 1],
      [1, 0, 2],
      [2, 1, 0],
    ];
    for (const order of orders) {
      const room = new Room(5, 30);
      const places = [0, 1, 2].map(() => room.take(10)!);
      for (const i of order) room.give({ at: places[i], size: 10 });
      expect(room.take(30)).toBe(5);
    }
  });
});

describe("TileCache", () => {
  beforeAll(() => {
    vi.stubGlobal("GPUBufferUsage", { STORAGE: 128, COPY_DST: 8 });
    return () => vi.unstubAllGlobals();
  });

  // Four tiles in a row. The first two are next to each other in a batch, and the last is empty.
  const starts = Uint32Array.of(0, 1, 1, 3);
  const wires = Uint32Array.of(11, 12, 21, 22, 23, 24);
  const wiresOf = (tile: number) => ({
    marks: Uint32Array.of(100 + tile),
    starts: starts.subarray(tile, tile + 2),
    wires: wires.subarray(starts[tile] * 2, starts[tile + 1] * 2),
    origin: -7,
  });
  const boxes = {
    marks: Uint32Array.of(200),
    starts: Uint32Array.of(5, 6),
    pieces: Uint32Array.of(31, 32),
  };
  const tracks = { repeat: { length: 2, step: 5 } };
  const stored = {
    layout: {
      loose: [
        { layer: 3, tracks },
        { layer: 4, tracks },
      ],
      macros: [],
    },
    macros: [],
    tiles: { x: 0, y: 0, columns: 4, rows: 1 },
    loose: [
      {
        tiles: new Map(
          [0, 2].map((tile) => [tile, { bins: [9, 11], wires: wiresOf(tile), boxes: null }]),
        ),
      },
      {
        tiles: new Map([
          [0, { bins: [10, 10], wires: wiresOf(0), boxes }],
          [1, { bins: [11, 9], wires: null, boxes }],
        ]),
      },
    ],
  } as unknown as StoredLayout;
  // The numbers of tiles are 2 headers, and then 4, or 1 + 2 + 2 for wires and boxes each.
  const SIZES = [20 + 5 + 10, 20 + 5, 20 + 7];
  const TABLE = 1 + 4;

  /** The cache may take so many numbers, and the GPU has so many. */
  async function create(numbers: number, available = Infinity, shown = stored) {
    let memory = new Uint32Array();
    let isTooLarge = false;
    const device = {
      pushErrorScope: () => {},
      popErrorScope: async () => (isTooLarge ? new Error("out of memory") : null),
      limits: { maxBufferSize: 1e9, maxStorageBufferBindingSize: 1e9 },
      createBuffer: ({ size }: { size: number }) => {
        isTooLarge = size / 4 > available;
        memory = new Uint32Array(size / 4);
        return { size, destroy: () => {} };
      },
      queue: {
        writeBuffer: (_: unknown, at: number, data: Uint32Array) => memory.set(data, at / 4),
      },
    } as unknown as GPUDevice;
    const cache = await TileCache.create(device, shown, numbers * 4);
    /** Reads a layer of a tile like the shader. */
    const read = (tile: number, layer: number) => {
      const start = memory[1 + tile];
      if (start <= EMPTY) return start;
      const [marks, firstTrack, firstWire, firstRow, firstPiece] = memory.subarray(
        start + layer * TILE_HEADER,
      );
      const listOf = (at: number, first: number) =>
        at && [...memory.subarray(first + memory[at] * 2, first + memory[at + 1] * 2)];
      const maps = firstTrack && firstRow ? 2 : 1;
      return {
        marks: marks && [...memory.subarray(marks, marks + maps)],
        wires: listOf(firstTrack, firstWire),
        pieces: listOf(firstRow, firstPiece),
      };
    };
    const loaded = () => [0, 1, 2, 3].filter((tile) => memory[1 + tile] > EMPTY);
    return { cache, read, loaded, memory: () => memory };
  }

  test("puts all lists of a tile where the shader finds them", async () => {
    const { cache, read } = await create(1000);
    // There is a bit of spare room.
    expect(cache.buffer.size / 4).toBe(TABLE + SIZES[0] + SIZES[1] + SIZES[2] + 2);
    expect([read(0, 0), read(3, 0)]).toEqual([NOT_LOADED, EMPTY]);
    expect(cache.load([2, 0, 1, 3], 1e6)).toBe(true);
    expect(cache.loadedCount).toBe(3);
    const first = { marks: [100], wires: [11, 12], pieces: 0 };
    expect(read(0, 0)).toEqual(first);
    expect(read(0, 1)).toEqual({ marks: [100, 200], wires: [11, 12], pieces: [31, 32] });
    expect(read(1, 0)).toEqual({ marks: 0, wires: 0, pieces: 0 });
    expect(read(1, 1)).toEqual({ marks: [200], wires: 0, pieces: [31, 32] });
    expect(read(2, 0)).toEqual({ marks: [102], wires: [21, 22, 23, 24], pieces: 0 });
  });

  test("has the tiles of macros, and loads them where copies need them", async () => {
    // Two tiles, of which the right one is in the last tile of the design.
    const extent = [0, 0, TILE_SIZE + 100, 100];
    const copies = Int32Array.of(2 * TILE_SIZE - 50, 500, 0, 40, 900, 1);
    const [first] = stored.layout.loose;
    const own = [
      { bins: [9, 11], wires: wiresOf(0), boxes: null },
      { bins: [9, 11], wires: null, boxes },
    ];
    const withMacro = {
      ...{ ...stored, layout: { ...stored.layout, macros: [{ extent, copies, layers: [first] }] } },
      macros: [
        {
          tiles: { x: 0, y: 0, columns: 2, rows: 1 },
          layers: [new Map(own.map((lists, tile) => [tile, lists])), new Map()],
        },
      ],
    } as unknown as StoredLayout;
    const { cache, memory } = await create(1000, Infinity, withMacro);
    const { starts, listed, copies: list, macros, ownLayers, size } = cache.copyLists;
    expect(ownLayers).toBe(0b11);
    expect(Math.min(...size)).toBeGreaterThan(0);
    const numbers = () => new Int32Array(memory().buffer);
    // The table has the tiles of the design, and then those of the macro.
    expect(starts).toBe(1 + 4 + 2);
    expect([...memory().subarray(1, starts)]).toEqual(
      [0, 0, 0, 1, 0, 0].map((isEmpty) => (isEmpty ? EMPTY : NOT_LOADED)),
    );
    expect(memory()[listed - 1]).toBe(list - listed);
    expect([...numbers().subarray(list, macros)]).toEqual([
      ...[...copies.subarray(0, 3), 0],
      ...[...copies.subarray(3), 0],
    ]);
    expect([...numbers().subarray(macros, macros + MACRO_NUMBERS)]).toEqual([
      ...[...extent, 0, 0, 2, 1],
      ...[1 + 4, 0b01],
    ]);

    const loaded = () => [0, 1, 2, 3, 4, 5].filter((tile) => memory()[1 + tile] > EMPTY);
    // The copy that is turned by 90 degrees is in the first tile, and in one that doesn't exist.
    expect(cache.load([0], 1e6)).toBe(true);
    expect(loaded()).toEqual([0, 4]);
    expect(cache.load([3], 1e6)).toBe(true);
    expect(loaded()).toEqual([0, 4, 5]);

    // What a map needs to draw a place: the tile of the design, and the parts of copies in it.
    expect(cache.partsIn([-100, 0, 100, 60])).toEqual([
      { tile: 0, x: 0, y: 0, copy: [0, 0, 0], index: -1, box: [0, 0, TILE_SIZE, TILE_SIZE] },
    ]);
    const turned = cache.partsIn([0, 950, 100, 960]);
    expect(turned.map(({ tile }) => tile)).toEqual([0, 4]);
    expect(Array.from(turned[1].copy)).toEqual([40, 900, 1]);
    expect(turned[1].box).toEqual([0, 0, TILE_SIZE, 100]);
    expect(turned[1].index).toBe(1);
    expect([cache.startOf(4), cache.startOf(1)]).toEqual([memory()[1 + 4], undefined]);

    // Where its tracks are, and how long its runs are.
    const start = memory()[1 + 4];
    expect([...numbers().subarray(start + 5, start + 10)]).toEqual([-7, 2, 5, 9, 11]);

    // Which numbers stand for the highlighted net in each copy.
    const orientations = () => [list + 2, list + 6].map((at) => memory()[at]);
    cache.highlight(Uint8Array.of(2, 0b100, 0b1010));
    expect(orientations()).toEqual([0b100 << 8, (0b1010 << 8) | 1]);
    cache.highlight(null);
    expect(orientations()).toEqual([0, 1]);
  });

  test("loads tiles again when their shapes have got the numbers of nets", async () => {
    const own = { ...wiresOf(2), wires: Uint32Array.of(21, 22, 23, 24) };
    const [first, second] = stored.loose;
    const tiles = new Map([...first.tiles, [2, { bins: [9, 11], wires: own, boxes: null }]]);
    const changing = { ...stored, loose: [{ ...first, tiles }, second] };
    const { cache, read } = await create(1000, Infinity, changing);
    const inTile = () => (read(2, 0) as { wires: number[] }).wires;
    cache.load([0, 1, 2], 1e6);
    own.wires[3] += 2 ** 28;
    cache.takeNets();
    // Without a net, rays don't need the numbers, so the other tiles come first.
    expect(cache.load([0, 1, 2], 1)).toBe(true);
    expect(inTile()).toEqual([21, 22, 23, 24]);
    expect(cache.startOf(2)).toBeDefined();
    cache.highlight(Uint8Array.of(2));
    expect(cache.startOf(2)).toBeUndefined();
    expect(cache.load([0, 1, 2], 1)).toBe(false);
    expect(cache.load([0, 1, 2], 1e6)).toBe(true);
    expect(cache.startOf(2)).toBeDefined();
    expect(inTile()).toEqual([21, 22, 23, 24 + 2 ** 28]);

    // A run that was split takes more room.
    const split = { ...own, starts: Uint32Array.of(1, 4), wires: Uint32Array.of(1, 2, 3, 4, 5, 6) };
    tiles.set(2, { bins: [9, 11], wires: split, boxes: null });
    cache.takeNets();
    expect(cache.load([2], 1e6)).toBe(false);
    expect(cache.startOf(2)).toBeUndefined();
    expect(cache.load([2], 1e6)).toBe(true);
    expect(inTile()).toEqual([1, 2, 3, 4, 5, 6]);
  });
  test("loads some tiles at once, the first ones first", async () => {
    const { cache, loaded } = await create(1000);
    expect(cache.load([1, 2, 0], 1)).toBe(false);
    expect(loaded()).toEqual([1]);
    expect(cache.load([1, 2, 0], (SIZES[2] + 1) * 4)).toBe(true);
    expect(loaded()).toEqual([0, 1, 2]);
  });

  test("copies large tiles in parts", async () => {
    const own = { ...wiresOf(2), wires: Uint32Array.from({ length: 300_000 }, (_, i) => i) };
    const [first, second] = stored.loose;
    const tiles = new Map([...first.tiles, [2, { bins: [9, 11], wires: own, boxes: null }]]);
    const large = { ...stored, loose: [{ ...first, tiles }, second] };
    const { cache, loaded, memory } = await create(400_000, Infinity, large);
    const wires = () => {
      const at = memory()[cache.startOf(2)! + 2] + own.starts[0] * 2;
      return memory().slice(at, at + own.wires.length);
    };
    // Rays don't find it before all of it is there.
    expect([1, 2].map(() => cache.load([2], 5e5))).toEqual([false, false]);
    expect(loaded()).toEqual([]);
    expect(cache.load([2], 5e5)).toBe(true);
    expect(loaded()).toEqual([2]);
    expect(wires()).toEqual(own.wires);

    // It keeps its shapes while it gets the numbers of nets, and others only wait for a moment.
    own.wires[299_999] += 2 ** 28;
    cache.takeNets();
    expect(cache.load([2], 5e5)).toBe(true);
    expect(cache.load([2, 0], 5e5)).toBe(false);
    expect(loaded()).toEqual([2]);
    expect(cache.load([2, 0], 5e5)).toBe(true);
    expect(loaded()).toEqual([0, 2]);
    expect(wires()).toEqual(own.wires);

    // If nobody needs it any more, it makes room for others.
    const { cache: other, loaded: inOther } = await create(400_000, Infinity, large);
    expect(other.load([2], 5e5)).toBe(false);
    expect(other.load([0], 5e5)).toBe(true);
    expect(inOther()).toEqual([0]);
    expect([1, 2, 3].map(() => other.load([2], 5e5))).toEqual([false, false, true]);
    expect(inOther()).toEqual([0, 2]);
  });

  test("drops what is needed least if there is no more room", async () => {
    const { cache, loaded } = await create(TABLE + SIZES[0] + SIZES[1]);
    cache.load([0, 1], 1e6);
    expect(loaded()).toEqual([0, 1]);
    // Tile 2 needs more room than tile 1 has, and nobody looks at either of the others.
    expect(cache.load([2], 1e6)).toBe(true);
    expect(loaded()).toEqual([1, 2]);
    // There is no room for tile 0, unless a more important one goes.
    expect(cache.load([2, 1, 0], 1e6)).toBe(true);
    expect(loaded()).toEqual([1, 2]);
    expect(cache.load([0, 1, 2], 1e6)).toBe(true);
    expect(loaded()).toEqual([0, 1]);
  });

  test("takes less if the GPU has no more memory", async () => {
    const { cache, loaded } = await create(1000, TABLE + SIZES[0] + 1);
    expect(cache.buffer.size / 4).toBe(TABLE + SIZES[0]);
    expect(cache.load([1, 2], 1e6)).toBe(true);
    expect(loaded()).toEqual([1]);
    await expect(create(1000, TABLE + SIZES[0] - 1)).rejects.toThrow("enough memory");
  });

  test("has room for the largest tile, whatever the limit is", async () => {
    const { cache, loaded } = await create(1);
    expect(cache.buffer.size / 4).toBe(TABLE + SIZES[0]);
    expect(cache.load([0, 1, 2], 1e6)).toBe(true);
    expect(loaded()).toEqual([0]);
  });
});
