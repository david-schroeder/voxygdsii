import { describe, expect, test } from "vitest";

import { parseGds } from "./parse";
import {
  bytesOf,
  cellStart,
  END,
  END_OF_ELEMENT,
  HEADER,
  integers,
  nameOf,
  record,
  UNITS,
  xy,
} from "./test-file";

const CELL = cellStart("INV");
const file = (...records: number[][]) => bytesOf(HEADER, ...records).buffer;

test("reads units, cell names and polygons", () => {
  const { nmPerUnit, cells } = parseGds(
    file(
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
  const name = nameOf("VIA1");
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

test("recognizes other files", () => {
  const parse = (text: string) => () => parseGds(new TextEncoder().encode(text).buffer);
  expect(parse("Hello")).toThrow("not a GDSII file");
  expect(parse("")).toThrow("not a GDSII file");
  expect(parse("%SEMI-OASIS\r\n")).toThrow("OASIS files are not supported");
});
