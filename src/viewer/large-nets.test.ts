import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { expect, test } from "vitest";

import { layerKey, parseGds } from "@/gds/parse";
import { gdsFile, label, named, rect, reference } from "@/gds/test-file";
import { placeCells, turn } from "@/gds/walk";
import { PDKS } from "@/pdk";

import { BoxMap } from "./box-map";
import { CellNets, touches } from "./cell-nets";
import { readDesign } from "./design";
import { turnBox, type Box } from "./drawings";
import { findLargeNets, RAIL_SHIFT, splitRuns, type LargeNets } from "./large-nets";
import { PlacedShapes, type Owner } from "./placed-shapes";
import { NameFinder } from "./shape-names";
import { copyCell, storeForTest } from "./store-for-test";

const [{ tech, cells }] = PDKS;
const INVERTER = "INVx1_ASAP7_75t_R";
const library = parseGds(gunzipSync(readFileSync(`public${cells}`)));
// 0.25 nm
const { nmPerUnit } = library;
const layerOf = (name: string) => tech.layers.findIndex((layer) => layer.name === name);

function open(cells: Record<string, number[][]>) {
  const gds = parseGds(gdsFile(cells, nmPerUnit));
  if (gds.names.includes(INVERTER)) copyCell(library, INVERTER, gds);
  const read = readDesign(gds, tech);
  const { layout } = read;
  const stored = storeForTest(read);
  const countWires = () =>
    [...stored.loose.map(({ tiles }) => tiles), ...stored.macros.flatMap(({ layers }) => layers)]
      .flatMap((tiles) => [...tiles.values()])
      .reduce((sum, { wires }) => sum + (wires?.wires.length ?? 0) / 2, 0);
  const wiresBefore = countWires();
  const shapes = new PlacedShapes(stored);
  const inCells = new CellNets(shapes);
  const search = findLargeNets(shapes, inCells, layout.names && new NameFinder(layout.names, tech));
  let step = search.next();
  while (!step.done) step = search.next();
  const nets: LargeNets = step.value;
  /** The numbers of the nets at a place in the file, without what is in cells if there is more. */
  const numbersAt = (layer: number, x: number, y: number) => {
    const [left, bottom] = [x - layout.origin[0], y - layout.origin[1]];
    const found: { number: number; owner: Owner }[] = [];
    shapes.find(layer, [left, bottom, left + 1, bottom + 1], (box, owner, number) => {
      found.push({ owner, number: nets.netOf(layer, box, owner, number) });
    });
    return [...new Set(found.map(({ number }) => number))];
  };
  const addedWires = countWires() - wiresBefore;
  return { gds, layout, stored, inCells, nets, numbersAt, addedWires };
}

