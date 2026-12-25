import { expect, test } from "vitest";

import { BoxMap } from "./box-map";
import type { Box } from "./drawings";

/** Pseudo-random numbers from 0 to 1, the same in every run. */
function randomNumbers(seed: number) {
  return () => (seed = (seed * 48271) % 2147483647) / 2147483647;
}

test.each([
  [400, 100_000, 3_000],
  [30, 2_000_000, 900_000],
  [1, 50, 50],
])("finds %i boxes like looking at all of them", (count, space, size) => {
  const random = randomNumbers(count);
  const randomBox = (): Box => {
    const [x, y] = [random(), random()].map((v) => Math.floor((v - 0.5) * space));
    return [x, y, x + 1 + Math.floor(random() * size), y + 1 + Math.floor(random() * size)];
  };
  const boxes = Array.from({ length: count }, randomBox);
  const map = new BoxMap(Int32Array.from(boxes.flat()));
  let found = 0;
  for (let i = 0; i < 300; i++) {
    const [x0, y0, x1, y1] = randomBox();
    const expected = boxes.flatMap(([left, bottom, right, top], index) =>
      left < x1 && right > x0 && bottom < y1 && top > y0 ? [index] : [],
    );
    const visited = new Set<number>();
    map.find([x0, y0, x1, y1], (index) => void visited.add(index));
    expect([...visited].sort((a, b) => a - b)).toEqual(expected);
    expect(map.hasAny([x0, y0, x1, y1])).toBe(expected.length > 0);
    found += expected.length;
  }
  expect(found).toBeGreaterThan(0);
});

test("lists boxes in all squares that are closer than the margin", () => {
  const margin = 64;
  const map = new BoxMap(Int32Array.of(0, 0, 1000, 1000, 5000, 0, 6000, 1000), margin);
  const listsAt = (x: number, y: number) => {
    const at = ((y - map.y) >> map.bits) * map.columns + ((x - map.x) >> map.bits);
    return [...map.listed.subarray(map.starts[at], map.starts[at + 1])];
  };
  expect(listsAt(-margin, -margin)).toEqual([0]);
  expect(listsAt(1000 + margin, 500)).toEqual([0]);
  expect(listsAt(5000 - margin, 1000 + margin)).toEqual([1]);
  const empty = new BoxMap(new Int32Array());
  expect([empty.listed.length, empty.hasAny([-9, -9, 9, 9])]).toEqual([0, false]);
});
