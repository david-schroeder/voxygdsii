import { describe, expect, test } from "vitest";

import { parseGds } from "@/gds/parse";
import { gdsFile, rect, reference } from "@/gds/test-file";
import { topCells } from "@/gds/walk";

import type { Box } from "./drawings";
import { TILE_SIZE } from "./loose-layers";
import {
  boxInCopy,
  boxInTile,
  boxOfCopy,
  chooseMacros,
  CopyMap,
  packOrientation,
  tilesAt,
  unpackOrientation,
} from "./macros";

const ORIENTATIONS = [0, 1, 2, 3, 4, 5, 6, 7];

describe("chooseMacros", () => {
  const bit = [rect(40, 0, 0, 100, 100)];
  /** A block of 100 x 100 bits. */
  const block = [reference("bit", 0, 0, { grid: [100, 100, 200, 200] })];
  const choose = (cells: Record<string, number[][]>, closed: string[] = [], layer = 40) => {
    const gds = parseGds(gdsFile({ bit, ...cells }));
    const keys = new Set([...gds.cells.values()].flatMap(({ shapes }) => [...shapes.keys()]));
    const [top] = topCells(gds);
    const isClosed = (name: string) => closed.includes(name);
    return chooseMacros(gds, top, isClosed, layer === 40 ? keys : new Set());
  };
  const copies = (name: string, count: number, y = 0) =>
    reference(name, 0, y, { grid: [count, 1, 90_000, 90_000] });

  test("chooses the level of the file that saves the most", () => {
    const strap = rect(50, 0, 0, 20_000, 100);
    // The outer cell has a strap more to save.
    const one = { block, sram: [reference("block", 0, 0), strap] };
    expect(choose({ ...one, top: [copies("sram", 12)] })).toEqual(["sram"]);
    // The block is in it twice, so there are more copies to save.
    const two = { block, sram: [reference("block", 0, 0), copies("block", 1, 30_000), strap] };
    expect(choose({ ...two, top: [copies("sram", 12)] })).toEqual(["block"]);
    // Copies inside a macro don't count, but others can be another macro.
    const plates = reference("bit", 0, 30_000, { grid: [200, 100, 200, 200] });
    const other = { ...one, big: [copies("sram", 1), plates] };
    const top = [copies("big", 12), copies("block", 12, 90_000)];
    expect(choose({ ...other, top })).toEqual(["block", "big"]);
  });

  test("drops a macro if those inside of it leave too little", () => {
    const plates = (rows: number) => reference("bit", 0, 30_000, { grid: [100, rows, 200, 200] });
    const chooseFrom = (rows: number) => {
      const outer = [reference("block", 0, 0), plates(rows)];
      return choose({ block, outer, top: [copies("outer", 12), copies("block", 10, 90_000)] });
    };
    // The outer cell saves the most at first, and then the block in it does as well.
    expect(chooseFrom(100)).toEqual(["block", "outer"]);
    expect(chooseFrom(95)).toEqual(["block"]);
  });

  test("leaves out what isn't worth it", () => {
    expect(choose({ block, top: [copies("block", 10)] })).toEqual([]);
    expect(choose({ block, top: [copies("block", 11)] })).toEqual(["block"]);
    expect(choose({ block, top: [copies("block", 11)] }, ["bit"])).toEqual([]);
    expect(choose({ block, top: [copies("block", 11)] }, [], 41)).toEqual([]);
    // Small cells, however many there are.
    expect(choose({ top: [copies("bit", 30_000)] })).toEqual([]);
    // Rows of vias are stored as runs.
    const row = [reference("bit", 0, 0, { grid: [10_000, 1, 200, 200] })];
    expect(choose({ row, top: [copies("row", 30)] })).toEqual([]);
  });
});

describe("copies", () => {
  const extent: Box = [10, 20, 1010, 520];
  const copies = Int32Array.from(ORIENTATIONS.flatMap((bits) => [bits * 5_000, -700, bits]));

  test("turn boxes in all orientations, and back", () => {
    for (const bits of ORIENTATIONS) {
      expect(packOrientation(unpackOrientation(bits))).toBe(bits);
      const box = boxOfCopy(extent, copies, bits * 3);
      expect(boxInCopy(box, copies, bits * 3)).toEqual(extent);
    }
    expect(boxOfCopy(extent, copies, 0)).toEqual([10, -680, 1010, -180]);
    // A quarter turn to the left, and before that, up and down switched.
    expect(boxOfCopy(extent, copies, 3)).toEqual([5000 - 520, -690, 5000 - 20, 310]);
    expect(boxOfCopy(extent, copies, 5 * 3)).toEqual([25_020, -690, 25_520, 310]);
  });

  test("are found by where they are", () => {
    const small = { extent: [0, 0, 50, 50] as Box, copies: Int32Array.of(100, -600, 0) };
    const map = new CopyMap([{ extent, copies }, small]);
    expect(map.count).toBe(9);
    const at = (box: Box) => {
      const found = new Set<number>();
      map.map.find(box, (index) => void found.add(index));
      return [...found].map((index) => [map.macroOf[index], map.placeOf[index]]);
    };
    expect(at([100, -600, 101, -599])).toEqual([
      [0, 0],
      [1, 0],
    ]);
    expect(at([15_000, -1500, 15_100, -700])).toEqual([[0, 9]]);
    expect(at([2_000, -600, 2_001, -599])).toEqual([]);
  });

  test("have tiles", () => {
    const area = { x: -1, y: 0, columns: 3, rows: 2 };
    const macro = { extent: [-10, 5, TILE_SIZE + 10, TILE_SIZE + 5] as Box };
    expect(tilesAt(macro.extent, area)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(boxInTile(macro, area, 0)).toEqual([-10, 5, 0, TILE_SIZE]);
    expect(boxInTile(macro, area, 5)).toEqual([
      ...[TILE_SIZE, TILE_SIZE],
      ...[TILE_SIZE + 10, TILE_SIZE + 5],
    ]);
    expect(tilesAt([0, 0, TILE_SIZE, TILE_SIZE], area)).toEqual([1]);
    expect(tilesAt([-9e6, -9e6, -8e6, 9e6], area)).toEqual([]);
  });
});