test("numbers the same nets as comparing all shapes, also in turned blocks and in runs", () => {
  let seed = 3;
  const random = (limit: number) => {
    seed = (seed * 48271) % 2147483647;
    return seed % limit;
  };
  // Two halves of random wires, close enough that nearly all of them are connected.
  const SIZE = 40_000;
  const half = (left: number) => [
    ...Array.from({ length: 1200 }, () => {
      const [x, y] = [left + random(SIZE - 6000), random(SIZE)];
      return rect(40, x, y, x + 5000, y + 96);
    }),
    ...Array.from({ length: 1200 }, () => {
      const [x, y] = [left + random(SIZE - 96), random(SIZE - 6000)];
      return rect(50, x, y, x + 96, y + 5000);
    }),
    ...Array.from({ length: 5000 }, () => {
      const [x, y] = [left + random(SIZE - 150), random(SIZE - 150)];
      return rect(45, x, y, x + 150, y + 150);
    }),
    rect(60, left + 2000, 20_000, left + SIZE - 2000, 21_000),
    ...Array.from({ length: 300 }, (_, i) =>
      rect(55, left + 2000 + i * 120, 20_000, left + 2060 + i * 120, 20_096),
    ),
  ];
  const right = SIZE + 2000;
  // Lines that belong to the left and right half in turns, and equal vias on all of them.
  const comb = [
    ...Array.from({ length: 40 }, (_, i) => {
      const y = SIZE + 1000 + i * 200;
      return rect(40, i % 2 ? 0 : 1000, y, right + SIZE - (i % 2 ? 1000 : 0), y + 96);
    }),
    // Vias above each other become runs.
    ...Array.from({ length: 200 * 40 }, (_, i) => {
      const [x, y] = [4800 + Math.floor(i / 40) * 192, SIZE + 1000 + (i % 40) * 200];
      return rect(45, x, y, x + 96, y + 96);
    }),
  ];
  const block = [
    ...[...half(0), ...half(right), ...comb],
    rect(50, 100, 20_000, 196, SIZE + 9000),
    rect(50, right + SIZE - 196, 20_000, right + SIZE - 100, SIZE + 9000),
    ...Array.from({ length: 40 }, (_, i) => {
      const [x, y] = [i % 2 ? 100 : right + SIZE - 196, SIZE + 1000 + i * 200];
      return rect(45, x, y, x + 96, y + 96);
    }),
    ...Array.from({ length: 200 }, (_, i) => rect(40, 0, 20_000 + i * 100, 2500, 20_050 + i * 100)),
    ...Array.from({ length: 200 }, (_, i) =>
      rect(40, right + SIZE - 2500, 20_000 + i * 100, right + SIZE, 20_050 + i * 100),
    ),
    ...Array.from({ length: 200 }, (_, i) => [
      rect(45, 100, 20_000 + i * 100, 196, 20_050 + i * 100),
      rect(45, right + SIZE - 196, 20_000 + i * 100, right + SIZE - 100, 20_050 + i * 100),
    ]).flat(),
  ];
  // Each half goes to one of two lines below all blocks. The last blocks have them swapped.
  const places = Array.from({ length: 12 }, (_, i) => ({
    ...{ x: 200_000 * i, y: 0, mirrored: i % 3 === 1, quarterTurns: i % 4 },
  }));
  const top = places.flatMap(({ x, y, ...orientation }, i) => [
    reference("block", x, y, {
      ...{ angle: orientation.quarterTurns * 90, mirrored: orientation.mirrored },
    }),
    ...[0, right].flatMap((left, side) => {
      const line = (side === 1) === i < 8 ? -200_000 : -210_000;
      const [dx, dy] = turn(orientation, left + 10_000, 20_100 + side * 500);
      const [px, py] = [x + dx, y + dy];
      return [
        ...[rect(65, px, py, px + 200, py + 200), rect(70, px, line, px + 200, py + 200)],
        rect(75, px, line, px + 200, line + 200),
      ];
    }),
  ]);
  const lines = ["VDD", "VSS"].map((name, i) =>
    named(name, rect(80, -200_000, -200_000 - i * 10_000, 2_600_000, -199_800 - i * 10_000)),
  );
  const { gds, layout, nets, numbersAt, addedWires } = open({ block, top: [...top, ...lines] });
  expect(layout.macros).toHaveLength(1);

  // Flood everything from the two lines.
  const keys = new Map(tech.layers.map(({ gds }, i) => [layerKey(...gds), i]));
  const all: { layer: number; box: Box }[] = [];
  for (const { cell, places, ...orientation } of placeCells(gds, "top").placed) {
    for (const [key, { rects }] of cell!.shapes) {
      for (const chunk of rects.chunks()) {
        for (let i = 0; i < chunk.length; i += 4) {
          const [x0, y0, x1, y1] = turnBox(orientation, chunk, i);
          for (const list of places) {
            for (let k = 0; k < list.length; k += 2) {
              const [x, y] = [list[k], list[k + 1]];
              all.push({ layer: keys.get(key)!, box: [x0 + x, y0 + y, x1 + x, y1 + y] });
            }
          }
        }
      }
    }
  }
  const map = new BoxMap(Int32Array.from(all.flatMap(({ box }) => box)));
  const isNext = (a: number, b: number) => {
    const distance = Math.abs(all[a].layer - all[b].layer);
    return distance <= 1 && touches(all[a].box, all[b].box, distance === 0);
  };
  const lineAt = (y: number) =>
    all.findIndex(({ layer, box }) => layer === layerOf("M8") && box[1] === y);
  const netOf = new Map<number, number>();
  for (const [i, first] of [lineAt(-200_000), lineAt(-210_000)].entries()) {
    const found = new Set([first]);
    for (const own of found) {
      const [x0, y0, x1, y1] = all[own].box;
      map.find([x0 - 1, y0 - 1, x1 + 1, y1 + 1], (k) => {
        if (isNext(own, k)) found.add(k);
      });
    }
    expect(found.size).toBeGreaterThan(50_000);
    for (const own of found) netOf.set(own, i + 1);
  }

  const names = Array.from({ length: nets.count }, (_, i) => nets.nameOf(i + 1));
  expect(names.toSorted()).toEqual(["VDD", "VSS"]);
  const expected = [0, names.indexOf("VDD") + 1, names.indexOf("VSS") + 1];
  // Some runs in the block have vias on both nets.
  expect(addedWires).toBeGreaterThan(0);
  const wrong = all.filter(({ layer, box }, i) => {
    if (i % 7 !== 0) return false;
    const found = numbersAt(layer, box[0] + 10, box[1] + 10);
    return found.length !== 1 || found[0] !== expected[netOf.get(i) ?? 0];
  });
  expect(wrong).toHaveLength(0);
});

