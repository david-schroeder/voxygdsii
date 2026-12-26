import { describe, expect, test } from "vitest";

import type { Tracks } from "@/pdk/tech";

import {
  binBitsFor,
  bitsOf,
  centerOf,
  describeLayer,
  joinStats,
  firstPeriodOf,
  extentOfTiles,
  LayerPacker,
  RepeatFinder,
  splitRuns,
  TILE_BITS,
  TileEstimate,
  TILE_SIZE,
  tilesIn,
  tileTracks,
  unpackWire,
  type Extent,
  type LayerGrid,
  type Repeat,
  type PackedBatch,
  type ShapeBatch,
  type ShapeSink,
  type TrackOrigins,
} from "./loose-layers";

const vertical: Tracks = { direction: "vertical", width: 4, period: 20, offsets: [2, 13] };
const horizontal: Tracks = { ...vertical, direction: "horizontal" };
const repeat = { length: 6, step: 10 };

/** Everything around the first tile. */
const AROUND: Extent = [-TILE_SIZE, -TILE_SIZE, TILE_SIZE * 2, TILE_SIZE * 2];

interface Options {
  origin?: { x: number; y: number };
  repeat?: Repeat;
  extent?: Extent;
  mostShapes?: number;
  mostHeld?: number;
  origins?: TrackOrigins;
}

/** The lower edge of the wires on a track, if the first one begins at 0. */
const edgeOf = (track: number) => centerOf(vertical, track) - vertical.width / 2;

function pack(tracks: Tracks | null, add: (sink: ShapeSink) => void, options: Options = {}) {
  const {
    origin = { x: 0, y: 0 },
    repeat = null,
    extent = AROUND,
    mostShapes,
    mostHeld,
    origins,
  } = options;
  const grid: LayerGrid = {
    ...{ layer: 0, binBits: 9 },
    tracks: tracks && tileTracks(tracks, origin, repeat),
  };
  const area = tilesIn(extent);
  let parts: (number[] | undefined)[] = [undefined];
  if (mostHeld) {
    const estimate = new TileEstimate(grid, area, origins);
    add(estimate);
    parts = estimate.planParts(mostHeld);
  }
  const packed = parts.map((tiles) => {
    const packer = new LayerPacker(grid, area, tiles, origins);
    add(packer);
    return { stats: packer.stats, batches: [...packer.batches(mostShapes)] };
  });
  return {
    ...{ grid, parts, batches: packed.flatMap(({ batches }) => batches) },
    layer: describeLayer(grid, joinStats(packed.map(({ stats }) => stats)))!,
    hiddenCount: packed.reduce((sum, { stats }) => sum + stats.hiddenCount, 0),
  };
}

/** The wires of a batch with their tile, track and start in it, length, and what they are. */
function wiresOf({ grid, batch: { tiles, wires } }: PackedBatch) {
  return Array.from({ length: wires!.length / 2 }, (_, i) => {
    const { track, start, length, isFill, isRun } = unpackWire(wires![i * 2], wires![i * 2 + 1]);
    const { perTile } = grid.tracks!;
    const place = Math.floor(track / perTile) * 2;
    const kinds = [...(isFill ? ["fill"] : []), ...(isRun ? ["run"] : [])];
    return {
      tile: [...tiles.subarray(place, place + 2)],
      track: track % perTile,
      start,
      length,
      kinds,
    };
  });
}

