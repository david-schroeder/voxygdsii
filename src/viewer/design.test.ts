import { existsSync, readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { describe, expect, test } from "vitest";

import { parseGds, type GdsFile, type GdsReference } from "@/gds/parse";
import { PDKS } from "@/pdk";

import { readDesign, techOf } from "./design";
import { unpackCell, type Layout } from "./layout";
import { unpackWire, type PackedWires } from "./loose-layers";

const [{ tech, cells, designs }] = PDKS;
const load = (url: string) =>
  parseGds(new Uint8Array(gunzipSync(readFileSync(`public${url}`))).buffer);

const unpackAll = ({ shapes, lengthBits, startBits }: PackedWires) =>
  Array.from({ length: shapes.length / 2 }, (_, i) =>
    unpackWire(shapes[i * 2], shapes[i * 2 + 1], lengthBits, startBits),
  );
/** Per layer: wires, runs and pieces of boxes, before the GPU merges them. */
function countsOf({ loose, library }: Layout) {
  return Object.fromEntries(
    loose.map(({ layer, wires, boxes }) => {
      const runs = wires ? unpackAll(wires).filter(({ isRun }) => isRun).length : 0;
      const counts = {
        wires: wires ? wires.shapes.length / 2 - runs : 0,
        runs,
        pieces: boxes ? boxes.pieces.length / 2 : 0,
      };
      return [
        library.tech.layers[layer].name,
        Object.fromEntries(Object.entries(counts).filter(([, count]) => count > 0)),
      ];
    }),
  );
}
const skippedIn = ({ skipped, library }: Layout) =>
  Object.fromEntries(
    [...skipped.shapes].map(([layer, count]) => [library.tech.layers[layer].name, count]),
  );

describe("readDesign", () => {
  const INVERTER = "INVx1_ASAP7_75t_R";
  const library = load(cells);
  // The library's grid is 0.25 nm. The inverter is 3 sites of 54 nm wide.
  const nm = (value: number) => value / library.nmPerUnit;
  const cell = (x: number, y: number, change: Partial<GdsReference> = {}): GdsReference => ({
    ...{ name: INVERTER, mirrored: false, angle: 0, scale: 1, x: nm(x), y: nm(y) },
    ...{ columns: 1, rows: 1, columnStep: [0, 0], rowStep: [0, 0] },
    ...change,
  });
  const rect = (layer: number, x0: number, y0: number, x1: number, y1: number) => ({
    ...{ layer, datatype: 0 },
    points: Int32Array.from([x0, y0, x1, y0, x1, y1, x0, y1], nm),
  });
  const design = (references: GdsReference[], polygons = [rect(20, 0, 36, 90, 54)]): GdsFile => ({
    nmPerUnit: library.nmPerUnit,
    cells: new Map([
      [INVERTER, library.cells.get(INVERTER)!],
      ["VIA", { polygons: [rect(21, -9, -9, 9, 9)], references: [], skippedPaths: 0 }],
      ["top", { polygons, references, skippedPaths: 0 }],
    ]),
  });

  test("finds the row, site and flips of cells in all orientations", () => {
    const { cells, rowCount, library } = readDesign(
      design([
        cell(540, 270),
        cell(702, 540, { mirrored: true }),
        cell(1026, 270, { angle: 180, mirrored: true }),
        cell(1188, 540, { angle: 180 }),
      ]),
      tech,
    );
    const { index } = library.cells.get(INVERTER)!;
    const placed = Array.from({ length: cells.length / 2 }, (_, i) => {
      return { row: cells[i * 2 + 1], ...unpackCell(cells[i * 2]) };
    });
    expect(rowCount).toBe(1);
    expect(placed).toEqual([
      { row: 0, site: 0, index, flipX: false, flipY: false },
      { row: 0, site: 3, index, flipX: false, flipY: true },
      { row: 0, site: 6, index, flipX: true, flipY: false },
      { row: 0, site: 9, index, flipX: true, flipY: true },
    ]);
  });

  test("takes shapes on tracks as wires, and others as boxes", () => {
    const via = { name: "VIA", x: nm(30), y: nm(81) };
    const slanted = { layer: 20, datatype: 0, points: Int32Array.from([0, 0, 100, 0, 100, 100]) };
    const corner = Int32Array.from([0, 100, 60, 100, 60, 118, 18, 118, 18, 200, 0, 200], nm);
    const layout = readDesign(
      design(
        [cell(0, 0), cell(0, 0, via), cell(0, 0, { ...via, y: nm(80) })],
        [
          // M2 runs horizontally, 18 nm wide, with tracks at 45 and 81 nm.
          ...[rect(20, 0, 36, 90, 54), rect(20, 80, 36, 200, 54), rect(20, 0, 72, 90, 90)],
          // Between tracks, too wide and sideways.
          ...[rect(20, 0, 40, 90, 58), rect(20, 0, 30, 90, 60), rect(20, 0, 0, 18, 90)],
          // A corner, which takes two boxes, and something that isn't part of the chip.
          ...[{ layer: 20, datatype: 0, points: corner }, slanted, rect(99, 0, 0, 10, 10)],
          // Gates are cut by another layer.
          rect(7, 0, 0, 20, 270),
        ],
      ),
      tech,
    );
    expect(countsOf(layout)).toEqual({
      V1: { wires: 1, pieces: 1 },
      M2: { wires: 3, pieces: 3 + 2 },
    });
    expect(layout.looseCount).toBe(2 + 3 + 5);
    expect(skippedIn(layout)).toEqual({ M2: 1, Gate: 1 });
  });

  test("keeps rows of vias together in any orientation", () => {
    const vias = Array.from({ length: 10 }, (_, i) => rect(21, i * 36, 0, i * 36 + 18, 18));
    const gds = design([
      cell(0, 0),
      cell(0, 0, { name: "ROW", y: nm(72) }),
      cell(0, 0, { name: "ROW", x: nm(500), y: nm(90), angle: 180 }),
      // Sideways, they don't follow the tracks.
      cell(0, 0, { name: "ROW", x: nm(300), angle: 90 }),
    ]);
    gds.cells.set("ROW", { polygons: vias, references: [], skippedPaths: 0 });
    const { loose, looseCount } = readDesign(gds, tech);
    const { wires } = loose.find(({ layer }) => tech.layers[layer].name === "V1")!;
    expect(wires!.repeat).toEqual({ length: nm(18), step: nm(36) });
    const rows = unpackAll(wires!).filter(({ length }) => length === nm(342));
    expect(rows).toHaveLength(2);
    // The one that is turned around ends where the cell is placed.
    expect(rows[1].start - rows[0].start).toBe(nm(500 - 342));
    expect(looseCount).toBe(30 + 1);
  });

  test("drops shapes that the cells hide", () => {
    // The inverter's M1 has power rails at y = 0 and 270, which are 18 nm wide.
    const row = [cell(0, 0), cell(324, 0, { angle: 180, mirrored: true }), cell(324, 0)];
    const rails = [
      ...[rect(19, 0, -9, 324, 9), rect(19, 40, 261, 300, 279), rect(19, 330, -9, 486, 9)],
      // Past the end, and a little wider than the rails.
      ...[rect(19, 400, -9, 700, 9), rect(19, 0, -9, 486, 10), rect(19, 0, -10, 20, 9)],
    ];
    const full = readDesign(design(row, rails), tech);
    expect([full.hiddenCount, full.looseCount]).toEqual([3, 3]);
    // Without the cell in the middle, only the last rail is hidden.
    const gap = readDesign(design([row[0], row[2]], rails), tech);
    expect([gap.hiddenCount, gap.looseCount]).toEqual([1, 5]);
  });

  test("skips cells that are turned or off the rows", () => {
    const { cellCount, skipped } = readDesign(
      design([cell(0, 0), cell(162, 0), cell(900, 0, { angle: 90 }), cell(541, 0)]),
      tech,
    );
    expect({ cellCount, cells: skipped.cells }).toEqual({ cellCount: 2, cells: 2 });
    expect(() => readDesign({ ...design([]), cells: new Map() }, tech)).toThrow("no cells");
  });

  test("reads files without standard cells, or with nothing else", () => {
    const { cells } = design([], [rect(20, 0, 36, 90, 54), rect(20, 0, 72, 90, 90)]);
    const only = (...names: string[]) => ({
      ...design([]),
      cells: new Map(names.map((name) => [name, cells.get(name)!])),
    });
    const block = readDesign(only("top", "VIA"), tech);
    expect(block).toMatchObject({ cellCount: 0, rowCount: 0, looseCount: 2 });
    expect(block.skipped.tops).toBe(1);
    // M2 at its published height.
    expect([block.min[0], block.min[2]]).toEqual([0, 219.2]);
    expect(block.max[0]).toBe(90);
    expect(block.max[1]).toBe(90);
    expect(block.cellHeights).toEqual([0, 0]);

    const single = readDesign(only(INVERTER), tech);
    expect(single).toMatchObject({ cellCount: 1, rowCount: 1, looseCount: 0 });
  });

  test("looks into cells that fit the rows but can't be packed", () => {
    const { boundary } = tech;
    const outline = { ...rect(boundary[0], 0, 0, 54, 270), datatype: boundary[1] };
    const slanted = { ...rect(19, 0, 0, 0, 0), points: Int32Array.from([0, 0, 18, 0, 18, 18], nm) };
    const gds = design([cell(540, 270), cell(540, 0, { name: "odd" })]);
    gds.cells.set("odd", {
      ...{ polygons: [outline, slanted, rect(20, 0, 36, 54, 54)] },
      ...{ references: [], skippedPaths: 0 },
    });
    const layout = readDesign(gds, tech);
    expect(layout.cellCount).toBe(1);
    // The silicon of ASAP7 is drawn from the outlines.
    expect(countsOf(layout)).toEqual({ STI: { pieces: 1 }, M2: { wires: 2 } });
    expect(skippedIn(layout)).toEqual({ M1: 1 });
  });

  test("finds out which PDK a file is made with", () => {
    const techs = PDKS.map(({ tech }) => tech);
    const drawing = (...layers: number[]) =>
      design(
        [],
        layers.map((layer) => rect(layer, 0, 0, 9, 9)),
      );
    // Both PDKs use layer 30, but only SG13G2 uses 8 and 10.
    const [asap7, sg13g2] = techs;
    const alone = (gds: GdsFile) => ({ ...gds, cells: new Map([["top", gds.cells.get("top")!]]) });
    expect(techOf(alone(drawing(30, 8, 10)), techs)).toBe(sg13g2);
    expect(techOf(alone(drawing(30)), techs)).toBe(asap7);
    expect(techOf(alone(drawing(30)), techs.toReversed())).toBe(sg13g2);
    expect(techOf(alone(drawing(999)), techs)).toBeNull();
  });
});

// Runs only where the file is present. See the README for how to get it.
describe.skipIf(!existsSync(`public${designs[0].url}`))("gcd", () => {
  const gcd = existsSync(`public${designs[0].url}`)
    ? readDesign(load(designs[0].url), tech)
    : (null as never);

  test("has all its cells in rows", () => {
    expect(gcd.cellCount).toBe(1432);
    expect(gcd.skipped).toMatchObject({ cells: 0, other: 0 });
    expect(gcd.library.cells.size).toBe(44);
    // No two cells may overlap.
    const sites = [...gcd.library.cells.values()].map((cell) => cell.sites);
    const taken = new Set<string>();
    for (let i = 0; i < gcd.cells.length; i += 2) {
      const [cell, row] = [gcd.cells[i], gcd.cells[i + 1]];
      for (let site = 0; site < sites[unpackCell(cell).index]; site++) {
        const place = `${row}/${unpackCell(cell).site + site}`;
        expect(taken.has(place)).toBe(false);
        taken.add(place);
      }
    }
    // Fillers close every gap.
    expect(taken.size).toBe(gcd.rowCount * gcd.sites);
  });

  test("shows all of its shapes, except for those that cells hide", () => {
    expect(gcd.skipped.shapes.size).toBe(0);
    // KLayout finds as many of both. Of the hidden ones, 830 are on M1 and 16 on M2.
    expect(gcd.hiddenCount).toBe(846);
    expect(gcd.looseCount + gcd.hiddenCount).toBe(34_707);
    expect(countsOf(gcd)).toMatchInlineSnapshot(`
      {
        "M1": {
          "pieces": 8,
          "wires": 480,
        },
        "M2": {
          "wires": 4532,
        },
        "M3": {
          "pieces": 711,
          "wires": 2696,
        },
        "M4": {
          "pieces": 402,
          "wires": 326,
        },
        "M5": {
          "pieces": 431,
          "wires": 65,
        },
        "M6": {
          "pieces": 289,
        },
        "V1": {
          "runs": 1265,
        },
        "V2": {
          "pieces": 547,
          "wires": 1585,
        },
        "V3": {
          "pieces": 294,
          "wires": 173,
        },
        "V4": {
          "pieces": 330,
          "wires": 35,
        },
        "V5": {
          "pieces": 54,
        },
      }
    `);
  });
});
