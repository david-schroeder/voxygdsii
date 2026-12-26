import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { describe, expect, test } from "vitest";

import { parseGds } from "@/gds/parse";
import { PDKS } from "@/pdk";

import { CellCover } from "./cell-cover";
import { packCells, rectsOn } from "./cell-library";
import { SITE_SHIFT, unpackCell } from "./layout";

const [{ tech, cells }] = PDKS;
const library = packCells(parseGds(gunzipSync(readFileSync(`public${cells}`))), tech);
const M1 = tech.layers.findIndex(({ name }) => name === "M1");
const [SITE, ROW] = [tech.site.width, tech.site.height].map((nm) => nm / library.nmPerUnit);
const INVERTER = library.cells.get("INVx1_ASAP7_75t_R")!;
const SITES = INVERTER.space[0] / SITE;
const LEAST = 1024;
const origin = { x: 50, y: -70 };

/** Inverters, given by their row and by how many of them are to the left. Those in odd rows are upside down. */
function coverOf(placed: [row: number, column: number][]) {
  const list = placed.flatMap(([row, column]) => {
    const bits = (INVERTER.index << 2) | (row % 2 === 1 ? 2 : 0);
    return [((column * SITES) << SITE_SHIFT) | bits, row];
  });
  const rows = { origin, cells: Int32Array.from(list) };
  return { cover: new CellCover(library, rows, M1), list };
}

const WIDTH = SITES * SITE;
/** The rail below a row, from one column to another. It is 18 nm wide, like that of the cells. */
const railAt = (row: number, first: number, last: number) => {
  const [y, half] = [origin.y + row * ROW, 9 / library.nmPerUnit];
  return [origin.x + first * WIDTH, y - half, origin.x + last * WIDTH, y + half] as const;
};
const columnsOf = (parts: [number, number][]) =>
  parts.map((part) => part.map((x) => (x - origin.x) / WIDTH));

const row = (y: number, first: number, last: number) =>
  Array.from({ length: last - first }, (_, i): [number, number] => [y, first + i]);

describe("visible parts of a rail", () => {
  test("are where no cells are", () => {
    const { cover } = coverOf([...row(0, 0, 20), ...row(0, 25, 40)]);
    const visible = (first: number, last: number) =>
      columnsOf(cover.visibleIn([...railAt(0, first, last)], LEAST));
    expect(visible(0, 20)).toEqual([]);
    expect(visible(0, 40)).toEqual([[20, 25]]);
    expect(visible(-3, 45)).toEqual([
      [-3, 0],
      [20, 25],
      [40, 45],
    ]);
    expect(visible(21, 24)).toEqual([[21, 24]]);
  });

  test("don't get shorter where only a few cells hide them", () => {
    // One inverter is narrower than a bin.
    expect(WIDTH).toBeLessThan(LEAST);
    const { cover } = coverOf([[0, 5], ...row(0, 10, 20)]);
    expect(columnsOf(cover.visibleIn([...railAt(0, 0, 25)], LEAST))).toEqual([
      [0, 10],
      [20, 25],
    ]);
  });

  test("keep rows connected that only touch at a corner", () => {
    const along = [...railAt(1, 0, 30)] as [number, number, number, number];
    // The rows above and below the rail overlap, so their cells are connected.
    const overlapping = coverOf([...row(0, 0, 16), ...row(1, 15, 30)]);
    expect(overlapping.cover.visibleIn(along, LEAST)).toEqual([]);
    const { cover } = coverOf([...row(0, 0, 15), ...row(1, 15, 30)]);
    expect(columnsOf(cover.visibleIn(along, LEAST))).toEqual([[15, 16]]);
  });

  test("are all that cells don't hide, for random boxes", () => {
    let seed = 7;
    const random = (count: number) => (seed = (seed * 48271) % 2147483647) % count;
    const placed = [0, 1, 2].flatMap((y) => row(y, 0, 60).filter(() => random(12) > 0));
    const { cover, list } = coverOf(placed);
    const rects = rectsOn(library, INVERTER, M1);
    /** Whether a cell of a row has metal in all of a box that is 1 wide. */
    const isHidden = (ownRow: number, x: number, y0: number, y1: number) => {
      for (let i = 0; i < list.length; i += 2) {
        const { site, flipY } = unpackCell(list[i]);
        const [left, bottom] = [origin.x + site * SITE, origin.y + ownRow * ROW];
        if (list[i + 1] !== ownRow || x < left || x >= left + WIDTH) continue;
        const [low, high] = [y0 - bottom, y1 - bottom];
        const [a, b] = flipY ? [INVERTER.space[1] - high, INVERTER.space[1] - low] : [low, high];
        const at = x - left;
        return rects.some((r) => r.x0 <= at && r.x1 > at && r.y0 <= a && r.y1 >= b);
      }
      return false;
    };
    let hiddenCount = 0;
    for (let i = 0; i < 300; i++) {
      const half = 9 / library.nmPerUnit;
      const y = origin.y + random(4) * ROW;
      const [y0, y1] = i % 5 ? [y - half, y + half] : [y - random(200), y + 1 + random(200)];
      const x0 = origin.x + random(50 * WIDTH) - WIDTH;
      const x1 = x0 + 1 + random(40 * WIDTH);
      const visible = cover.visibleIn([x0, y0, x1, y1], LEAST);
      const edges = [x0, ...visible.flat(), x1];
      expect(edges).toEqual([...edges].sort((a, b) => a - b));
      // Cells hide everything between the parts.
      for (let k = 0; k < edges.length; k += 2) {
        const [start, end] = [edges[k], edges[k + 1]];
        if (start === end) continue;
        hiddenCount++;
        for (let x = start; x < end; x += 9) {
          expect([0, 1, 2].some((ownRow) => isHidden(ownRow, x, y0, y1))).toBe(true);
        }
      }
      if (cover.hides(x0, y0, x1, y1) && x1 - x0 > LEAST) expect(visible).toEqual([]);
    }
    expect(hiddenCount).toBeGreaterThan(200);
  });
});
