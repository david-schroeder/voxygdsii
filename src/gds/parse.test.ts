import { expect, test } from "vitest";

import { parseGds } from "./parse";

const record = (type: number, ...data: number[]) => [
  0,
  4 + data.length,
  type >> 8,
  type & 0xff,
  ...data,
];
const HEADER = record(0x0002, 2, 88);
// 0.001 user units and 1e-9 m per grid unit, copied from a real file.
const UNITS = record(
  0x0305,
  ...[0x3e, 0x41, 0x89, 0x37, 0x4b, 0xc6, 0xa7, 0xf0],
  ...[0x39, 0x44, 0xb8, 0x2f, 0xa0, 0x9b, 0x5a, 0x54],
);
const CELL = record(0x0606, ...new TextEncoder().encode("INV\0"));
const END = record(0x0400);
const file = (...records: number[][]) => new Uint8Array(records.flat()).buffer;

test("reads units, cell names and polygons", () => {
  const points = [-1, 0, 5, 0, 5, 7, -1, 0].flatMap((n) => [n >> 24, n >> 16, n >> 8, n]);
  const { nmPerUnit, cells } = parseGds(
    file(
      HEADER,
      UNITS,
      CELL,
      record(0x0800),
      record(0x0d02, 0, 19),
      record(0x0e02, 0, 251),
      record(0x1003, ...points.map((byte) => byte & 0xff)),
      record(0x1100),
      END,
    ),
  );
  expect(nmPerUnit).toBeCloseTo(1, 9);
  expect(cells.get("INV")).toEqual([
    { layer: 19, datatype: 251, points: new Int32Array([-1, 0, 5, 0, 5, 7]) },
  ]);
});

test("refuses references instead of dropping them", () => {
  expect(() => parseGds(file(UNITS, CELL, record(0x0a00), END))).toThrow("Cell INV uses paths");
});

test("notices a file that is cut off", () => {
  expect(() => parseGds(file(UNITS, CELL))).toThrow("cut off");
  expect(() => parseGds(file(UNITS, [0, 40, 6, 6]))).toThrow("damaged");
});
