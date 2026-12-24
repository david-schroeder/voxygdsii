import { existsSync, readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { describe, expect, test } from "vitest";

import { parseGds, type GdsFile, type GdsReference } from "@/gds/parse";
import { PDKS } from "@/pdk";

import { readDesign } from "./design";
import { unpackShape, type WireLayer } from "./layout";

const [{ tech, cells, designs }] = PDKS;
const load = (url: string) =>
  parseGds(new Uint8Array(gunzipSync(readFileSync(`public${url}`))).buffer);

/** Counts the wires after merging, and the tracks that have any. The GPU does the same. */
function merge({ shapes, lengthBits, startBits }: WireLayer) {
  const sorted = Array.from({ length: shapes.length / 2 }, (_, i) =>
    unpackShape(shapes[i * 2], shapes[i * 2 + 1], lengthBits, startBits),
  ).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let wires = 0;
  let [lastTrack, reach] = [-1, 0];
  const tracks = new Set<number>();
  for (const [track, start, length] of sorted) {
    if (track !== lastTrack || start > reach) {
      wires++;
      reach = 0;
    }
    lastTrack = track;
    reach = Math.max(reach, start + length);
    tracks.add(track);
  }
  return [shapes.length / 2, wires, tracks.size];
}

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
      const [bits, row] = cells.subarray(i * 2, i * 2 + 2);
      expect((bits >>> 2) & 0xfff).toBe(index);
      return { row, site: bits >>> 14, flipX: bits & 1, flipY: (bits >>> 1) & 1 };
    });
    expect(rowCount).toBe(1);
    expect(placed).toEqual([
      { row: 0, site: 0, flipX: 0, flipY: 0 },
      { row: 0, site: 3, flipX: 0, flipY: 1 },
      { row: 0, site: 6, flipX: 1, flipY: 0 },
      { row: 0, site: 9, flipX: 1, flipY: 1 },
    ]);
  });

  test("takes wires and vias on tracks, and counts everything else by layer", () => {
    const via = { name: "VIA", x: nm(30), y: nm(81) };
    const { wires, skipped } = readDesign(
      design(
        [cell(0, 0), cell(0, 0, via), cell(0, 0, { ...via, y: nm(80) })],
        [
          // M2 runs horizontally, 18 nm wide, with tracks at 45 and 81 nm.
          ...[rect(20, 0, 36, 90, 54), rect(20, 80, 36, 200, 54), rect(20, 0, 72, 90, 90)],
          // Between tracks, too wide, sideways, and a layer that isn't part of the chip.
          ...[rect(20, 0, 40, 90, 58), rect(20, 0, 30, 90, 60), rect(20, 0, 0, 18, 90)],
          rect(99, 0, 0, 10, 10),
        ],
      ),
      tech,
    );
    const names = wires.map((layer) => [tech.layers[layer.layer].name, merge(layer)]);
    expect(names).toEqual([
      ["V1", [1, 1, 1]],
      ["M2", [3, 2, 2]],
    ]);
    const counts = [...skipped.shapes].map(([layer, count]) => [tech.layers[layer].name, count]);
    expect(Object.fromEntries(counts)).toEqual({ M2: 3, V1: 1 });
  });

  test("skips cells that are turned or off the rows", () => {
    const { cellCount, skipped } = readDesign(
      design([cell(0, 0), cell(162, 0), cell(900, 0, { angle: 90 }), cell(541, 0)]),
      tech,
    );
    expect({ cellCount, cells: skipped.cells }).toEqual({ cellCount: 2, cells: 2 });
    expect(() => readDesign({ ...design([]), cells: new Map() }, tech)).toThrow("no placed cells");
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
      for (let site = 0; site < sites[(cell >>> 2) & 0xfff]; site++) {
        const place = `${row}/${(cell >>> 14) + site}`;
        expect(taken.has(place)).toBe(false);
        taken.add(place);
      }
    }
    // Fillers close every gap.
    expect(taken.size).toBe(gcd.rowCount * gcd.sites);
  });

  test("has its wires on tracks, and the rest is counted", () => {
    const byName = Object.fromEntries(
      gcd.wires.map((layer) => [tech.layers[layer.layer].name, merge(layer)]),
    );
    // Shapes, merged wires and tracks in use. KLayout finds the same numbers for M2, and as many
    // V1. The other layers also have shapes that are off the tracks.
    expect(byName).toMatchInlineSnapshot(`
    {
      "M1": [
        997,
        997,
        331,
      ],
      "M2": [
        4548,
        1376,
        307,
      ],
      "M3": [
        2696,
        776,
        322,
      ],
      "M4": [
        326,
        116,
        72,
      ],
      "M5": [
        65,
        29,
        25,
      ],
      "V1": [
        21882,
        21882,
        305,
      ],
      "V2": [
        1585,
        1585,
        322,
      ],
      "V3": [
        173,
        173,
        71,
      ],
      "V4": [
        35,
        35,
        25,
      ],
    }
  `);
    const skipped = [...gcd.skipped.shapes].map(([layer, count]) => [
      tech.layers[layer].name,
      count,
    ]);
    expect(Object.fromEntries(skipped)).toMatchInlineSnapshot(`
    {
      "M1": 321,
      "M3": 477,
      "M4": 282,
      "M5": 183,
      "M6": 24,
      "V2": 477,
      "V3": 282,
      "V4": 318,
      "V5": 36,
    }
  `);
  });
});
