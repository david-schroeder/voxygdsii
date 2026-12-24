import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { describe, expect, test } from "vitest";

import { parseGds } from "@/gds/parse";
import { PDKS } from "@/pdk";

import type { Tracks } from "@/pdk/tech";

import { packCells } from "./cell-library";
import { LayoutBuilder, randomRows, singleCell, unpackShape, type Layout } from "./layout";

const libraries = PDKS.map(({ cells, tech }) => {
  const file = gunzipSync(readFileSync(`public${cells}`));
  return packCells(parseGds(new Uint8Array(file).buffer), tech);
});
const [asap7] = libraries;
const INVERTER = "INVx1_ASAP7_75t_R";

/** The placed cells row by row. The GPU sorts them the same way. */
const rowsOf = ({ cells, rowCount }: Layout) => {
  const rows = Array.from({ length: rowCount }, () => [] as number[]);
  for (let i = 0; i < cells.length; i += 2) rows[cells[i + 1]].push(cells[i]);
  return rows.map((row) => row.sort((a, b) => a - b));
};

describe("LayoutBuilder", () => {
  const cell = asap7.cells.get(INVERTER)!;
  const tracks: Tracks = { direction: "vertical", width: 4, period: 20, offsets: [2, 13] };

  test("packs cells so that sorting puts them in order", () => {
    const builder = new LayoutBuilder(asap7);
    builder.addCell(cell, 2, 200_000, false, true);
    builder.addCell(cell, 0, 7, true, false);
    builder.addCell(cell, 0, 0, false, false);
    const layout = builder.finish();
    expect(layout.cellCount).toBe(3);
    // The shader takes them apart like this.
    const unpack = (v: number) => [v >>> 14, (v >>> 2) & 0xfff, v & 2, v & 1];
    expect(rowsOf(layout).map((row) => row.map(unpack))).toEqual([
      [
        [0, cell.index, 0, 0],
        [7, cell.index, 0, 1],
      ],
      [],
      [[200_000, cell.index, 2, 0]],
    ]);
  });

  test("reports the extent, including the rails that reach out of the rows", () => {
    const builder = new LayoutBuilder(asap7);
    builder.addCell(cell, 0, 2, false, false);
    builder.addCell(cell, 1, 2, false, true);
    const { min, max } = builder.finish();
    expect(min).toEqual([108, -9, -40]);
    expect(max).toEqual([270, 549, 179.6]);
    expect(singleCell(asap7, INVERTER).max).toEqual([162, 279, 179.6]);
    expect(() => singleCell(asap7, "NOPE")).toThrow("no cell called NOPE");
  });

  test("packs wires relative to the first period and the first site", () => {
    const builder = new LayoutBuilder(asap7);
    builder.addCell(cell, 0, 0, false, false);
    const layer = asap7.tech.layers.findIndex(({ name }) => name === "M3");
    builder.addWire(layer, tracks, 5, -30, 70);
    builder.addWire(layer, tracks, 8, 100, 101);
    const { wires, max } = builder.finish({ x: 15, y: -5 });
    expect(wires).toHaveLength(1);
    const [{ origin, trackCount, length, shapes, lengthBits, startBits }] = wires;
    // Track 5 is the second one of the period that starts at 40.
    expect({ origin, trackCount, length }).toEqual({
      ...{ origin: { across: 40 - 15, along: -30 + 5 } },
      ...{ trackCount: 5, length: 131 },
    });
    expect(unpackShape(shapes[0], shapes[1], lengthBits, startBits)).toEqual([1, 0, 100]);
    expect(unpackShape(shapes[2], shapes[3], lengthBits, startBits)).toEqual([4, 130, 1]);
    expect(max[1]).toBeCloseTo(279, 6);
    const { bottom, thickness } = asap7.tech.layers[layer];
    expect(max[2]).toBe(bottom + thickness);
  });

  test("splits wires that are too long to pack", () => {
    const builder = new LayoutBuilder(asap7);
    builder.addCell(cell, 0, 0, false, false);
    // These need 31 bits for the start and 21 for the track, which leaves 12.
    builder.addWire(20, tracks, 2 ** 21 - 1, 2 ** 30, 2 ** 30 + 10_000);
    builder.addWire(20, tracks, 0, 0, 1);
    const [{ shapes, lengthBits, startBits }] = builder.finish().wires;
    expect(lengthBits).toBe(12);
    const pieces = Array.from({ length: shapes.length / 2 }, (_, i) =>
      unpackShape(shapes[i * 2], shapes[i * 2 + 1], lengthBits, startBits),
    );
    expect(pieces).toEqual([
      [2 ** 21 - 1, 2 ** 30, 4095],
      [2 ** 21 - 1, 2 ** 30 + 4095, 4095],
      [2 ** 21 - 1, 2 ** 30 + 8190, 1810],
      [0, 0, 1],
    ]);
  });
});

test.each(libraries.map((library) => [library.tech.name, library] as const))(
  "random %s rows are full, valid and always the same",
  (_, library) => {
    const layout = randomRows(library, 20, 30);
    expect(layout.cells).toEqual(randomRows(library, 20, 30).cells);
    expect(layout.rowCount).toBe(20);
    expect(layout.cellCount / 20).toBeGreaterThan(25);
    expect(layout.cellCount / 20).toBeLessThan(35);

    const sites = [...library.cells.values()].map((cell) => cell.sites);
    const ends = new Set<number>();
    const names = new Set<number>();
    for (const [row, placed] of rowsOf(layout).entries()) {
      let end = 0;
      for (const cell of placed) {
        expect(cell >>> 14).toBe(end);
        expect((cell & 2) !== 0).toBe(row % 2 === 1);
        names.add((cell >>> 2) & 0xfff);
        end += sites[(cell >>> 2) & 0xfff];
      }
      ends.add(end);
    }
    // All rows end at the same place, and no cell type is favored.
    expect(ends.size).toBe(1);
    expect(names.size).toBeGreaterThan(library.cells.size * 0.8);
  },
);
