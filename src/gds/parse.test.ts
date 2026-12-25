import { describe, expect, test } from "vitest";

import { GdsParser, joinParts, layerKey, parseGds, unpackReference, type GdsCell } from "./parse";
import type { RecordList } from "./record-list";
import { textAt } from "./text-table";
import {
  bytesOf,
  cellStart,
  END,
  END_OF_ELEMENT,
  gdsFile,
  HEADER,
  integers,
  label,
  named,
  nameOf,
  polygon,
  record,
  rect,
  reference,
  UNITS,
  xy,
} from "./test-file";

const CELL = cellStart("INV");
const file = (...records: number[][]) => bytesOf(HEADER, ...records);
const numbersIn = (list: RecordList) => [...list.chunks()].flatMap((chunk) => [...chunk]);
/** What a cell has, as plain numbers. */
const contentOf = ({ shapes, references, skippedPaths }: GdsCell) => ({
  shapes: Object.fromEntries(
    [...shapes].map(([key, { count, rects, outlines }]) => [
      key,
      { count, rects: numbersIn(rects), outlines: numbersIn(outlines) },
    ]),
  ),
  single: [...references.single].map(([bits, places]) => [bits, ...numbersIn(places)]),
  grids: numbersIn(references.grids),
  skippedPaths,
});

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
  expect(contentOf(cells.get("INV")!)).toEqual({
    shapes: { [layerKey(19, 251)]: { count: 1, rects: [], outlines: [6, -1, 0, 5, 0, 5, 7] } },
    ...{ single: [], grids: [], skippedPaths: 0 },
  });
});

test("keeps rectangles by their corners, wherever they start", () => {
  const corners = [
    [2, 1],
    [9, 1],
    [9, 5],
    [2, 5],
  ];
  const rects = [0, 1, 2, 3].flatMap((first) => {
    const points = [...corners.slice(first), ...corners.slice(0, first)];
    return [polygon(7, 0, points.flat()), polygon(7, 0, points.toReversed().flat())];
  });
  const cell = parseGds(gdsFile({ INV: rects })).cells.get("INV")!;
  const { count, rects: numbers } = contentOf(cell).shapes[layerKey(7, 0)];
  expect(count).toBe(8);
  expect(numbers).toEqual(Array.from({ length: 8 }, () => [2, 1, 9, 5]).flat());
});

test("reads references, with their orientation and grid", () => {
  const name = nameOf("VIA1");
  const mirrored = record(0x1a01, 0x80, 0);
  // 180 as a GDS floating point number: 0.703125 * 16^2.
  const halfTurn = record(0x1c05, 0x42, 0xb4, 0, 0, 0, 0, 0, 0);
  const single = [record(0x0a00), name, mirrored, halfTurn, xy(-7, 9), END_OF_ELEMENT];
  const size = record(0x1302, 0, 3, 0, 2);
  const grid = [record(0x0b00), name, size, xy(10, 20, 310, 20, 10, 60), END_OF_ELEMENT];
  const { cells, names } = parseGds(file(UNITS, CELL, ...single, ...grid, END));
  const {
    single: [placed],
    grids,
  } = contentOf(cells.get("INV")!);
  expect(placed.slice(1)).toEqual([-7, 9]);
  expect(unpackReference(placed[0])).toEqual({
    name: names.indexOf("VIA1"),
    orientation: { mirrored: true, quarterTurns: 2 },
  });
  expect(grids.slice(1)).toEqual([10, 20, 3, 2, 300, 0, 0, 40]);
  expect(unpackReference(grids[0]).orientation).toEqual({ mirrored: false, quarterTurns: 0 });
});

