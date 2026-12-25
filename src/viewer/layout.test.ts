import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { describe, expect, test } from "vitest";

import { parseGds } from "@/gds/parse";
import { PDKS } from "@/pdk";

import { packCells } from "./cell-library";
import { LayoutBuilder, randomRows, singleCell, unpackCell, type Layout } from "./layout";

const libraries = PDKS.map(({ cells, tech }) => {
  const file = gunzipSync(readFileSync(`public${cells}`));
  return packCells(parseGds(file), tech);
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

  test("packs cells so that sorting puts them in order", () => {
    const builder = new LayoutBuilder(asap7);
    builder.addCell(cell, 2, 200_000, false, true);
    builder.addCell(cell, 0, 7, true, false);
    builder.addCell(cell, 0, 0, false, false);
    const layout = builder.finish();
    expect(layout.cellCount).toBe(3);
    const at = (site: number, flipX: boolean, flipY: boolean) => ({
      ...{ site, index: cell.index, flipX, flipY },
    });
    expect(rowsOf(layout).map((row) => row.map(unpackCell))).toEqual([
      [at(0, false, false), at(7, true, false)],
      [],
      [at(200_000, false, true)],
    ]);
  });

  test("adds many cells like single ones, and skips those that aren't in line", () => {
    const { tech, nmPerUnit } = asap7;
    const [width, height] = [tech.site.width / nmPerUnit, tech.site.height / nmPerUnit];
    const sites = [
      [5, 1],
      [2, 3],
      [40, 0],
    ];
    const [one, many] = [new LayoutBuilder(asap7), new LayoutBuilder(asap7)];
    for (const [site, row] of sites) one.addCell(cell, row, site, true, false);
    const places = sites.map(([site, row]) => Int32Array.of(site * width - 7, row * height + 3));
    const outside = [Int32Array.of(-7 + width / 2, 3), Int32Array.of(-7 - width, 3)];
    many.reserve(5);
    many.addCells(cell, [...places, ...outside], [7, -3], true, false);
    expect(many.skipped.cells).toBe(2);
    expect({ ...many.finish(), skipped: null }).toEqual({ ...one.finish(), skipped: null });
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