/** All shapes, with runs taken apart, as rectangles with a 1 at the end if they are fill. */
function shapesOf({ batches }: { batches: PackedBatch[] }): number[][] {
  const all: number[][] = [];
  for (const packed of batches) {
    const { grid, batch } = packed;
    for (const { tile, track, start, length, kinds } of batch.wires ? wiresOf(packed) : []) {
      const { tracks, origin, repeat } = grid.tracks!;
      const isHorizontal = tracks.direction === "horizontal";
      const [along, across] = isHorizontal ? tile : tile.toReversed();
      const first = firstPeriodOf(grid.tracks!, across) * tracks.offsets.length;
      const low = origin + centerOf(tracks, first + track) - tracks.width / 2;
      const isRun = kinds.includes("run");
      for (let from = 0; from < length; from += isRun ? repeat!.step : length) {
        const at = along * TILE_SIZE + start + from;
        const end = at + (isRun ? repeat!.length : length);
        const box = isHorizontal
          ? [at, low, end, low + tracks.width]
          : [low, at, low + tracks.width, end];
        // Only what is in the tile, because the tile next to it has the rest.
        const inside = box.map((v, i) => {
          const corner = tile[i % 2] * TILE_SIZE;
          return Math.min(Math.max(v, corner), corner + TILE_SIZE);
        });
        all.push([...inside, kinds.includes("fill") ? 1 : 0]);
      }
    }
    if (!batch.boxes) continue;
    const { pieces, keys, indexBits } = batch.boxes;
    const { binBits } = grid;
    const columnBits = TILE_BITS - binBits;
    for (let i = 0; i < pieces.length; i += 2) {
      const bits = (first: number, count: number) => bitsOf(pieces[i], pieces[i + 1], first, count);
      const keyBits = (first: number, count: number) => bitsOf(keys[i], keys[i + 1], first, count);
      const column = bits(binBits * 4 + 1, columnBits);
      expect([keyBits(0, indexBits), keyBits(indexBits, columnBits)]).toEqual([i / 2, column]);
      const row = keyBits(indexBits + columnBits, 32);
      const place = Math.floor(row / 2 ** columnBits) * 2;
      const x = batch.tiles[place] * TILE_SIZE + column * 2 ** binBits;
      const y = batch.tiles[place + 1] * TILE_SIZE + (row % 2 ** columnBits) * 2 ** binBits;
      const [x0, y0, x1, y1] = [0, 1, 2, 3].map((k) => bits(k * binBits, binBits));
      all.push([x + x0, y + y0, x + x1 + 1, y + y1 + 1, bits(binBits * 4, 1)]);
    }
  }
  return all;
}

const areaOf = (boxes: number[][]) =>
  boxes.reduce((sum, [x0, y0, x1, y1]) => sum + (x1 - x0) * (y1 - y0), 0);

/** Expects that the pieces inside each box fill it, and that there are no others. */
function expectToFill(pieces: number[][], boxes: number[][]) {
  for (const box of boxes) {
    const [x0, y0, x1, y1, fill] = box;
    const own = pieces.filter(
      (piece) =>
        piece[0] >= x0 && piece[1] >= y0 && piece[2] <= x1 && piece[3] <= y1 && piece[4] === fill,
    );
    expect(areaOf(own)).toBe(areaOf([box]));
  }
  expect(areaOf(pieces)).toBe(areaOf(boxes));
}

test("tiles count from the corner of the first site", () => {
  expect(tilesIn([0, 0, 1, TILE_SIZE])).toEqual({ x: 0, y: 0, columns: 1, rows: 1 });
  expect(tilesIn([-1, TILE_SIZE, TILE_SIZE + 1, TILE_SIZE * 3])).toEqual({
    ...{ x: -1, y: 1, columns: 3, rows: 2 },
  });
});

test("bins are some 16 wires wide", () => {
  expect([18, 72, 144, 288, 8000].map(binBitsFor)).toEqual([9, 10, 11, 12, 12]);
});

describe("wires", () => {
  test("have tracks and places that count from their tile", () => {
    const packed = pack(
      vertical,
      (sink) => {
        sink.addWire(36, -30, 70, false);
        sink.addWire(65, 100, 101, true);
      },
      { origin: { x: 15, y: -5 } },
    );
    expect(packed.batches).toHaveLength(1);
    // The first tile has the period that starts at -35, too, and track 5 is in the one at 25.
    expect(firstPeriodOf(packed.grid.tracks!, 0)).toBe(-1);
    expect(wiresOf(packed.batches[0])).toEqual([
      { tile: [0, -1], track: 7, start: TILE_SIZE - 30, length: 30, kinds: [] },
      { tile: [0, 0], track: 7, start: 0, length: 70, kinds: [] },
      { tile: [0, 0], track: 10, start: 100, length: 1, kinds: ["fill"] },
    ]);
    // The center of track 5 is at 38, and that of track 8 at 67.
    expect(packed.layer).toMatchObject({ count: 2, extent: [36, -30, 69, 101] });
  });

  test.each([vertical, horizontal])(
    "are in both tiles if they are on the edge ($direction)",
    (tracks) => {
      const packed = pack(tracks, (sink) => sink.addWire(-2, 10, 20, false), {
        origin: { x: 2, y: 2 },
      });
      const wires = wiresOf(packed.batches[0]);
      const tiles = [
        [-1, 0],
        [0, 0],
      ].map((tile) => (tracks === vertical ? tile : tile.toReversed()));
      expect(wires.map(({ tile }) => tile)).toEqual(tiles);
      for (const { track } of wires) expect(track).toBeLessThan(packed.grid.tracks!.perTile);
      expect(areaOf(shapesOf(packed))).toBe(4 * 10);
      expect(packed.layer.count).toBe(1);
    },
  );
});

