import { expect, test } from "vitest";

import { rangeOf, rememberRange } from "./ranges";

test("finds the range of boxes and points", () => {
  expect(rangeOf(Int32Array.of(3, -4, 10, 2, -7, 0, 5, 1), 4)).toEqual([-7, -4, 10, 2]);
  expect(rangeOf(Int32Array.of(3, -4, 10, 2, -7, 0), 2)).toEqual([-7, -4, 10, 2]);
  expect(rangeOf(new Int32Array(), 4)).toEqual([Infinity, Infinity, -Infinity, -Infinity]);
});

test("uses ranges that another thread has found", () => {
  const list = Int32Array.of(1, 2, 3, 4);
  rememberRange(list, [0, 0, 9, 9]);
  expect(rangeOf(list, 4)).toEqual([0, 0, 9, 9]);
});
