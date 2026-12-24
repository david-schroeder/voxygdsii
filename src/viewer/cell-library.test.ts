import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { describe, expect, test } from "vitest";

import { parseGds } from "@/gds/parse";
import { PDKS } from "@/pdk";

import { CELL_BYTES, columnsOf, GROUP_SIZE, packCells, type CellLibrary } from "./cell-library";

const [asap7, sg13g2] = PDKS.map(({ cells, tech }) => {
  const file = gunzipSync(readFileSync(`public${cells}`));
  return packCells(parseGds(new Uint8Array(file).buffer), tech);
});

/** Reads a cell back the way the shader does. Lengths are in nm. */
function unpackCell(library: CellLibrary, name: string) {
  const { tech, nmPerUnit, cells, cellData, runData, rectData } = library;
  const info = cells.get(name)!;
  const runs = new Uint32Array(cellData, info.index * CELL_BYTES, CELL_BYTES / 4)[8];
  const shapes: Record<string, number[][]> = {};
  for (let run = runs & 0xffffff; run < (runs & 0xffffff) + (runs >>> 24); run++) {
    const layer = runData[run * 2] & 0xff;
    const count = runData[run * 2] >>> 8;
    const groups = count > GROUP_SIZE ? Math.ceil(count / GROUP_SIZE) : 0;
    const read = (index: number) => {
      const [low, high] = rectData.subarray(index * 2, index * 2 + 2);
      return [low & 0xffff, low >>> 16, high & 0xffff, high >>> 16].map((v) => v * nmPerUnit);
    };
    const first = runData[run * 2 + 1];
    const rects = Array.from({ length: count }, (_, i) => read(first + groups + i));
    rects.forEach(([x0, y0, x1, y1], i) => {
      if (!groups) return;
      const [left, low, right, high] = read(first + Math.floor(i / GROUP_SIZE));
      expect(x0 >= left && y0 >= low && x1 <= right && y1 <= high).toBe(true);
    });
    shapes[tech.layers[layer].name] = rects.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  }
  return shapes;
}

describe("the ASAP7 inverter", () => {
  const shapes = unpackCell(asap7, "INVx1_ASAP7_75t_R");
  // The rails stick out 9 nm below the cell's own origin, so y is shifted by 9.

  test("has three gate lines, with the outer two cut in the middle", () => {
    expect(shapes.Gate).toEqual([
      [17, 31, 37, 122],
      [17, 166, 37, 257],
      [71, 31, 91, 257],
      [125, 31, 145, 122],
      [125, 166, 145, 257],
    ]);
  });

  test("has three fins per transistor, ending under the outer gates", () => {
    expect(shapes.Fin).toHaveLength(6);
    for (const [x0, y0, x1, y1] of shapes.Fin) expect([x0, x1, y1 - y0]).toEqual([27, 135, 7]);
  });

  test("has a source and a drain between the gate spacers", () => {
    for (const type of ["NMOS", "PMOS"]) {
      expect(shapes[`S/D epi (${type})`].map(([x0, , x1]) => [x0, x1])).toEqual([
        [46, 62],
        [100, 116],
      ]);
    }
    const [nmos, pmos] = [shapes["S/D epi (NMOS)"], shapes["S/D epi (PMOS)"]];
    expect(nmos[0][3]).toBeLessThan(pmos[0][1]);
  });

  test("reports its extent", () => {
    const { min, max, sites } = asap7.cells.get("INVx1_ASAP7_75t_R")!;
    expect(min).toEqual([0, -9, -40]);
    expect(max).toEqual([162, 279, 179.6]);
    expect(sites).toBe(3);
  });
});

test("no two ASAP7 layers overlap with a visible face in the same plane", () => {
  // Which layer shows there would be arbitrary, and could flicker.
  const conflicts = new Set<string>();
  for (const name of asap7.cells.keys()) {
    const boxes = Object.entries(unpackCell(asap7, name)).flatMap(([layerName, rects]) => {
      const { bottom, thickness } = asap7.tech.layers.find((layer) => layer.name === layerName)!;
      return rects.map(([x0, y0, x1, y1]) => ({
        layerName,
        low: [x0, y0, bottom],
        high: [x1, y1, bottom + thickness],
      }));
    });
    boxes.forEach((a, index) => {
      for (const b of boxes.slice(index + 1)) {
        if (a.layerName === b.layerName) continue;
        const overlap = [0, 1, 2].every((i) => a.low[i] < b.high[i] && b.low[i] < a.high[i]);
        if (!overlap) continue;
        // Faces at height 0 lie on the STI, where nothing can see them.
        const shared = [0, 1, 2].some(
          (i) => a.high[i] === b.high[i] || (a.low[i] === b.low[i] && a.low[i] !== 0),
        );
        if (shared) conflicts.add(`${a.layerName} and ${b.layerName}`);
      }
    });
  }
  expect([...conflicts]).toEqual([]);
});

test.each([
  ["ASAP7", asap7, 277],
  ["SG13G2", sg13g2, 84],
])("%s is complete and compact", (_, library, cellCount) => {
  expect(library.cells.size).toBe(cellCount);
  for (const name of library.cells.keys()) unpackCell(library, name);
  // 8 bytes per box, plus groups, runs and cells.
  const { cellData, runData, rectData, boxCount } = library;
  const bytes = cellData.byteLength + runData.byteLength + rectData.byteLength;
  expect(bytes / boxCount).toBeLessThan(11);
});

test("columns get twice as wide in each version, down to one per row height", () => {
  // As wide as high: 8 x 8, 4 x 4, 2 x 2 and 1 x 1.
  expect(columnsOf(8)).toBe(64 + 16 + 4 + 1);
  // Very narrow cells still have one column across.
  expect(columnsOf(1)).toBe(8 + 4 + 2 + 1);
});

test.each([
  ["ASAP7", asap7],
  ["SG13G2", sg13g2],
])("the columns of all %s cells follow each other", (_, { cells, cellData, columnCount }) => {
  let next = 0;
  for (const { index } of cells.values()) {
    const words = new Uint32Array(cellData, index * CELL_BYTES, CELL_BYTES / 4);
    expect(words[9]).toBe(next);
    next += columnsOf(words[10]);
  }
  expect(columnCount).toBe(next);
});