describe("tracks that begin at different places", () => {
  // The tiles around the first one, row by row.
  const ofTile = Uint8Array.of(0, 0, 0, 0, 1, 0, 0, 0, 0);
  const origins = { list: [0, 5], ofTile };

  test.each([vertical, horizontal])(
    "let a wire be on a track only in some tiles ($direction)",
    (tracks) => {
      const [start, end] = [-50, TILE_SIZE + 30];
      const packed = pack(
        tracks,
        (sink) => {
          // On a track in the first tile, and in those around it.
          sink.addWire(edgeOf(6) + 5, start, end, false);
          sink.addWire(edgeOf(6), start, end, true);
        },
        { origins },
      );
      const boxAt = (low: number, fill: number) =>
        tracks === vertical ? [low, start, low + 4, end, fill] : [start, low, end, low + 4, fill];
      expectToFill(shapesOf(packed), [boxAt(edgeOf(6) + 5, 0), boxAt(edgeOf(6), 1)]);
      // Tiles are only together if tracks begin at the same place in them.
      expect(packed.batches.map(({ grid }) => grid.tracks!.origin)).toEqual([0, 5]);
      expect(packed.batches.map((own) => wiresOf(own).map(({ kinds }) => kinds))).toEqual([
        [["fill"], ["fill"]],
        [[]],
      ]);
      // Each still counts as one shape.
      expect(packed.layer).toMatchObject({ count: 2 });
    },
  );

  test("take runs apart where they are off the tracks", () => {
    const start = -repeat.step * 3;
    const packed = pack(vertical, (sink) => sink.addRun(edgeOf(2), start, 6, repeat), {
      ...{ repeat, origins },
    });
    const all = Array.from({ length: 6 }, (_, i) => {
      const from = start + i * repeat.step;
      return [edgeOf(2), from, edgeOf(2) + 4, from + repeat.length, 0];
    });
    expect(shapesOf(packed).map(String).sort()).toEqual(all.map(String).sort());
    const counts = packed.batches.map(({ batch }) => [
      (batch.wires?.length ?? 0) / 2,
      (batch.boxes?.pieces.length ?? 0) / 2,
    ]);
    expect(counts).toEqual([
      [1, 0],
      [0, 3],
    ]);
  });
});

describe("runs", () => {
  test("hold shapes that repeat in the most common way", () => {
    const packed = pack(
      vertical,
      (sink) => {
        sink.addRun(edgeOf(0), 100, 50, repeat);
        sink.addRun(edgeOf(1), 100, 2, { length: 6, step: 15 });
        sink.addWire(edgeOf(1), 20, 40, false);
        sink.addWire(edgeOf(1), 50, 56, true);
      },
      { repeat },
    );
    const [{ grid, batch }] = packed.batches;
    const listOf = (batch: ShapeBatch) =>
      wiresOf({ grid, batch }).map(({ track, start, length, kinds }) => [
        ...[track, start, length],
        ...kinds,
      ]);
    // The tile has two tracks before track 0.
    const [first, second] = [2, 3];
    expect(listOf(batch)).toEqual([
      [first, 100, 496, "run"],
      // Single shapes can still become part of a run on the GPU.
      [second, 100, 6, "run"],
      [second, 115, 6, "run"],
      [second, 20, 20],
      [second, 50, 6, "fill"],
    ]);
    expect(packed.layer.count).toBe(50 + 2 + 2);

    // Only the runs on the second track are turned into wires.
    const split = splitRuns(batch.wires!, repeat, Uint32Array.of(1 << second));
    expect(listOf({ ...batch, wires: split })).toEqual([
      [first, 100, 496, "run"],
      ...[
        [second, 100, 6],
        [second, 115, 6],
        [second, 20, 20],
      ],
      [second, 50, 6, "fill"],
    ]);
    const all = splitRuns(batch.wires!, repeat, Uint32Array.of(1 << first));
    expect(listOf({ ...batch, wires: all })).toHaveLength(50 + 4);
    expect(listOf({ ...batch, wires: all })[49]).toEqual([first, 100 + 490, 6]);
  });

  test("are cut between shapes, and shapes along the edge of the tile", () => {
    const start = TILE_SIZE - 23;
    const packed = pack(vertical, (sink) => sink.addRun(0, start, 5, repeat), { repeat });
    // The third shape reaches from 3 before the edge to 3 behind it.
    expect(
      wiresOf(packed.batches[0]).map(({ tile, start, length, kinds }) => [
        ...[tile[1], start, length],
        ...kinds,
      ]),
    ).toEqual([
      [0, TILE_SIZE - 23, 16, "run"],
      [0, TILE_SIZE - 3, 3],
      [1, 0, 3],
      [1, 7, 16, "run"],
    ]);
  });

  test("are found among single shapes, but only if many are alike", () => {
    const repeatOf = (single: number, repeated: number) => {
      const finder = new RepeatFinder();
      for (let i = 0; i < single; i++) finder.addWire(i + 10, 0, 6);
      for (let i = 0; i < repeated; i++) finder.addWire(3, i * 10, i * 10 + 6);
      finder.countWires(single + repeated);
      return finder.finish();
    };
    expect(repeatOf(5, 20)).toEqual(repeat);
    expect(repeatOf(20, 3)).toBeNull();
  });
});

