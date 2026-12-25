import { expect, test } from "vitest";

import { NameJoiner } from "./join-names";
import {
  convertPart,
  GdsParser,
  joinParts,
  layerKey,
  packReference,
  parseGds,
  type GdsFile,
} from "./parse";
import { RecordList } from "./record-list";
import { FileSplitter } from "./split";
import { bytesOf, gdsFile, label, named, polygon, rect, reference } from "./test-file";
import { textAt } from "./text-table";

/** Reads a file in parts, like several workers do. The file comes in pieces of the given size. */
function readInParts(bytes: Uint8Array<ArrayBuffer>, partBytes: number, pieceBytes: number) {
  const splitter = new FileSplitter(partBytes);
  const parts = [];
  for (let i = 0; i < bytes.length; i += pieceBytes) {
    parts.push(...splitter.push(bytes.slice(i, i + pieceBytes)));
  }
  parts.push(splitter.finish());
  const read = parts.map((pieces, part) => {
    const parser = new GdsParser(part);
    for (const piece of pieces) parser.push(piece);
    const sent = convertPart(parser.finish(), (list) => list.trimmed());
    return convertPart(structuredClone(sent), RecordList.from);
  });
  return { gds: joinParts(read), sizes: parts.map(sizeOf) };
}

const sizeOf = (pieces: Uint8Array[]) => pieces.reduce((sum, { length }) => sum + length, 0);
const numbersIn = (list: RecordList) => [...list.chunks()].flatMap((chunk) => [...chunk]);

/** All that is in a file, however its lists are stored. */
function contentOf(gds: GdsFile) {
  const joiner = new NameJoiner(gds.parts, gds.names);
  const isListed = gds.names.map(() => true);
  const cells = [...gds.cells].map(([name, { shapes, references, skippedPaths, names }]) => {
    const [namedShapes, namedCells] = [joiner.shapesOf(names), joiner.cellsOf(names, isListed)];
    const textOf = (numbers: Int32Array, size: number) =>
      [...numbers].map((v, i) => (i % size === size - 1 ? textAt(joiner.texts, v) : v));
    return {
      ...{ name, skippedPaths },
      shapes: [...shapes].map(([key, { count, rects, outlines }]) => [
        ...[key, count],
        ...[numbersIn(rects), numbersIn(outlines)],
      ]),
      single: [...references.single].map(([bits, places]) => [bits, numbersIn(places)]),
      grids: numbersIn(references.grids),
      named: [textOf(namedShapes, 3), textOf(namedCells, 4)],
    };
  });
  return { cells, nmPerUnit: gds.nmPerUnit, names: gds.names, layers: joiner.layers };
}

const FILE = gdsFile({
  INV: [rect(7, 0, 0, 5, 5), polygon(8, 0, [0, 0, 9, 0, 9, 9, 5, 9, 5, 5, 0, 5])],
  VIA: [rect(9, 0, 0, 2, 2)],
  top: [
    ...Array.from({ length: 30 }, (_, i) => [
      named(`net${i % 4}`, rect(20 + (i % 3), i * 10, 0, i * 10 + 5, 5)),
      rect(7, i, 0, i + 1, 3),
      named(`u${i}`, reference(i % 5 ? "INV" : "BUF", i * 20, 7, { angle: 90 * (i % 4) })),
      reference("VIA", i, i, { grid: [3, 2, 40, 50] }),
      label(30 - (i % 2), 0, i, -i, "VDD"),
    ]).flat(),
  ],
  last: [reference("top", 1, 2), named("net1", rect(22, 0, 0, 4, 4))],
});

test("reads a file in parts of any size like in one go", () => {
  const expected = contentOf(parseGds(FILE));
  expect(expected.cells.map(({ name }) => name)).toEqual(["INV", "VIA", "top", "last"]);
  expect(expected.cells[2].single.length).toBeGreaterThan(4);
  for (const partBytes of [1, 60, 100, 333, 1000, 5000, 1e6]) {
    for (const pieceBytes of [1, 3, 64, 257, 4096, 1e6]) {
      const { gds, sizes } = readInParts(FILE, partBytes, pieceBytes);
      expect(contentOf(gds)).toEqual(expected);
      expect(sizes.reduce((sum, size) => sum + size, 0)).toBe(FILE.length);
      // Only the last part can be smaller.
      expect(Math.min(...sizes.slice(0, -1))).toBeGreaterThanOrEqual(partBytes);
      if (partBytes === 1) expect(sizes.length).toBeGreaterThan(150);
    }
  }
});

test("numbers cells and names of all parts in the same way", () => {
  const { gds } = readInParts(FILE, 100, 1e6);
  expect(gds.parts.length).toBeGreaterThan(20);
  expect(gds.names).toEqual(["BUF", "VIA", "INV", "top"]);
  const { single } = gds.cells.get("last")!.references;
  expect([...single.keys()]).toEqual([packReference(3, { mirrored: false, quarterTurns: 0 })]);
  const joiner = new NameJoiner(gds.parts, gds.names);
  const { names } = gds.cells.get("top")!;
  // Every other name is that of an instance of INV or BUF. Without those of BUF, 24 are left.
  const cells = joiner.cellsOf(names, [false, false, true, false]);
  expect(cells).toHaveLength(24 * 4);
  // The names of what is left out don't take any memory.
  expect(joiner.textCount).toBe(24);
  expect(joiner.shapesOf(names)).toHaveLength(60 * 3);
  expect(joiner.textCount).toBe(24 + 5);
  expect(joiner.layers.toSorted((a, b) => a - b)).toEqual(
    [20, 21, 22, 29, 30].map((layer) => layerKey(layer, 0)),
  );
});

test("ignores what comes after the end, and notices if there is none", () => {
  const padded = bytesOf([...FILE], Array<number>(4000).fill(0));
  const expected = contentOf(parseGds(FILE));
  for (const pieceBytes of [5, 1000, 1e6]) {
    expect(contentOf(readInParts(padded, 500, pieceBytes).gds)).toEqual(expected);
  }
  // Also if it is cut off right after an element, or in the first four bytes of a record.
  const { sizes } = readInParts(FILE, 500, 1e6);
  for (const length of [sizes[0], sizes[0] + 2, sizes[0] + 30, FILE.length - 4, FILE.length - 1]) {
    for (const pieceBytes of [7, 1e6]) {
      expect(() => readInParts(FILE.slice(0, length), 500, pieceBytes)).toThrow("cut off");
    }
  }
});

test("recognizes damaged files and other files", () => {
  const damaged = FILE.slice();
  const { sizes } = readInParts(FILE, 500, 1e6);
  damaged.set([0, 2], sizes[0]);
  expect(() => readInParts(damaged, 500, 1e6)).toThrow("damaged");
  const parse = (text: string) => () => readInParts(new TextEncoder().encode(text), 500, 1e6);
  expect(parse("Hello")).toThrow("not a GDSII file");
  expect(parse("")).toThrow("not a GDSII file");
  expect(parse("%SEMI-OASIS\r\n")).toThrow("OASIS files are not supported");
});
