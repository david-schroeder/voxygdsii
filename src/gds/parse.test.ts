import { describe, expect, test } from "vitest";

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
const integers = (...numbers: number[]) =>
  numbers.flatMap((n) => [n >> 24, n >> 16, n >> 8, n].map((byte) => byte & 0xff));
const xy = (...points: number[]) => record(0x1003, ...integers(...points));
const END_OF_ELEMENT = record(0x1100);
const file = (...records: number[][]) => new Uint8Array(records.flat()).buffer;

test("reads units, cell names and polygons", () => {
  const { nmPerUnit, cells } = parseGds(
    file(
      HEADER,
      UNITS,
      CELL,
      record(0x0800),
      record(0x0d02, 0, 19),
      record(0x0e02, 0, 251),
      xy(-1, 0, 5, 0, 5, 7, -1, 0),
      record(0x1100),
      END,
    ),
  );
  expect(nmPerUnit).toBeCloseTo(1, 9);
  expect(cells.get("INV")).toEqual({
    polygons: [{ layer: 19, datatype: 251, points: new Int32Array([-1, 0, 5, 0, 5, 7]) }],
    references: [],
    skippedPaths: 0,
  });
});

test("reads references, with their orientation and grid", () => {
  const name = record(0x1206, ...new TextEncoder().encode("VIA1"));
  const mirrored = record(0x1a01, 0x80, 0);
  // 180 as a GDS floating point number: 0.703125 * 16^2.
  const halfTurn = record(0x1c05, 0x42, 0xb4, 0, 0, 0, 0, 0, 0);
  const single = [record(0x0a00), name, mirrored, halfTurn, xy(-7, 9), END_OF_ELEMENT];
  const size = record(0x1302, 0, 3, 0, 2);
  const grid = [record(0x0b00), name, size, xy(10, 20, 310, 20, 10, 60), END_OF_ELEMENT];
  const { cells } = parseGds(file(UNITS, CELL, ...single, ...grid, END));
  const plain = { name: "VIA1", mirrored: false, angle: 0, scale: 1, columns: 1, rows: 1 };
  expect(cells.get("INV")!.references).toEqual([
    { ...plain, mirrored: true, angle: 180, x: -7, y: 9, columnStep: [0, 0], rowStep: [0, 0] },
    { ...plain, x: 10, y: 20, columns: 3, rows: 2, columnStep: [100, 0], rowStep: [0, 20] },
  ]);
});

describe("paths", () => {
  const path = (type: number, points: number[], ...extensions: number[][]) => {
    const start = [record(0x0900), record(0x0d02, 0, 20), record(0x0e02, 0, 0)];
    const shape = [record(0x2102, 0, type), record(0x0f03, ...integers(8)), ...extensions];
    const elements = [...start, ...shape, xy(...points), END_OF_ELEMENT];
    const { polygons, skippedPaths } = parseGds(file(UNITS, CELL, ...elements, END)).cells.get(
      "INV",
    )!;
    return { skippedPaths, rects: polygons.map(({ points: p }) => [p[0], p[1], p[4], p[5]]) };
  };

  test("end flat, half a width further out, or as given", () => {
    expect(path(0, [0, 0, 100, 0]).rects).toEqual([[0, -4, 100, 4]]);
    expect(path(2, [0, 100, 0, 0]).rects).toEqual([[-4, -4, 4, 104]]);
    const extensions = [record(0x3003, ...integers(1)), record(0x3103, ...integers(20))];
    expect(path(4, [0, 0, 100, 0], ...extensions).rects).toEqual([[-1, -4, 120, 4]]);
  });

  test("become one rectangle per segment that fill the corners", () => {
    expect(path(0, [0, 0, 100, 0, 100, 50]).rects).toEqual([
      [0, -4, 104, 4],
      [96, -4, 104, 50],
    ]);
  });

  test("are counted if they are diagonal or round", () => {
    expect(path(0, [0, 0, 100, 100])).toEqual({ rects: [], skippedPaths: 1 });
    expect(path(1, [0, 0, 100, 0])).toEqual({ rects: [], skippedPaths: 1 });
  });
});

test("notices a file that is cut off", () => {
  expect(() => parseGds(file(UNITS, CELL))).toThrow("cut off");
  expect(() => parseGds(file(UNITS, [0, 40, 6, 6]))).toThrow("damaged");
});
