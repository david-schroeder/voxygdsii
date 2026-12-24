import { expect, test } from "vitest";

import type { GdsFile, GdsReference } from "./parse";
import { place, topCells, walk } from "./walk";

const reference = (name: string, change: Partial<GdsReference> = {}): GdsReference => ({
  ...{ name, mirrored: false, angle: 0, scale: 1, x: 0, y: 0, columns: 1, rows: 1 },
  ...{ columnStep: [0, 0], rowStep: [0, 0] },
  ...change,
});
const gdsOf = (cells: Record<string, GdsReference[]>): GdsFile => ({
  nmPerUnit: 1,
  cells: new Map(
    Object.entries(cells).map(([name, references]) => {
      const polygons = [{ layer: 1, datatype: 0, points: new Int32Array([1, 2]) }];
      return [name, { polygons, references, skippedPaths: 0 }];
    }),
  ),
});
/** Where the point (1, 2) of every cell ends up. */
function pointsOf(gds: GdsFile, top: string) {
  const placed: number[][] = [];
  let skipped = 0;
  walk(gds, top, {
    polygons: ([{ points }], placement) => {
      placed.push(place(placement, points[0], points[1]));
    },
    skip: (count) => (skipped += count),
  });
  return { points: placed.map((point) => point.map((v) => v + 0)), skipped };
}

test.each([
  [false, 0, [11, 22]],
  [false, 90, [8, 21]],
  [false, 180, [9, 18]],
  [false, 270, [12, 19]],
  [true, 0, [11, 18]],
  [true, 90, [12, 21]],
  [true, 180, [9, 22]],
  [true, 270, [8, 19]],
])("places a cell with mirroring %s and %s degrees", (mirrored, angle, expected) => {
  const gds = gdsOf({ top: [reference("a", { mirrored, angle, x: 10, y: 20 })], a: [] });
  expect(pointsOf(gds, "top").points[1]).toEqual(expected);
});

test("combines the orientations of nested cells", () => {
  const inner = { mirrored: true, angle: 90, x: 5, y: 7 };
  for (const mirrored of [false, true]) {
    for (const angle of [0, 90, 180, 270]) {
      const outer = { mirrored, angle, x: 100, y: 200 };
      const gds = gdsOf({ top: [reference("a", outer)], a: [reference("b", inner)], b: [] });
      // Placing the point step by step gives the same result.
      const [x, y] = pointsOf(gdsOf({ a: [reference("b", inner)], b: [] }), "a").points[1];
      const turns = { mirrored, quarterTurns: angle / 90, x: 100, y: 200 };
      expect(pointsOf(gds, "top").points[2]).toEqual(place(turns, x, y));
    }
  }
});

test("repeats grids, and counts what it can't place", () => {
  const grid = { columns: 2, rows: 2, columnStep: [10, 0], rowStep: [0, 100] } as const;
  const gds = gdsOf({
    top: [
      reference("a", { ...grid, columnStep: [10, 0], rowStep: [0, 100] }),
      reference("a", { angle: 45 }),
      reference("a", { scale: 2, columns: 3 }),
      reference("missing"),
    ],
    a: [],
  });
  const { points, skipped } = pointsOf(gds, "top");
  expect(points.slice(1)).toEqual([
    [1, 2],
    [11, 2],
    [1, 102],
    [11, 102],
  ]);
  expect(skipped).toBe(5);
  expect(topCells(gds)).toEqual(["top"]);
});

test("sorts cells that are in no other by what they draw", () => {
  const grid = reference("a", { columns: 3, rows: 2 });
  const gds = gdsOf({ small: [reference("a")], a: [], large: [grid], medium: [grid].slice(1) });
  gds.cells.get("medium")!.references = [reference("small")];
  expect(topCells(gds)).toEqual(["large", "medium"]);
});
