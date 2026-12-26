import { existsSync, readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { describe, expect, test } from "vitest";

import { parseGds, type GdsFile } from "@/gds/parse";
import { gdsFile, polygon, rect as drawRect, reference } from "@/gds/test-file";
import { PDKS } from "@/pdk";

import { clipJob } from "./clip-layer";
import { readDesign, sortDesign, techOf } from "./design";
import { unpackCell, type Layout } from "./layout";
import { unpackWire, type PackedBatch } from "./loose-layers";
import { COPY_NUMBERS } from "./macros";
import type { LayerJob } from "./pack-layer";
import { PlacedShapes } from "./placed-shapes";
import { copyCell, storeForTest } from "./store-for-test";

const [{ tech, cells, designs }] = PDKS;
const load = (url: string) => parseGds(gunzipSync(readFileSync(`public${url}`)));

type Design = ReturnType<typeof readDesign>;

const unpackAll = (batches: PackedBatch[]) =>
  batches.flatMap(({ batch: { wires } }) =>
    Array.from({ length: (wires?.length ?? 0) / 2 }, (_, i) =>
      unpackWire(wires![i * 2], wires![i * 2 + 1]),
    ),
  );
/** Per layer: wires, runs and pieces of boxes, before the GPU merges them. */
function countsOf({ layout: { loose, library }, batches }: Design) {
  return Object.fromEntries(
    loose.map(({ layer }) => {
      const own = batches.get(layer)!;
      const wires = unpackAll(own);
      const runs = wires.filter(({ isRun }) => isRun).length;
      const pieces = own.reduce((sum, { batch }) => sum + (batch.boxes?.pieces.length ?? 0) / 2, 0);
      const counts = { wires: wires.length - runs, runs, pieces };
      return [
        library.tech.layers[layer].name,
        Object.fromEntries(Object.entries(counts).filter(([, count]) => count > 0)),
      ];
    }),
  );
}
/** The lowest and highest coordinates in the file. */
function extentIn({ min, max, origin, library: { nmPerUnit } }: Layout) {
  const inFile = (v: number, axis: number) => v + (origin[axis] ?? 0) * nmPerUnit;
  return { min: min.map(inFile), max: max.map(inFile) };
}

/** All cells in rows, by what they are, where they are in the file and how they are turned. */
function cellsIn(design: Design): string[] {
  // Sorting everything else takes much longer.
  const macros = design.layout.macros.map((macro) => ({ ...macro, layers: [] }));
  const layout = { ...design.layout, loose: [], macros };
  const shapes = new PlacedShapes(storeForTest({ ...design, layout }));
  const { origin } = layout;
  const found: string[] = [];
  shapes.findCells([-1e9, -1e9, 1e9, 1e9], (index, row) => {
    const place = shapes.spaceOf(index, row).map((v, i) => v + origin[i % 2]);
    const { mirrored, quarterTurns } = shapes.orientationOf(index);
    found.push([shapes.kindOf(index), ...place, mirrored, quarterTurns].join());
  });
  expect(found).toHaveLength(design.layout.cellCount);
  return found.sort();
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
  const cell = (x: number, y: number, options?: Parameters<typeof reference>[3], name = INVERTER) =>
    reference(name, nm(x), nm(y), options);
  const rect = (layer: number, x0: number, y0: number, x1: number, y1: number) =>
    drawRect(layer, nm(x0), nm(y0), nm(x1), nm(y1));
  /** A file with a top cell and an inverter. */
  const design = (
    references: number[][],
    shapes = [rect(20, 0, 36, 90, 54)],
    others: Record<string, number[][]> = { VIA: [rect(21, -9, -9, 9, 9)] },
  ): GdsFile => {
    const cells = { ...others, top: [...shapes, ...references] };
    const gds = parseGds(gdsFile(cells, library.nmPerUnit));
    copyCell(library, INVERTER, gds);
    return gds;
  };

  test("finds the row, site and flips of cells in all orientations", () => {
    const { layout } = readDesign(
      design([
        cell(540, 270),
        cell(702, 540, { mirrored: true }),
        cell(1026, 270, { angle: 180, mirrored: true }),
        cell(1188, 540, { angle: 180 }),
      ]),
      tech,
    );
    const { cells, rowCount, library } = layout;
    const { index } = library.cells.get(INVERTER)!;
    const placed = Array.from({ length: cells.length / 2 }, (_, i) => {
      return { row: cells[i * 2 + 1], ...unpackCell(cells[i * 2]) };
    }).sort((a, b) => a.site - b.site);
    expect(rowCount).toBe(1);
    expect(placed).toEqual([
      { row: 0, site: 0, index, flipX: false, flipY: false },
      { row: 0, site: 3, index, flipX: false, flipY: true },
      { row: 0, site: 6, index, flipX: true, flipY: false },
      { row: 0, site: 9, index, flipX: true, flipY: true },
    ]);
  });

  test("takes shapes on tracks as wires, and others as boxes", () => {
    const slanted = polygon(20, 0, [0, 0, 100, 0, 100, 100]);
    const corner = [0, 100, 60, 100, 60, 118, 18, 118, 18, 200, 0, 200].map(nm);
    const read = readDesign(
      design(
        [cell(0, 0), cell(30, 81, {}, "VIA"), cell(30, 80, {}, "VIA")],
        [
          // M2 runs horizontally, 18 nm wide, with tracks at 45 and 81 nm.
          ...[rect(20, 0, 36, 90, 54), rect(20, 80, 36, 200, 54), rect(20, 0, 72, 90, 90)],
          // Between tracks, too wide and sideways.
          ...[rect(20, 0, 40, 90, 58), rect(20, 0, 30, 90, 60), rect(20, 0, 0, 18, 90)],
          // A corner, which takes two boxes, and something that isn't part of the chip.
          ...[polygon(20, 0, corner), slanted, rect(99, 0, 0, 10, 10)],
        ],
      ),
      tech,
    );
    expect(countsOf(read)).toEqual({
      V1: { wires: 1, pieces: 1 },
      M2: { wires: 3, pieces: 3 + 2 },
    });
    expect(read.layout.looseCount).toBe(2 + 3 + 5);
    expect(skippedIn(read.layout)).toEqual({ M2: 1 });
  });

  test("cuts layers with those of all cells, and of standard cells next to them", () => {
    const { jobs } = sortDesign(
      design(
        // The second inverter is too far away to matter.
        [cell(0, 0), cell(108_000, 0), cell(200, 0, {}, "ACTIVE"), cell(240, 0, {}, "GATE")],
        [
          // Fins only exist in active areas and up to 19 nm next to them.
          rect(2, -300, 37, 400, 44),
          // The left half of the active area is NMOS, and the right half is PMOS.
          ...[rect(12, 150, 0, 250, 100), rect(13, 250, 0, 350, 100)],
          ...[rect(10, 230, 20, 270, 40), rect(17, 190, 0, 310, 18), rect(16, 210, -5, 230, 30)],
        ],
        { ACTIVE: [rect(11, 0, 0, 100, 100)], GATE: [rect(7, 0, 0, 20, 60)] },
      ),
      tech,
    );
    const names = jobs.map(({ layer }) => tech.layers[layer].name);
    const rects = jobs.map((job) => {
      const list = clipJob(job).job.drawings.flatMap(({ rects }) => [...rects[0]]);
      const sizes = list.map((value) => value * library.nmPerUnit);
      return Array.from({ length: list.length / 4 }, (_, i) => sizes.slice(i * 4, i * 4 + 4));
    });
    const inNm = Object.fromEntries(names.map((name, i) => [name, rects[i]]));
    expect(inNm).toMatchObject({
      Fin: [
        // The active area of the inverter.
        [46 - 19, 37, 116 + 19, 44],
        [200 - 19, 37, 300 + 19, 44],
      ],
      Gate: [
        [240, 0, 260, 20],
        [240, 40, 260, 60],
      ],
      // Spacers keep 9 nm next to the gate free.
      "S/D epi (NMOS)": [
        [200, 0, 231, 60],
        [200, 60, 250, 100],
      ],
      "S/D epi (PMOS)": [
        [269, 0, 300, 60],
        [250, 60, 300, 100],
      ],
      LISD: [
        [190, 0, 210, 18],
        [230, 0, 310, 18],
      ],
    });
    const { keepInside } = jobs[names.indexOf("Fin")];
    const places = keepInside!.drawings.map((drawing) => drawing.places.flatMap((p) => [...p]));
    expect(places).toEqual([[200, 0].map(nm), [0, 0]]);
  });

  test("keeps rows of vias together in any orientation", () => {
    const vias = Array.from({ length: 10 }, (_, i) => rect(21, i * 36, 0, i * 36 + 18, 18));
    const placed = [
      cell(0, 0),
      cell(0, 72, {}, "ROW"),
      cell(500, 90, { angle: 180 }, "ROW"),
      // Sideways, they don't follow the tracks.
      cell(300, 0, { angle: 90 }, "ROW"),
    ];
    const gds = design(placed, undefined, { ROW: vias });
    const { layout, batches } = readDesign(gds, tech);
    const { loose, looseCount } = layout;
    const { layer, tracks } = loose.find(({ layer }) => tech.layers[layer].name === "V1")!;
    expect(tracks!.repeat).toEqual({ length: nm(18), step: nm(36) });
    const rows = unpackAll(batches.get(layer)!).filter(({ length }) => length === nm(342));
    expect(rows).toHaveLength(2);
    // The one that is turned around ends where the cell is placed.
    expect(rows[1].start - rows[0].start).toBe(nm(500 - 342));
    expect(looseCount).toBe(30 + 1);
  });

  describe("large cells that repeat", () => {
    /** Fins with a gate, active areas and a via, 100 x 30 times, next to some inverters. */
    const part = [
      ...[rect(2, 0, 0, 108, 7), rect(2, 0, 27, 108, 34), rect(11, 10, -5, 90, 45)],
      ...[rect(7, 44, -10, 64, 80), rect(12, 0, -20, 108, 100), rect(16, 20, 0, 38, 60)],
      ...[rect(21, 0, 0, 18, 18), rect(20, 0, 0, 90, 18)],
    ];
    const pitch = [108, 108].map(nm);
    const block = [
      reference("part", 0, 0, { grid: [100, 30, pitch[0], pitch[1]] }),
      ...[cell(0, -540), cell(162, -540), rect(19, 0, -549, 100, -531), rect(10, 540, 0, 580, 900)],
    ];
    const orientations = [{}, { mirrored: true }, { angle: 180 }, { angle: 180, mirrored: true }];
    const places = Array.from({ length: 8 }, (_, i) => {
      return [(i % 3) * 27_000, Math.floor(i / 3) * 10_800, orientations[i % 4]] as const;
    });
    /** Places blocks, either all of the same cell, or each with a cell of its own. */
    const designOf = (isRepeated: boolean, others: number[][] = [], at = places) => {
      const nameOf = (i: number) => (isRepeated ? "block" : `block${i}`);
      const blocks = Object.fromEntries(at.map((_, i) => [nameOf(i), block]));
      const placed = at.map(([x, y, options], i) => cell(x, y, options, nameOf(i)));
      return design([...placed, cell(0, 80_190)], others, { part, ...blocks });
    };
    /** Which area each layer covers after cutting it, with all copies. */
    const areasIn = (gds: GdsFile) => {
      const { jobs, macros } = sortDesign(gds, tech);
      const areas: Record<string, number> = {};
      const add = (jobs: LayerJob[], copies: number) => {
        for (const job of jobs) {
          const { layer, name } = { ...job, name: tech.layers[job.layer].name };
          for (const { rects, places } of clipJob(job).job.drawings) {
            const count = places.reduce((sum, { length }) => sum + length / 2, 0);
            for (const list of rects) {
              for (let i = 0; i < list.length; i += 4) {
                const area = (list[i + 2] - list[i]) * (list[i + 3] - list[i + 1]);
                areas[name] = (areas[name] ?? 0) + area * count * copies;
              }
            }
          }
          expect(layer).toBeGreaterThanOrEqual(0);
        }
      };
      add(jobs, 1);
      macros.forEach(({ jobs, copies }) => add(jobs, copies.length / COPY_NUMBERS));
      return { areas, copies: macros.map(({ copies }) => copies.length / COPY_NUMBERS) };
    };
    const areasOf = (isRepeated: boolean, ...others: [number[][]?, typeof places?]) =>
      areasIn(designOf(isRepeated, ...others));

    test("are stored once even if some copies are off the rows", () => {
      const at = places.map(([x, y, options], i) => [x, y + (i === 5 ? 81 : 0), options] as const);
      const [apart, copies] = [false, true].map(
        (isRepeated) => readDesign(designOf(isRepeated, [], at), tech).layout,
      );
      expect(copies.macros.map(({ copies }) => copies.length / COPY_NUMBERS)).toEqual([8]);
      const countsOf = ({ cellCount, flatCellCount }: Layout) => [cellCount, flatCellCount];
      // Two cells are too few for rows of their own.
      expect(countsOf(apart)).toEqual([15, 2]);
      expect(countsOf(copies)).toEqual([17, 0]);
      expect(extentIn(copies)).toEqual(extentIn(apart));
    });

    test("are stored once, and count as often as they are placed", () => {
      const strap = [rect(50, 0, 0, 24, 9000)];
      const [apart, copies] = [false, true].map((isRepeated) =>
        readDesign(designOf(isRepeated, strap), tech),
      );
      expect(apart.layout.macros).toHaveLength(0);
      expect(copies.layout.macros).toHaveLength(1);
      const [macro] = copies.layout.macros;
      expect(macro.name).toBe("block");
      expect(macro.copies).toHaveLength(8 * COPY_NUMBERS);
      // The design only has the strap itself.
      const own = [...copies.batches].filter(([, batches]) => batches.length > 0);
      expect(own.map(([layer]) => tech.layers[layer].name)).toEqual(["M5"]);

      const summary = ({ layout }: Design) => ({
        ...extentIn(layout),
        ...{ hidden: layout.hiddenCount, skipped: layout.skipped, count: layout.looseCount },
        layers: layout.loose.map(({ layer }) => layer).sort((a, b) => a - b),
      });
      expect(summary(copies)).toEqual(summary(apart));
      // Cells of macros are only stored once.
      expect(cellsIn(copies)).toEqual(cellsIn(apart));
      expect(copies.layout.cells.length / 2).toBe(3);
      // Each block has a rail that its inverters hide.
      expect(copies.layout.hiddenCount).toBe(8);
    });

    test("cut and keep layers like shapes that are placed one by one", () => {
      expect(areasOf(true).copies).toEqual([8]);
      expect(areasOf(true).areas).toEqual(areasOf(false).areas);
    });

    test("are stored on their own where something outside cuts them", () => {
      const cut = [rect(10, 300, 10, 400, 70)];
      const { areas, copies } = areasOf(true, cut);
      expect(copies).toEqual([7]);
      expect(areas).toEqual(areasOf(false, cut).areas);
      expect(areas.Gate).toBeLessThan(areasOf(true).areas.Gate);
      // Where there is nothing to cut, copies stay the same.
      expect(areasOf(true, [rect(10, 300, -400, 400, -300)]).copies).toEqual([8]);
    });

    test("are stored on their own where they cut each other", () => {
      // The second block reaches into the first one, and their gates and gate cuts overlap.
      const at = places.with(1, [9990, 0, {}]);
      const { areas, copies } = areasOf(true, [], at);
      expect(copies).toEqual([6]);
      expect(areas).toEqual(areasOf(false, [], at).areas);
    });

    describe("inside of other cells that repeat", () => {
      const via = [rect(55, 0, 0, 24, 24)];
      const vias = reference("via", 0, 0, { grid: [200, 100, nm(144), nm(144)] });
      /**
       * Six banks, each with two blocks below 200 x 100 vias, and four more blocks. `isRepeated` is
       * false if every bank and block has a cell of its own.
       */
      const banks = (isRepeated: boolean, own: number[][] = [], others: number[][] = []) => {
        const cells: Record<string, number[][]> = { part, via };
        const placed = Array.from({ length: 6 }, (_, i) => {
          const nameOf = (name: string) => (isRepeated ? name : `${name}${i}`);
          const inside = [{}, { angle: 180 }].map((options, k) => {
            const name = isRepeated ? "block" : nameOf(`block${k}_`);
            cells[name] = block;
            return cell(k * 24_300, 0, options, name);
          });
          cells[nameOf("bank")] = [...inside, vias, ...own];
          const [x, y] = [(i % 3) * 54_000, Math.floor(i / 3) * 21_600];
          return cell(x, y, orientations[i % 4], nameOf("bank"));
        });
        for (let i = 0; i < 4; i++) {
          const name = isRepeated ? "block" : `other${i}`;
          cells[name] = block;
          placed.push(cell(i * 27_000, 54_000, orientations[i], name));
        }
        return design([...placed, cell(0, 80_190)], others, cells);
      };
      const cut = (x: number) => rect(10, x, 10, x + 100, 70);

      test("are stored once, too", () => {
        const designs = [false, true].map((is) => readDesign(banks(is), tech));
        const [apart, copies] = designs.map(({ layout }) => layout);
        expect(cellsIn(designs[1])).toEqual(cellsIn(designs[0]));
        expect(apart.macros).toHaveLength(0);
        const found = copies.macros.map(({ name, copies }) => [name, copies.length / COPY_NUMBERS]);
        expect(found).toEqual([
          ["bank", 6],
          ["block", 16],
        ]);
        // The bank only has what isn't in the blocks.
        const [bank] = copies.macros;
        expect(bank.layers.map(({ layer }) => tech.layers[layer].name)).toEqual(["V5"]);
        expect(extentIn(copies)).toEqual(extentIn(apart));
        for (const key of ["looseCount", "hiddenCount", "skipped"] as const) {
          expect(copies[key], key).toEqual(apart[key]);
        }
        expect(copies.hiddenCount).toBe(16);
      });

      test.each([
        ["nothing", [], [], [6, 16]],
        // The other block of each bank stays a copy, and the cut one is stored once for all banks.
        ["the outer cell", [cut(300)], [], [6, 10]],
        // Only one block of one bank is different.
        ["the design", [], [cut(300)], [6, 15]],
        ["both", [cut(300)], [cut(600)], [5, 10]],
      ])("look like flat shapes if %s cuts them", (_, own, others, copies) => {
        const [flat, nested] = [false, true].map((is) => areasIn(banks(is, own, others)));
        expect(flat.copies).toEqual([]);
        expect(nested.copies).toEqual(copies);
        expect(nested.areas).toEqual(flat.areas);
      });
    });
  });

  test("drops shapes that the cells hide", () => {
    // The inverter's M1 has power rails at y = 0 and 270, which are 18 nm wide.
    const row = [cell(0, 0), cell(324, 0, { angle: 180, mirrored: true }), cell(324, 0)];
    const rails = [
      ...[rect(19, 0, -9, 324, 9), rect(19, 40, 261, 300, 279), rect(19, 330, -9, 486, 9)],
      // Past the end, and a little wider than the rails.
      ...[rect(19, 400, -9, 700, 9), rect(19, 0, -9, 486, 10), rect(19, 0, -10, 20, 9)],
    ];
    const full = readDesign(design(row, rails), tech).layout;
    expect([full.hiddenCount, full.looseCount]).toEqual([3, 3]);
    // Without the cell in the middle, only the last rail is hidden.
    const gap = readDesign(design([row[0], row[2]], rails), tech).layout;
    expect([gap.hiddenCount, gap.looseCount]).toEqual([1, 5]);
  });

  test("draws cells that are turned or off the rows like other shapes", () => {
    const { layout } = readDesign(
      design([cell(0, 0), cell(162, 0), cell(900, 0, { angle: 90 }), cell(541, 0)]),
      tech,
    );
    expect(layout).toMatchObject({ cellCount: 2, flatCellCount: 2 });
    const { boxCount } = layout.library.cells.get(INVERTER)!;
    expect(layout.looseCount).toBeGreaterThan(boxCount);
    // The names in them are those of pins, not of nets.
    expect(layout.names?.cells ?? []).toEqual([]);
    expect(() => readDesign(parseGds(gdsFile({})), tech)).toThrow("no cells");
  });

  test("puts the rows where most cells are in line", () => {
    // Halves that are off each other's sites and rows, like in SRAMs.
    const half = (count: number, x: number, y: number) =>
      Array.from({ length: count }, (_, i) => cell(x + i * 162, y));
    const countsOf = (...halves: number[][][]) => {
      const { layout } = readDesign(design(halves.flat()), tech);
      return [layout.cellCount, layout.flatCellCount];
    };
    expect(countsOf(half(2, 0, 0), half(3, 20, 621))).toEqual([3, 2]);
    expect(countsOf(half(3, 0, 0), half(2, 20, 621))).toEqual([3, 2]);
    // No cell is on the most common sites and the most common rows at once.
    const mixed = [half(2, 0, 0), half(2, 0, 621), half(3, 20, 351)];
    expect(countsOf(...mixed)).toEqual([3, 4]);
    expect(countsOf(half(2, 20, 0), half(2, 0, 621))).toEqual([2, 2]);
  });

  test("reads files without standard cells, or with nothing else", () => {
    const { cells } = design([], [rect(20, 0, 36, 90, 54), rect(20, 0, 72, 90, 90)]);
    const only = (...names: string[]) => ({
      ...design([]),
      cells: new Map(names.map((name) => [name, cells.get(name)!])),
    });
    const block = readDesign(only("top", "VIA"), tech).layout;
    expect(block).toMatchObject({ cellCount: 0, rowCount: 0, looseCount: 2 });
    expect(block.skipped.tops).toBe(1);
    // M2 at its published height.
    expect([block.min[0], block.min[2]]).toEqual([0, 219.2]);
    expect(block.max[0]).toBe(90);
    expect(block.max[1]).toBe(90);
    expect(block.cellHeights).toEqual([0, 0]);

    const single = readDesign(only(INVERTER), tech).layout;
    expect(single).toMatchObject({ cellCount: 1, rowCount: 1, looseCount: 0 });
  });

  test("looks into cells that fit the rows but can't be packed", () => {
    const { boundary } = tech;
    const outline = polygon(...boundary, [0, 0, 54, 0, 54, 270, 0, 270].map(nm));
    const slanted = polygon(19, 0, [0, 0, 18, 0, 18, 18].map(nm));
    const placed = [cell(540, 270), cell(540, 0, {}, "odd")];
    const gds = design(placed, undefined, { odd: [outline, slanted, rect(20, 0, 36, 54, 54)] });
    const read = readDesign(gds, tech);
    expect(read.layout.cellCount).toBe(1);
    // The silicon of ASAP7 is drawn from the outlines.
    expect(countsOf(read)).toEqual({ STI: { pieces: 1 }, M2: { wires: 2 } });
    expect(skippedIn(read.layout)).toEqual({ M1: 1 });
  });

  test("names cells that the file doesn't have", () => {
    const macro = cell(900, 0, {}, "sram");
    const { skipped } = readDesign(design([cell(0, 0), macro, macro]), tech).layout;
    expect(skipped).toMatchObject({ other: 0, missing: new Map([["sram", 2]]) });
  });

  test("finds out which PDK a file is made with", () => {
    const techs = PDKS.map(({ tech }) => tech);
    const drawing = (...layers: number[]) =>
      parseGds(gdsFile({ top: layers.map((layer) => drawRect(layer, 0, 0, 9, 9)) }));
    // Both PDKs use layer 30, but only SG13G2 uses 8 and 10.
    const [asap7, sg13g2] = techs;
    expect(techOf(drawing(30, 8, 10), techs)).toBe(sg13g2);
    expect(techOf(drawing(30), techs)).toBe(asap7);
    expect(techOf(drawing(30), techs.toReversed())).toBe(sg13g2);
    expect(techOf(drawing(999), techs)).toBeNull();
  });
});

