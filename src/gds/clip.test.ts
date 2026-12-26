import { describe, expect, test } from "vitest";

import { clipRects } from "./clip";
import { toRects } from "./rects";

const STRIP = 2 ** 14;

const listOf = (rects: number[][]) => new Int32Array(rects.flat());

function clip(shapes: number[][], keep?: number[][], cut?: number[][]) {
  const list = clipRects(listOf(shapes), keep ? listOf(keep) : null, cut ? listOf(cut) : null);
  const numbers = [...list.chunks()].flatMap((chunk) => [...chunk]);
  return Array.from({ length: numbers.length / 4 }, (_, i) => numbers.slice(i * 4, i * 4 + 4));
}

/** How often each square of a grid is covered. */
function paint(rects: number[][], x: number, size: number): number[] {
  const squares = Array<number>(size * size).fill(0);
  for (const [x0, y0, x1, y1] of rects) {
    for (let row = Math.max(y0, 0); row < Math.min(y1, size); row++) {
      for (let column = Math.max(x0 - x, 0); column < Math.min(x1 - x, size); column++) {
        squares[row * size + column]++;
      }
    }
  }
  return squares;
}

describe("clipRects", () => {
  test("keeps what is inside of one layer and outside of another", () => {
    // Two fins that cross an active area with a gate in the middle.
    const fins = [
      [0, 10, 100, 17],
      [0, 37, 100, 44],
    ];
    expect(clip(fins, [[20, 0, 80, 50]], [[45, 0, 55, 40]])).toEqual([
      [20, 10, 45, 17],
      [55, 10, 80, 17],
      [20, 37, 80, 44].with(2, 45).with(3, 40),
      [55, 37, 80, 40],
      [20, 40, 80, 44],
    ]);
    expect(clip(fins, [])).toEqual([]);
    expect(clip([], fins)).toEqual([]);
  });

  test("doesn't cut long straps, whichever way they run", () => {
    const end = 1000 * STRIP;
    const straps = Array.from({ length: 50 }, (_, i) => [0, i * 1000, end, i * 1000 + 400]);
    // One goes up between two of them and one through the others.
    const across = [
      [500, 200, 700, 1100],
      [end / 2, 5100, end / 2 + 300, 60_000],
    ];
    const flip = (rects: number[][]) => rects.map(([x0, y0, x1, y1]) => [y0, x0, y1, x1]);
    const lying = clip([...straps, ...across], undefined, [[900, 0, 950, 300]]);
    const upright = clip(flip([...straps, ...across]), undefined, [[0, 900, 300, 950]]);
    const sort = (rects: number[][]) => rects.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    expect(sort(flip(lying))).toEqual(sort(upright));
    expect(lying.length).toBeLessThan(200);
    const area = (rects: number[][]) =>
      rects.reduce((sum, [x0, y0, x1, y1]) => sum + (x1 - x0) * (y1 - y0), 0);
    const gaps = 44 * 600 + 10_600;
    expect(area(lying)).toBe(50 * 400 * end + 200 * 600 + 300 * gaps - 50 * 300);
  });

  test("merges what overlaps or touches", () => {
    const halves = [
      [0, 0, 6, 100],
      [5, 0, 10, 100],
      [0, 100, 10, 200],
      [0, 50, 10, 120],
    ];
    expect(clip(halves)).toEqual([[0, 0, 10, 200]]);
  });

  test("joins long shapes that reach through several strips", () => {
    const [left, right] = [-50, 3 * STRIP + 7];
    expect(clip([[left, 0, right, 9]])).toEqual([[left, 0, right, 9]]);
    // The part in the second strip is taller, so it stays apart.
    const uneven = clip([
      [0, 0, 2 * STRIP, 9],
      [STRIP + 5, 0, STRIP + 8, 20],
    ]);
    const area = uneven.reduce((sum, [x0, y0, x1, y1]) => sum + (x1 - x0) * (y1 - y0), 0);
    expect(area).toBe(2 * STRIP * 9 + 3 * 11);
  });

  test("gets the same as the version for few shapes", () => {
    let seed = 7;
    const random = (limit: number) => (seed = (seed * 48271) % 0x7fffffff) % limit;
    for (let round = 0; round < 200; round++) {
      // Around the edge between two strips.
      const x = STRIP - 20;
      const some = (count: number) =>
        Array.from({ length: count }, () => {
          const [x0, y0] = [x + random(36), random(36)];
          return [x0, y0, x0 + 1 + random(12), y0 + 1 + random(12)];
        });
      const shapes = some(1 + random(14));
      const [keep, cut] = [some(random(10)), some(random(10))];
      const outlines = (rects: number[][]) =>
        rects.map(([x0, y0, x1, y1]) => [x0, y0, x1, y0, x1, y1, x0, y1]);
      const expected = toRects({
        ...{ shapes: outlines(shapes), keep: outlines(keep), cut: outlines(cut) },
      }).map(({ x0, y0, x1, y1 }) => [x0, y0, x1, y1]);
      expect(paint(clip(shapes, keep, cut), x, 50)).toEqual(paint(expected, x, 50));
    }
  });
});
