import { describe, expect, test } from "vitest";

import { toRects, type Rect } from "./rects";

const box = (x0: number, y0: number, x1: number, y1: number) => [x0, y0, x1, y0, x1, y1, x0, y1];
const area = (rects: Rect[]) =>
  rects.reduce((sum, { x0, y0, x1, y1 }) => sum + (x1 - x0) * (y1 - y0), 0);

describe("toRects", () => {
  test("keeps a rectangle as it is", () => {
    expect(toRects({ shapes: [box(1, 2, 5, 9)] })).toEqual([{ x0: 1, y0: 2, x1: 5, y1: 9 }]);
  });

  test("splits an L shape into two", () => {
    const rects = toRects({ shapes: [[0, 0, 10, 0, 10, 2, 2, 2, 2, 8, 0, 8]] });
    expect(rects).toHaveLength(2);
    expect(area(rects)).toBe(32);
  });

  test("merges overlapping and touching shapes", () => {
    const rects = toRects({ shapes: [box(0, 0, 6, 4), box(4, 0, 9, 4), box(9, 0, 12, 4)] });
    expect(rects).toEqual([{ x0: 0, y0: 0, x1: 12, y1: 4 }]);
  });

  test("does not split tall shapes at the edges of their neighbors", () => {
    expect(toRects({ shapes: [box(0, 0, 2, 100), box(5, 30, 7, 60)] })).toHaveLength(2);
  });

  test("rejects slanted edges", () => {
    expect(() => toRects({ shapes: [[0, 0, 4, 0, 4, 4]] })).toThrow("Slanted");
  });

  test("matches a brute-force grid for random shapes", () => {
    let seed = 1;
    const random = (limit: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % limit;
    };
    const randomBoxes = (count: number) =>
      Array.from({ length: count }, () => {
        const [x, y] = [random(20), random(20)];
        return box(x, y, x + 1 + random(12), y + 1 + random(12));
      });
    const covers = (outlines: number[][], x: number, y: number) =>
      outlines.some((o) => x >= o[0] && x < o[2] && y >= o[1] && y < o[5]);

    for (let round = 0; round < 300; round++) {
      const shapes = randomBoxes(1 + random(6));
      const keep = random(2) ? randomBoxes(1 + random(3)) : undefined;
      const cut = random(2) ? randomBoxes(1 + random(3)) : undefined;
      const rects = toRects({ shapes, keep, cut });
      for (let x = 0; x < 34; x++) {
        for (let y = 0; y < 34; y++) {
          const expected =
            covers(shapes, x, y) && (!keep || covers(keep, x, y)) && !(cut && covers(cut, x, y));
          const hits = rects.filter((r) => x >= r.x0 && x < r.x1 && y >= r.y0 && y < r.y1);
          // Exactly one: the rectangles must not overlap.
          expect(hits.length, `round ${round} at ${x}, ${y}`).toBe(expected ? 1 : 0);
        }
      }
    }
  });
});