// Runs only where the file is present. See the README for how to get it.
describe.skipIf(!existsSync(`public${designs[0].url}`))("gcd", () => {
  const read = existsSync(`public${designs[0].url}`)
    ? readDesign(load(designs[0].url), tech)
    : (null as never);
  const gcd = read?.layout;

  test("has all its cells in rows", () => {
    expect(gcd.cellCount).toBe(1432);
    expect(gcd.skipped).toMatchObject({ other: 0 });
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
    expect(taken.size).toBe(gcd.rowCount * gcd.groups[0].sites);
  });

  test("shows all of its shapes, except for those that cells hide", () => {
    expect(gcd.skipped.shapes.size).toBe(0);
    // KLayout finds as many of both. Of the hidden ones, 830 are on M1 and 16 on M2.
    expect(gcd.hiddenCount).toBe(846);
    expect(gcd.looseCount + gcd.hiddenCount).toBe(34_707);
    expect(countsOf(read)).toMatchInlineSnapshot(`
      {
        "M1": {
          "pieces": 9,
          "wires": 480,
        },
        "M2": {
          "wires": 4541,
        },
        "M3": {
          "pieces": 294,
          "wires": 2699,
        },
        "M4": {
          "pieces": 204,
          "wires": 341,
        },
        "M5": {
          "pieces": 222,
          "wires": 73,
        },
        "M6": {
          "pieces": 280,
        },
        "V1": {
          "runs": 1590,
        },
        "V2": {
          "pieces": 597,
          "wires": 1585,
        },
        "V3": {
          "pieces": 354,
          "runs": 155,
        },
        "V4": {
          "pieces": 390,
          "runs": 35,
        },
        "V5": {
          "pieces": 70,
        },
      }
    `);
  });
});
