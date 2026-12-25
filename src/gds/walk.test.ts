import { expect, test } from "vitest";

import { parseGds, type GdsFile, type Orientation } from "./parse";
import { gdsFile, rect, reference } from "./test-file";
import { placeCells, placeInside, topCells, turn, turnBack } from "./walk";

/** Every cell has a rectangle that starts at (1, 2). */
const gdsOf = (cells: Record<string, number[][]>) =>
  parseGds(
    gdsFile(
      Object.fromEntries(
        Object.entries(cells).map(([name, inner]) => [name, [rect(1, 1, 2, 5, 6), ...inner]]),
      ),
    ),
  );
/** Where the point (1, 2) of every cell ends up. */
function pointsOf(gds: GdsFile, top: string) {
  const { placed, skipped } = placeCells(gds, top);
  const points = placed.flatMap(({ cell, places, ...orientation }) => {
    if (!cell) return [];
    const [[x, y]] = [...[...cell.shapes.values()][0].rects.chunks()];
    return placesIn(places).map((place) => pointAt(place, orientation, x, y));
  });
  const missing = placed.filter(({ cell }) => !cell).map(({ name }) => name);
  return { points, skipped, missing };
}
const placesIn = (places: Int32Array[]) =>
  places.flatMap((part) =>
    Array.from({ length: part.length / 2 }, (_, i) => part.slice(i * 2, i * 2 + 2)),
  );
function pointAt([left, bottom]: Iterable<number>, turned: Orientation, x: number, y: number) {
  const [dx, dy] = turn(turned, x, y);
  return [left + dx, bottom + dy];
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
  const gds = gdsOf({ top: [reference("a", 10, 20, { mirrored, angle })], a: [] });
  expect(pointsOf(gds, "top").points[1]).toEqual(expected);
});

test("combines the orientations of nested cells", () => {
  const inner = reference("b", 5, 7, { mirrored: true, angle: 90 });
  for (const mirrored of [false, true]) {
    for (const angle of [0, 90, 180, 270]) {
      const outer = reference("a", 100, 200, { mirrored, angle });
      const gds = gdsOf({ top: [outer], a: [inner], b: [] });
      // Placing the point step by step gives the same result.
      const [x, y] = pointsOf(gdsOf({ a: [inner], b: [] }), "a").points[1];
      const turns = { mirrored, quarterTurns: angle / 90 };
      expect(pointsOf(gds, "top").points[2]).toEqual(pointAt([100, 200], turns, x, y));
    }
  }
});

test("repeats grids, and counts what it can't place", () => {
  const gds = gdsOf({
    top: [
      reference("a", 0, 0, { grid: [2, 2, 10, 100] }),
      reference("a", 0, 0, { angle: 45 }),
      reference("a", 0, 0, { scale: 2, grid: [3, 1, 10, 10] }),
      reference("missing", 0, 0),
    ],
    a: [],
  });
  const { points, skipped, missing } = pointsOf(gds, "top");
  expect(points.slice(1)).toEqual([
    [1, 2],
    [11, 2],
    [1, 102],
    [11, 102],
  ]);
  expect(skipped).toBe(4);
  expect(missing).toEqual(["missing"]);
  expect(topCells(gds)).toEqual(["top"]);
});

test("sorts cells that are in no other by what they draw", () => {
  const gds = gdsOf({
    small: [reference("a", 0, 0)],
    a: [],
    large: [reference("a", 0, 0, { grid: [3, 2, 10, 10] })],
    medium: [reference("a", 0, 0), reference("a", 9, 9)],
  });
  expect(topCells(gds)).toEqual(["large", "medium", "small"]);
});

test("turns points back", () => {
  for (const mirrored of [false, true]) {
    for (const quarterTurns of [0, 1, 2, 3]) {
      const orientation = { mirrored, quarterTurns };
      expect(turnBack(orientation, ...(turn(orientation, 3, 7) as [number, number]))).toEqual([
        3, 7,
      ]);
    }
  }
});

test("takes the places in a cell to all places of that cell", () => {
  const inner = [reference("a", 5, 7, { angle: 90 }), reference("a", 30, 0, { mirrored: true })];
  const outer = [
    reference("block", 100, 0, { grid: [3, 2, 50, 60] }),
    reference("block", -40, 9, { angle: 270, mirrored: true }),
  ];
  const gds = gdsOf({ a: [], block: inner, top: outer });
  const isBlock = (name: string) => name === "block";
  const placesOf = (cells: ReturnType<typeof placeInside>) =>
    cells
      .filter(({ name }) => name === "a")
      .flatMap(({ places, mirrored, quarterTurns }) =>
        placesIn([...places]).map((place) => [...place, mirrored, quarterTurns].join()),
      )
      .sort();
  const blocks = placeCells(gds, "top", isBlock).placed.filter(({ name }) => isBlock(name));
  const inBlock = placeCells(gds, "block").placed;
  const all = placesOf(placeCells(gds, "top").placed);
  expect(all).toHaveLength(14);
  expect(placesOf(placeInside(inBlock, blocks))).toEqual(all);
});