test("follows rails through rows of cells", () => {
  const [WIDTH, HEIGHT] = [648, 1080];
  // They reach into the next row of tiles, which starts in the middle of a row.
  const [COLUMNS, ROWS] = [100, 260];
  const cells = Array.from({ length: ROWS * COLUMNS }, (_, i) => {
    const [column, row] = [i % COLUMNS, Math.floor(i / COLUMNS)];
    // There is a gap in the middle, but only the lower edge of the first row goes on after it.
    const x = column * WIDTH + (column < COLUMNS / 2 ? 0 : 20 * WIDTH);
    const isTurned = row % 2 === 1;
    return reference(INVERTER, x, (row + (isTurned ? 1 : 0)) * HEIGHT, { mirrored: isTurned });
  });
  // One wire down each side, on every second edge.
  const wires = ["VSS", "VDD"].flatMap((name, net) =>
    [0, 1].flatMap((side) => {
      const x = 324 + net * 648 + side * 90 * WIDTH;
      const edges = Array.from({ length: ROWS / 2 + 1 }, (_, i) => (i * 2 + net) * HEIGHT);
      // The right half has no wire for the second net.
      if (net === 1 && side === 1) return [];
      return [
        named(name, rect(30, x, -36, x + 72, (ROWS + 1) * HEIGHT)),
        ...edges.flatMap((y) => [
          rect(21, x, y - 36, x + 72, y + 36),
          rect(20, x - 100, y - 36, x + 172, y + 36),
          rect(25, x, y - 36, x + 72, y + 36),
        ]),
      ];
    }),
  );
  // The two wires of the first net are connected below the cells.
  const link = [
    rect(40, 324, -3000, 324 + 90 * WIDTH + 72, -2900),
    ...[324, 324 + 90 * WIDTH].flatMap((x) => [
      rect(30, x, -3000, x + 72, 0),
      rect(35, x, -3000, x + 72, -2928),
    ]),
  ];
  const { stored, inCells, nets, numbersAt } = open({ top: [...cells, ...wires, ...link] });
  const names = Array.from({ length: nets.count }, (_, i) => nets.nameOf(i + 1));
  expect(names.toSorted()).toEqual(["VDD", "VSS"]);
  const [vss, vdd] = [names.indexOf("VSS") + 1, names.indexOf("VDD") + 1];
  const M1 = layerOf("M1");
  for (const row of [0, 1, 7, 242, 243, 244, 258]) {
    for (const column of [3, 49]) {
      const [x, y] = [column * WIDTH + 200, row * HEIGHT];
      expect(numbersAt(M1, x, y)).toEqual([row % 2 ? vdd : vss]);
    }
    // Only one of the nets gets to the other side of the gap.
    expect(numbersAt(M1, 80 * WIDTH + 200, row * HEIGHT)).toEqual([row % 2 ? 0 : vss]);
  }
  // The output isn't power.
  expect(numbersAt(M1, 540, 700)).toEqual([0]);

  // The shader finds the numbers of all rails in lists behind those of the rows.
  const marks = [vss, vdd].map((net) => nets.marksOf([net]));
  expect(marks.map((own) => own.nets)).toEqual([[vss], [vdd]]);
  const [{ rows }] = marks;
  expect(marks[1].rows).toBe(rows);
  expect([...rows.subarray(0, ROWS + 1)]).toEqual([...stored.rows]);
  const [low, high] = marks.map(({ masks }) => Math.log2(masks[0]));
  const railsAt = (edge: number) => {
    const first = stored.rows.length + edge;
    const list = [...rows.subarray(rows[first], rows[first + 1])];
    return Array.from({ length: list.length / 2 }, (_, i) => {
      const end = list[i * 2 + 1];
      return [list[i * 2], end % 2 ** RAIL_SHIFT, Math.floor(end / 2 ** RAIL_SHIFT)];
    });
  };
  // Both edges of rows 0 and 1. There is nothing for the second net behind the gap in the middle of a row.
  expect([0, 1, 2, 3].map(railsAt)).toEqual([
    [[0, 100, low]],
    [[0, 50, high]],
    [[100, 150, high]],
    [[100, 200, low]],
  ]);

  // One bit tells which shapes in the cell belong to its lower rail, and another for the upper one.
  const marked = inCells.markRails();
  const { rectData } = stored.layout.library;
  for (const side of [0, 1]) {
    expect(marked.filter((v, i) => i % 2 === side && v >= 2 ** 31).length).toBeGreaterThan(1);
  }
  expect(marked.map((v) => v % 2 ** 31)).toEqual(rectData);
});