test("boxes are cut along the bins", () => {
  const boxes = [
    [-690, 20, 2510, 40, 0],
    [110, -920, 111, -120, 0],
    [334, 20, 1358, 1044, 1],
  ];
  const packed = pack(null, (sink) =>
    boxes.forEach(([x0, y0, x1, y1, fill]) => sink.addBox(x0, y0, x1, y1, fill === 1)),
  );
  expect(packed.layer).toMatchObject({ count: 3, extent: [-690, -920, 2510, 1044] });
  const pieces = shapesOf(packed);
  expectToFill(pieces, boxes);
  // There is so little in the tiles that they have the widest bins. Two boxes are in several tiles.
  expect(packed.batches.map(({ grid }) => grid.binBits)).toEqual([13]);
  expect(pieces).toHaveLength(2 + 1 + 1);

  // Many small boxes in the first tile, so that its bins are narrower. The long one is cut there, too.
  const crowd = Array.from({ length: 5000 }, (_, i) => [(i % 100) * 40, Math.floor(i / 100) * 40]);
  const crowded = pack(null, (sink) => {
    for (const [x, y] of crowd) sink.addBox(x, y, x + 10, y + 10, false);
    for (const y of [0, TILE_SIZE]) sink.addBox(9000, y + 10_000, 9000 + 5000, y + 10_010, false);
  });
  expect(crowded.batches.map(({ grid }) => grid.binBits).sort()).toEqual([13, 9]);
  const others = shapesOf(crowded).filter(([, y0]) => y0 >= 10_000);
  expect(others.filter(([, y0]) => y0 < TILE_SIZE)).toHaveLength(11);
  expect(others.filter(([, y0]) => y0 > TILE_SIZE)).toHaveLength(1);
});

test("boxes that overlap are merged, except for metal fill with others", () => {
  const boxes = [
    [0, 0, 100, 100, 0],
    [0, 0, 100, 100, 0],
    [50, 50, 150, 150, 0],
    // Together with the first ones, this is a single box.
    [100, 0, 200, 100, 0],
    [0, 0, 100, 100, 1],
  ];
  const packed = pack(null, (sink) =>
    boxes.forEach(([x0, y0, x1, y1, fill]) => sink.addBox(x0, y0, x1, y1, fill === 1)),
  );
  // They still count as different shapes.
  expect(packed.layer).toMatchObject({ count: 5, extent: [0, 0, 200, 150] });
  const sorted = shapesOf(packed).sort((a, b) => a[4] - b[4] || a[1] - b[1]);
  expect(sorted).toEqual([
    [0, 0, 200, 100, 0],
    [50, 100, 150, 150, 0],
    [0, 0, 100, 100, 1],
  ]);
});

test("finds the extent of some tiles", () => {
  const area = { x: -1, y: 2, columns: 3, rows: 4 };
  const [x0, y0, x1, y1] = extentOfTiles(area, [4, 8, 10]);
  expect([x0, y0, x1, y1].map((v) => v / TILE_SIZE)).toEqual([0, 3, 2, 6]);
});

