import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { describe, expect, test } from "vitest";

import { parseGds } from "@/gds/parse";
import { PDKS } from "@/pdk";
import type { Tracks } from "@/pdk/tech";

import { packCells } from "./cell-library";
import { LayoutBuilder } from "./layout";
import { bitsOf, LooseLayerBuilder, splitRuns, unpackWire, type LooseLayer } from "./loose-layers";

const [{ cells, tech }] = PDKS;
const file = gunzipSync(readFileSync(`public${cells}`));
const library = packCells(parseGds(file), tech);
const layerOf = (name: string) => tech.layers.findIndex((layer) => layer.name === name);
const [M3, V3, M4] = ["M3", "V3", "M4"].map(layerOf);
const tracks: Tracks = { direction: "vertical", width: 4, period: 20, offsets: [2, 13] };

/** A layout with a single cell and one layer outside of it. */
function build(
  layer: number,
  tracks: Tracks | null,
  add: (builder: LooseLayerBuilder) => void,
  origin = { x: 0, y: 0 },
) {
  const builder = new LayoutBuilder(library);
  builder.addCell([...library.cells.values()][0], 0, 0, false, false);
  const looseBuilder = new LooseLayerBuilder(layer, tracks);
  add(looseBuilder);
  return builder.finish([looseBuilder.finish(origin)]);
}
function wiresOf({ wires }: LooseLayer) {
  const { shapes, lengthBits, startBits } = wires!;
  return Array.from({ length: shapes.length / 2 }, (_, i) => {
    const wire = unpackWire(shapes[i * 2], shapes[i * 2 + 1], lengthBits, startBits);
    const kinds = [...(wire.isFill ? ["fill"] : []), ...(wire.isRun ? ["run"] : [])];
    return [wire.track, wire.start, wire.length, ...kinds];
  });
}
/** The pieces of a layer's boxes with their bins, from the corner of the first site. */
function piecesOf({ bins, boxes }: LooseLayer) {
  const { pieces, keys, indexBits, columnBits } = boxes!;
  return Array.from({ length: pieces.length / 2 }, (_, i) => {
    const [low, high] = pieces.subarray(i * 2, i * 2 + 2);
    const key = keys.subarray(i * 2, i * 2 + 2);
    const firstRow = indexBits + columnBits;
    expect(bitsOf(key[0], key[1], 0, indexBits)).toBe(i);
    const column = bitsOf(key[0], key[1], indexBits, columnBits);
    const row = bitsOf(key[0], key[1], firstRow, 64 - firstRow);
    const size = 2 ** bins.bits;
    expect(bitsOf(low, high, bins.bits * 4 + 1, 63 - bins.bits * 4)).toBe(column);
    const corner = [0, 1, 2, 3].map((k) => bitsOf(low, high, k * bins.bits, bins.bits));
    const [x, y] = [bins.x + column * size, bins.y + row * size];
    return {
      box: [x + corner[0], y + corner[1], x + corner[2] + 1, y + corner[3] + 1],
      isFill: bitsOf(low, high, bins.bits * 4, 1) === 1,
    };
  });
}

describe("wires", () => {
  test("count from the first period and the first site", () => {
    const { loose, max } = build(
      M3,
      tracks,
      (builder) => {
        builder.addWire(5, -30, 70, false);
        builder.addWire(8, 100, 101, true);
      },
      { x: 15, y: -5 },
    );
    expect(loose).toHaveLength(1);
    const { origin, trackCount, length } = loose[0].wires!;
    // Track 5 is the second one of the period that starts at 40.
    expect({ origin, trackCount, length }).toEqual({
      ...{ origin: { across: 40 - 15, along: -30 + 5 } },
      ...{ trackCount: 5, length: 131 },
    });
    expect(wiresOf(loose[0])).toEqual([
      [1, 0, 100],
      [4, 130, 1, "fill"],
    ]);
    expect(max[2]).toBe(tech.layers[M3].bottom + tech.layers[M3].thickness);
  });

  test("are split if they are too long to pack", () => {
    // These need 30 bits for the start and 22 for the track, which leaves 10.
    const { loose } = build(M3, tracks, (builder) => {
      builder.addWire(2 ** 22 - 1, 2 ** 29, 2 ** 29 + 2500, false);
      builder.addWire(0, 0, 1, false);
    });
    expect(loose[0].wires!.lengthBits).toBe(10);
    expect(wiresOf(loose[0])).toEqual([
      [2 ** 22 - 1, 2 ** 29, 1023],
      [2 ** 22 - 1, 2 ** 29 + 1023, 1023],
      [2 ** 22 - 1, 2 ** 29 + 2046, 454],
      [0, 0, 1],
    ]);
  });
});