describe("paths", () => {
  const path = (type: number, points: number[], ...extensions: number[][]) => {
    const start = [record(0x0900), record(0x0d02, 0, 20), record(0x0e02, 0, 0)];
    const shape = [record(0x2102, 0, type), record(0x0f03, ...integers(8)), ...extensions];
    const elements = [...start, ...shape, xy(...points), END_OF_ELEMENT];
    const cell = parseGds(file(UNITS, CELL, ...elements, END)).cells.get("INV")!;
    const { shapes, skippedPaths } = contentOf(cell);
    const numbers = shapes[layerKey(20, 0)]?.rects ?? [];
    const rects = Array.from({ length: numbers.length / 4 }, (_, i) =>
      numbers.slice(i * 4, i * 4 + 4),
    );
    return { skippedPaths, rects };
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
  expect(() => parseGds(file(UNITS, [0, 40, 6, 6]))).toThrow("cut off");
  expect(() => parseGds(file(UNITS, [0, 2, 6, 6]))).toThrow("damaged");
});

test("recognizes other files", () => {
  const parse = (text: string) => () => parseGds(new TextEncoder().encode(text));
  expect(parse("Hello")).toThrow("not a GDSII file");
  expect(parse("")).toThrow("not a GDSII file");
  expect(parse("%SEMI-OASIS\r\n")).toThrow("OASIS files are not supported");
});

test("reads files in pieces of any size", () => {
  const outline = Array.from({ length: 40 }, (_, i) => [i, i % 2 ? 9 : i]).flat();
  const bytes = gdsFile({
    INV: [rect(7, 0, 0, 5, 5), polygon(8, 1, outline)],
    top: [reference("INV", 3, 4), reference("INV", 1, 2, { grid: [3, 300, 10, 20] })],
  });
  const whole = parseGds(bytes);
  for (const size of [1, 2, 3, 5, 7, 64, 1000]) {
    const parser = new GdsParser();
    for (let i = 0; i < bytes.length; i += size) {
      // The parser must not keep the piece.
      const piece = bytes.slice(i, i + size);
      parser.push(piece);
      piece.fill(0xff);
    }
    const { nmPerUnit, cells, names } = joinParts([parser.finish()]);
    expect({ nmPerUnit, names }).toEqual({ nmPerUnit: whole.nmPerUnit, names: whole.names });
    expect([...cells.keys()]).toEqual(["INV", "top"]);
    for (const [name, cell] of cells) {
      expect(contentOf(cell)).toEqual(contentOf(whole.cells.get(name)!));
    }
  }
});

test("joins outlines that are spread over several records", () => {
  const [first, second] = [xy(0, 0, 9, 0, 9, 9), xy(5, 9, 5, 5, 0, 5, 0, 0)];
  const elements = [record(0x0800), record(0x0d02, 0, 3), first, second, END_OF_ELEMENT];
  const cell = parseGds(file(UNITS, CELL, ...elements, END)).cells.get("INV")!;
  const [key] = Object.keys(contentOf(cell).shapes);
  expect(contentOf(cell).shapes[key].outlines).toEqual([
    ...[12, 0, 0, 9, 0, 9, 9],
    ...[5, 9, 5, 5, 0, 5],
  ]);
});

test("keeps the names that OpenROAD gives to nets and instances", () => {
  const path = [record(0x0900), record(0x0d02, 0, 30), record(0x0f03, ...integers(4))].flat();
  const segment = [...path, ...xy(-9, 5, 11, 5), ...END_OF_ELEMENT];
  const other = record(0x2b02, 0, 2);
  const gds = parseGds(
    gdsFile({
      top: [
        named("clk", segment),
        named("clk", rect(20, 0, 0, 10, 8)),
        rect(20, 50, 0, 60, 8),
        named("odd length", rect(20, -20, -30, -10, -22)),
        [
          ...rect(20, 1, 1, 2, 2).slice(0, -4),
          ...other,
          ...record(0x2c06, 65, 65),
          ...END_OF_ELEMENT,
        ],
        named("u_1", reference("INV", 7, -8, { mirrored: true, angle: 90 })),
        named("FILLER_0_1", reference("INV", 70, 0)),
        named("grid", reference("INV", 0, 0, { grid: [2, 3, 10, 10] })),
      ],
      other: [named("clk", rect(30, 0, 0, 2, 2))],
      none: [rect(20, 0, 0, 1, 1)],
    }),
  );
  const [{ layers, texts, placed }] = gds.parts;
  expect(layers).toEqual([layerKey(30, 0), layerKey(20, 0)]);
  const shapesIn = (cell: string) =>
    numbersIn(gds.cells.get(cell)!.names[0].shapes).map((v, i) =>
      i % 3 < 2 ? v : textAt(texts, v),
    );
  const [{ cells }] = gds.cells.get("top")!.names;
  expect(shapesIn("top")).toEqual([
    ...[1 << 4, 5 << 4, "clk"],
    ...[(5 << 4) | 1, 0, "clk"],
    ...[(-15 << 4) | 1, -30 << 4, "odd length"],
  ]);
  const [bits, x, y, name] = numbersIn(cells);
  expect(cells).toHaveLength(4);
  expect([x, y, textAt(texts, name)]).toEqual([7, -8, "u_1"]);
  expect(unpackReference(bits)).toEqual({
    ...{ name: placed.indexOf("INV"), orientation: { mirrored: true, quarterTurns: 1 } },
  });
  expect(shapesIn("other")).toEqual([1 << 4, 0, "clk"]);
  expect(gds.cells.get("none")!.names).toEqual([]);
});

test("keeps labels as the names of what is below them", () => {
  const cell = [rect(20, 0, 0, 10, 8), label(20, 251, -7, 4, "VDD"), label(8, 25, 3, 5, "bit<0>")];
  const gds = parseGds(gdsFile({ cell }));
  const [{ layers, texts }] = gds.parts;
  expect(layers).toEqual([layerKey(20, 251), layerKey(8, 25)]);
  const { shapes, names } = gds.cells.get("cell")!;
  expect(shapes.size).toBe(1);
  expect(names[0].cells).toHaveLength(0);
  const numbers = numbersIn(names[0].shapes);
  expect(numbers.map((v, i) => (i % 3 < 2 ? v : textAt(texts, v)))).toEqual([
    ...[-7 << 4, 4 << 4, "VDD"],
    ...[(3 << 4) | 1, 5 << 4, "bit<0>"],
  ]);
});