test("starts at labels where there are no standard cells", () => {
  // Blocks with two combs of wires. Labels only tell what one of them is, and what a signal is.
  const COUNT = 13_000;
  const comb = (x: number, y: number) => [
    ...Array.from({ length: COUNT }, (_, i) =>
      rect(40, x, y + i * 200, x + 5000, y + i * 200 + 96),
    ),
    ...Array.from({ length: COUNT }, (_, i) => rect(45, x, y + i * 200, x + 96, y + i * 200 + 96)),
    rect(50, x, y, x + 96, y + COUNT * 200),
  ];
  const block = [
    ...[...comb(0, 0), ...comb(6000, 100), rect(40, 12_000, 0, 13_000, 96)],
    ...[label(40, 251, 4000, 5040, "VDD!"), label(40, 251, 12_500, 40, "data")],
  ];
  // A plate connects two of three blocks.
  const top = [
    ...[0, 20_000, 40_000].map((x) => reference("block", x, 0)),
    ...[rect(55, 0, 0, 96, 96), rect(55, 20_000, 0, 20_096, 96), rect(60, 0, 0, 30_000, 960)],
  ];
  const { layout, nets, numbersAt } = open({ block, top });
  expect(layout.macros).toHaveLength(1);
  const M4 = layerOf("M4");
  for (const y of [40, 2_000_040]) {
    expect([3000, 23_000, 43_000].map((x) => numbersAt(M4, x, y))).toEqual([[1], [1], [2]]);
    expect(numbersAt(M4, 9000, y + 100)).toEqual([0]);
  }
  expect(numbersAt(layerOf("M6"), 10_000, 500)).toEqual([1]);
  expect(numbersAt(M4, 12_500, 40)).toEqual([0]);
  expect(nets.count).toBe(2);
  expect([1, 2].map((net) => nets.nameOf(net))).toEqual(["VDD!", "VDD!"]);

  // The first one is also outside of the blocks, and the second one only in the last block.
  expect(nets.extentOf(1)).toBeNull();
  const [left, bottom] = layout.origin;
  const last = [40_000 - left, 0 - bottom, 53_000 - left, COUNT * 200 + 100 - bottom];
  expect(nets.extentOf(2)).toEqual(last);

  // The same number in the block's shapes stands for the first net in two copies, and for the second
  // in the other one.
  const [first, second] = [1, 2].map((net) => [...nets.marksOf([net]).masks]);
  const [mask] = second.filter((mask) => mask > 0);
  expect(mask & 1).toBe(0);
  expect(first).toEqual([expect.any(Number), mask, mask, 0]);
  expect(first[0]).toBeGreaterThan(1);
  expect(second).toEqual([0, 0, 0, mask]);
  const both = first.map((mask, i) => mask | second[i]);
  expect([...nets.marksOf([1, 2]).masks]).toEqual(both);
});

test("takes runs apart where the net changes", () => {
  const isRun = 2 ** 31;
  const start = isRun + 100;
  const wires = {
    marks: new Uint32Array(),
    starts: Uint32Array.of(7, 8, 9),
    wires: Uint32Array.of(...[start, 100 + 4 * 50 + 20 + isRun], ...[start, 130]),
  };
  const numbers = Uint8Array.of(1, 1, 0, 2, 2);
  const split = splitRuns(wires, [{ at: 1, numbers }], { along: 0, length: 20, step: 50 });
  expect([...split.starts]).toEqual([0, 3, 4]);
  const net = 2 ** 28;
  expect([...split.wires]).toEqual([
    ...[start, 170 + net + isRun],
    ...[start + 100, 220],
    ...[start + 150, 320 + 2 * net + isRun],
    ...[start, 130],
  ]);
});
