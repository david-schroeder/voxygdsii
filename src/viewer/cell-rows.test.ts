import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { describe, expect, test } from "vitest";

import { parseGds } from "@/gds/parse";
import { PDKS } from "@/pdk";

import { packCells } from "./cell-library";
import { packRows, randomRows } from "./cell-rows";

const libraries = PDKS.map(({ cells, tech }) => {
  const file = gunzipSync(readFileSync(`public${cells}`));
  return packCells(parseGds(new Uint8Array(file).buffer), tech);
});
const [asap7] = libraries;
const INVERTER = "INVx1_ASAP7_75t_R";

describe("packRows", () => {
  test("sorts the cells of each row and allows empty rows", () => {
    const { rowData, placedData, cellCount } = packRows(asap7, [
      [
        { name: INVERTER, site: 7, flipX: true },
        { name: INVERTER, site: 0 },
      ],
      [],
      [{ name: INVERTER, site: 200_000, flipY: true }],
    ]);
    const { index } = asap7.cells.get(INVERTER)!;
    expect(cellCount).toBe(3);
    expect([...rowData]).toEqual([0, 2, 2, 3]);
    // The shader takes them apart like this.
    const unpacked = [...placedData].map((v) => [v >>> 14, (v >>> 2) & 0xfff, v & 2, v & 1]);
    expect(unpacked).toEqual([
      [0, index, 0, 0],
      [7, index, 0, 1],
      [200_000, index, 2, 0],
    ]);
  });

  test("reports the extent, including the rails that reach out of the rows", () => {
    const row = (flipY: boolean) => [{ name: INVERTER, site: 2, flipY }];
    const { min, max } = packRows(asap7, [row(false), row(true)]);
    expect(min).toEqual([108, -9, -40]);
    expect(max).toEqual([270, 549, 179.6]);
  });

  test("rejects cells that overlap or do not exist", () => {
    const overlapping = [0, 2].map((site) => ({ name: INVERTER, site }));
    expect(() => packRows(asap7, [overlapping])).toThrow("overlap");
    expect(() => packRows(asap7, [[{ name: "NOPE", site: 0 }]])).toThrow("no cell called NOPE");
  });
});

test.each(libraries.map((library) => [library.tech.name, library] as const))(
  "random %s rows are full, valid and always the same",
  (_, library) => {
    const rows = randomRows(library, 20, 30);
    expect(rows.placedData).toEqual(randomRows(library, 20, 30).placedData);
    expect(rows.rowData).toHaveLength(21);
    expect(rows.cellCount / 20).toBeGreaterThan(25);
    expect(rows.cellCount / 20).toBeLessThan(35);

    const sites = [...library.cells.values()].map((cell) => cell.sites);
    const ends = new Set<number>();
    const names = new Set<number>();
    for (let row = 0; row < 20; row++) {
      let end = 0;
      for (const cell of rows.placedData.subarray(rows.rowData[row], rows.rowData[row + 1])) {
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
