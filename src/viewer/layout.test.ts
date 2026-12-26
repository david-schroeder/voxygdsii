import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { describe, expect, test } from "vitest";

import { parseGds } from "@/gds/parse";
import { PDKS } from "@/pdk";

import { packCells } from "./cell-library";
import { LayoutBuilder, randomRows, singleCell, unpackCell, type Layout } from "./layout";
import { splitByGrid } from "./rows";

const libraries = PDKS.map(({ cells, tech }) => {
  const file = gunzipSync(readFileSync(`public${cells}`));
  return packCells(parseGds(file), tech);
});
const [asap7] = libraries;
const INVERTER = "INVx1_ASAP7_75t_R";

/** The placed cells row by row. The GPU sorts them the same way. */
const rowsOf = ({ cells, rowCount }: Layout) => {
  // They are all in one group.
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

  /** Cells at some sites and rows, as they are in a file. */
  const placedAt = (sites: number[][], [left, bottom]: [number, number]) => {
    const { tech, nmPerUnit } = asap7;
    const [width, height] = [tech.site.width / nmPerUnit, tech.site.height / nmPerUnit];
    const [x, y] = cell.corner;
    const places = sites.map(([site, row]) =>
      Int32Array.of(site * width + left - x, row * height + bottom - y),
    );
    const orientation = { mirrored: false, quarterTurns: 0 };
    return { name: INVERTER, cell: null, count: sites.length, places, ...orientation };
  };

  test("adds many cells like single ones", () => {
    const sites = [
      [5, 1],
      [2, 3],
      [40, 0],
      [0, 2],
    ];
    const [one, many] = [new LayoutBuilder(asap7), new LayoutBuilder(asap7)];
    for (const [site, row] of sites) one.addCell(cell, row, site, false, false);
    const [grid] = splitByGrid([placedAt(sites, [7, -3])], asap7).grids;
    const [{ origin }] = many.addGrid(grid, { x: 7, y: -3 });
    expect(origin).toEqual({ x: 7, y: -3 });
    expect(many.finish()).toEqual(one.finish());
  });

  test("cuts long rows, and starts a new grid for cells that aren't in line", () => {
    const row = (count: number, first: number, y: number) =>
      Array.from({ length: count }, (_, i) => [first + i * 3, y]);
    const long = [...row(3, 0, 0), ...row(4, 2 ** 17 - 1, 1), ...row(2, 2 ** 18 + 5, 0)];
    const other = placedAt(row(1000, 0, 0), [100, 5000]);
    const few = placedAt(row(999, 0, 0), [200, 6000]);
    const { grids, others } = splitByGrid(
      [placedAt([...long, ...row(2000, 0, 7)], [0, 0]), other, few],
      asap7,
    );
    expect(others).toEqual([few]);
    expect(grids.map(({ cells }) => cells)).toEqual([[expect.any(Object)], [other]]);

    const builder = new LayoutBuilder(asap7);
    const added = grids.flatMap((grid) => builder.addGrid(grid, { x: 0, y: 0 }));
    const { groups, cellCount, rowCount, cells } = builder.finish();
    expect(groups.map((group) => group.cellCount)).toEqual([2004, 3, 2, 1000]);
    expect(groups.map(({ firstRow }) => firstRow)).toEqual([0, 8, 16, 24]);
    expect(groups.map(({ place }) => place)).toEqual([
      ...[0, 1, 2].map((i) => [i * 2 ** 17 * 216, 0, 0]),
      [100, 5000, 0],
    ]);
    expect([cellCount, rowCount]).toEqual([3009, 25]);
    expect(added.map((own) => own.cells.length)).toEqual([4008, 6, 4, 2000]);
    // The first cell of the second group is the second one that starts behind the cut.
    const at = 2004 * 2;
    expect([cells[at] >>> 14, cells[at + 1]]).toEqual([2, 1]);
    // It has room for the end of the last cell.
    expect(groups[1].extent[2]).toBeGreaterThan(groups[1].extent[0]);
  });

  test("takes rows that run upwards", () => {
    const upright = { ...placedAt([[0, 0]], [0, 0]), quarterTurns: 1 };
    const { width, height } = { width: 3 * 216, height: 1080 };
    // The lower end of each cell is at the right, because the rows are turned to the left.
    const places = [0, 1, 2].map((i) => Int32Array.of(5000, 300 + i * width));
    const { grids, others } = splitByGrid([{ ...upright, count: 3, places }], asap7);
    expect(others).toEqual([]);
    const builder = new LayoutBuilder(asap7);
    const [{ origin }] = builder.addGrid(grids[0], { x: 5000 - height, y: 300 });
    expect(origin).toBeNull();
    const { groups, min, max } = builder.finish();
    expect(groups).toMatchObject([{ place: [height, 0, 1], cellCount: 3, rowCount: 1, sites: 9 }]);
    expect(max[1] - min[1]).toBe(3 * 162);
    expect(max[0]).toBeGreaterThanOrEqual(height / 4);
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