describe("batches", () => {
  // A simple generator, so that every run has the same shapes.
  let seed = 1;
  const random = (low: number, high: number) => {
    seed = (seed * 48271) % 2147483647;
    return low + (seed % (high - low));
  };
  const tracksIn = (TILE_SIZE / 20) * 2;
  // Every wire has its own track, and every box its own row, so that nothing overlaps.
  const wires = Array.from({ length: 400 }, (_, i) => {
    const track = Math.floor(((i - 100) * tracksIn) / 150);
    const start = random(-TILE_SIZE, TILE_SIZE * 1.5);
    const end = start + (i % 4 === 0 ? 6 : random(1, TILE_SIZE / 2));
    return { track, start, end, isFill: i % 3 === 0 };
  });
  const boxes = Array.from({ length: 60 }, (_, i) => {
    const [x, y] = [random(-TILE_SIZE, TILE_SIZE), (i - 25) * 9000];
    return [x, y, x + random(1, TILE_SIZE / 2), y + random(1, 9000), i % 2];
  });

  test.each([vertical, horizontal])("have all shapes together ($direction)", (tracks) => {
    const origin = { x: 7, y: 9 };
    const lowOf = (track: number) => edgeOf(track) - (tracks === vertical ? origin.x : origin.y);
    const addWires = (sink: ShapeSink) => {
      sink.addHidden(-TILE_SIZE, TILE_SIZE);
      for (const { track, start, end, isFill } of wires) {
        sink.addWire(lowOf(track), start, end, isFill);
      }
    };
    const addBoxes = (sink: ShapeSink) => {
      for (const [x0, y0, x1, y1, fill] of boxes) sink.addBox(x0, y0, x1, y1, fill === 1);
    };
    const expected = wires.map(({ track, start, end, isFill }) => {
      const low = lowOf(track);
      const box = tracks === vertical ? [low, start, low + 4, end] : [start, low, end, low + 4];
      return [...box, isFill ? 1 : 0];
    });
    const sorted = (shapes: number[][]) => shapes.map(String).sort();
    for (const [add, all] of [
      [addWires, expected],
      [addBoxes, boxes],
    ] as const) {
      const options = { origin, repeat, extent: AROUND.map((v) => v * 4) as Extent };
      const whole = pack(tracks, add, options);
      expect(whole.batches).toHaveLength(1);
      expectToFill(shapesOf(whole), all);
      const cut = pack(tracks, add, { ...options, mostShapes: 200, mostHeld: 300 });
      expect(cut.parts.length).toBeGreaterThan(1);
      expect(cut.batches.length).toBeGreaterThan(1);
      expect(sorted(shapesOf(cut))).toEqual(sorted(shapesOf(whole)));
      // Those that reach into several parts only count once.
      expect(cut.layer).toEqual(whole.layer);
      expect(cut.hiddenCount).toBe(add === addWires ? 1 : 0);
      // No tile is in two of them.
      const tiles = cut.batches.flatMap(({ batch: { tiles } }) =>
        Array.from({ length: tiles.length / 2 }, (_, i) => `${tiles[i * 2]}/${tiles[i * 2 + 1]}`),
      );
      expect(new Set(tiles).size).toBe(tiles.length);
    }
  });
});

test("walls count what faces each way, compared to the area from above", () => {
  const wallsOf = (tracks: Tracks | null, add: (sink: ShapeSink) => void, options?: Options) =>
    pack(tracks, add, options).layer.walls;
  // Vertical wires that are 4 wide: 160 long in total, with 2 ends.
  const wires = wallsOf(vertical, (sink) => {
    sink.addWire(edgeOf(0), 0, 100, false);
    sink.addWire(edgeOf(1), 0, 60, true);
  });
  expect(wires).toEqual([160 / 640, 8 / 640]);
  // A run counts as its shapes, not as one long wire.
  const repeat = { length: 4, step: 10 };
  const run = wallsOf(vertical, (sink) => sink.addRun(0, 0, 10, repeat), { repeat });
  expect(run).toEqual([40 / 160, 40 / 160]);
  const boxes = wallsOf(null, (sink) => {
    sink.addBox(0, 0, 20, 5, false);
    sink.addBox(0, 0, 20, 15, true);
  });
  expect(boxes).toEqual([20 / 400, 40 / 400]);
});