describe("runs", () => {
  const repeat = { length: 6, step: 10 };

  test("hold shapes that repeat in the most common way", () => {
    const { loose, looseCount } = build(V3, tracks, (builder) => {
      builder.addRun(0, 100, 50, repeat);
      builder.addRun(1, 100, 2, { length: 6, step: 15 });
      builder.addWire(1, 20, 40, false);
      builder.addWire(1, 50, 56, true);
    });
    expect(loose[0].wires!.repeat).toEqual(repeat);
    expect(wiresOf(loose[0])).toEqual([
      [1, 0, 20],
      [1, 30, 6, "fill"],
      [0, 80, 496, "run"],
      // Single shapes can still become part of a run on the GPU.
      [1, 80, 6, "run"],
      [1, 95, 6, "run"],
    ]);
    expect(loose[0].boxes).toBeNull();
    expect(looseCount).toBe(50 + 2 + 2);

    // Only the runs on track 1 are turned into wires.
    const split = splitRuns(loose[0].wires!, Uint32Array.of(0b10));
    expect(wiresOf({ ...loose[0], wires: split })).toEqual([
      [1, 0, 20],
      [1, 30, 6, "fill"],
      [0, 80, 496, "run"],
      [1, 80, 6],
      [1, 95, 6],
    ]);
    const all = splitRuns(loose[0].wires!, Uint32Array.of(0b11));
    const wires = wiresOf({ ...loose[0], wires: all });
    expect(wires).toHaveLength(2 + 50 + 2);
    expect(wires.slice(50, 52)).toEqual([
      [0, 80 + 480, 6],
      [0, 80 + 490, 6],
    ]);
  });

  test("are found among single shapes, but only if many are alike", () => {
    const repeatOf = (single: number, repeated: number) =>
      build(M3, tracks, (builder) => {
        for (let i = 0; i < single; i++) builder.addWire(i + 10, 0, 6, false);
        for (let i = 0; i < repeated; i++) builder.addWire(3, i * 10, i * 10 + 6, false);
      }).loose[0].wires!.repeat;
    expect(repeatOf(5, 20)).toEqual(repeat);
    expect(repeatOf(20, 3)).toBeNull();
  });

  test("are split between shapes if they are too long to pack", () => {
    const { loose } = build(V3, tracks, (builder) => {
      builder.addRun(2 ** 22 - 1, 2 ** 29, 150, repeat);
      builder.addWire(0, 0, 6, false);
    });
    // 1023 units have room for 102 shapes.
    expect(wiresOf(loose[0]).slice(1)).toEqual([
      [2 ** 22 - 1, 2 ** 29, 101 * 10 + 6, "run"],
      [2 ** 22 - 1, 2 ** 29 + 1020, 47 * 10 + 6, "run"],
    ]);
  });
});

test("boxes are cut along the bins", () => {
  const boxes = [
    [-700, 40, 2500, 60],
    [100, -900, 101, -100],
    [324, 40, 1348, 1064],
  ];
  const { loose } = build(
    M4,
    null,
    (builder) => boxes.forEach(([x0, y0, x1, y1], i) => builder.addBox(x0, y0, x1, y1, i === 2)),
    { x: -10, y: 20 },
  );
  const [{ bins, wires }] = loose;
  expect(wires).toBeNull();
  expect(bins).toMatchObject({ bits: 9, x: -690, y: -920, width: 3200, height: 1964 });
  expect([bins.columns, bins.rows]).toEqual([7, 4]);

  const pieces = piecesOf(loose[0]);
  const area = ([x0, y0, x1, y1]: number[]) => (x1 - x0) * (y1 - y0);
  for (const [i, [x0, y0, x1, y1]] of boxes.entries()) {
    const moved = [x0 + 10, y0 - 20, x1 + 10, y1 - 20];
    const own = pieces.filter(
      ({ box, isFill }) =>
        isFill === (i === 2) &&
        box[0] >= moved[0] &&
        box[1] >= moved[1] &&
        box[2] <= moved[2] &&
        box[3] <= moved[3],
    );
    expect(own.reduce((sum, { box }) => sum + area(box), 0)).toBe(area(moved));
  }
  // The long ones cross 7 and 2 bins, and the square 2 x 3.
  expect(pieces).toHaveLength(7 + 2 + 6);
});

describe("walls", () => {
  test("count what faces each way, compared to the area from above", () => {
    const wallsOf = (tracks: Tracks | null, add: (builder: LooseLayerBuilder) => void) =>
      build(M3, tracks, add).loose[0].walls;
    // Vertical wires that are 4 wide: 160 long in total, with 2 ends.
    const wires = wallsOf(tracks, (builder) => {
      builder.addWire(0, 0, 100, false);
      builder.addWire(1, 0, 60, true);
    });
    expect(wires).toEqual([160 / 640, 8 / 640]);
    // A run counts as its shapes, not as one long wire.
    const run = wallsOf(tracks, (builder) => builder.addRun(0, 0, 10, { length: 4, step: 10 }));
    expect(run).toEqual([40 / 160, 40 / 160]);
    const boxes = wallsOf(null, (builder) => {
      builder.addBox(0, 0, 20, 5, false);
      builder.addBox(0, 0, 20, 15, true);
    });
    expect(boxes).toEqual([20 / 400, 40 / 400]);
  });
});
