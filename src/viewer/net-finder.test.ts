import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { expect, test } from "vitest";

import { layerKey, parseGds } from "@/gds/parse";
import { toRects } from "@/gds/rects";
import { gdsFile, named, rect, reference } from "@/gds/test-file";
import { placeCells } from "@/gds/walk";
import { PDKS } from "@/pdk";

import { BoxMap } from "./box-map";
import { CellNets } from "./cell-nets";
import { readDesign } from "./design";
import { turnBox, type Box } from "./drawings";
import { findLargeNets } from "./large-nets";
import { finish, NetFinder, type FoundNet } from "./net-finder";
import { PlacedShapes, type Owner } from "./placed-shapes";
import { NameFinder } from "./shape-names";
import { storeForTest } from "./store-for-test";

const [{ tech, cells }] = PDKS;
const INVERTER = "INVx1_ASAP7_75t_R";
const library = parseGds(gunzipSync(readFileSync(`public${cells}`)));
// 0.25 nm
const { nmPerUnit } = library;
const layerOf = (name: string) => tech.layers.findIndex((layer) => layer.name === name);

function open(cells: Record<string, number[][]>) {
  const gds = parseGds(gdsFile(cells, nmPerUnit));
  if (gds.names.includes(INVERTER)) gds.cells.set(INVERTER, library.cells.get(INVERTER)!);
  const read = readDesign(gds, tech);
  const shapes = new PlacedShapes(storeForTest(read));
  const { layout } = read;
  const names = layout.names && new NameFinder(layout.names, tech);
  const inCells = new CellNets(shapes);
  const nets = new NetFinder(shapes, inCells);
  nets.names = names;
  const findLarge = () => {
    const search = findLargeNets(shapes, inCells, names);
    let step = search.next();
    while (!step.done) step = search.next();
    nets.large = step.value;
  };
  /** The net of what is at a place in the file. */
  const netAt = (name: string, x: number, y: number, before?: FoundNet | null) => {
    const [left, bottom] = [x - layout.origin[0], y - layout.origin[1]];
    let first: { box: Box; owner: Owner } | null = null;
    shapes.find(layerOf(name), [left, bottom, left + 1, bottom + 1], (box, owner) => {
      first ??= { box: [...box], owner };
    });
    const { box, owner } = first!;
    return finish(nets.find(layerOf(name), box, owner, before));
  };
  return { gds, layout, netAt, findLarge };
}

const areaOf = (boxes: Box[]) =>
  toRects({ shapes: boxes.map(([x0, y0, x1, y1]) => [x0, y0, x1, y0, x1, y1, x0, y1]) })
    .map(({ x0, y0, x1, y1 }) => (x1 - x0) * (y1 - y0))
    .reduce((sum, area) => sum + area, 0);

test("finds the same nets as comparing all shapes, also across the edges of blocks", () => {
  let seed = 3;
  const random = (limit: number) => {
    seed = (seed * 48271) % 2147483647;
    return seed % limit;
  };
  // Wires and vias in random places, from M4 to M6.
  const SIZE = 80_000;
  const shapesIn = (count: number, width: number) =>
    Array.from({ length: count }, () => {
      const [x, y, length] = [random(width), random(SIZE), 300 + random(2500)];
      const kind = random(10);
      if (kind < 2) return rect(40, x, y, x + length, y + 96);
      if (kind < 4) return rect(50, x, y, x + 96, y + length);
      if (kind < 5) return rect(60, x, y, x + length, y + 128);
      return rect(kind < 8 ? 45 : 55, x, y, x + 150, y + 150);
    });
  const blocks = Array.from({ length: 10 }, (_, i) =>
    reference("block", 200_000 * i, 0, { angle: (i % 4) * 90, mirrored: i % 2 === 1 }),
  );
  const over = shapesIn(40_000, 2_000_000).concat(
    Array.from({ length: 400 }, () => {
      const [x, y] = [random(1_980_000) - 80_000, random(160_000) - 80_000];
      return rect(60, x, y, x + 20_000, y + 128);
    }),
  );
  const { gds, layout, netAt } = open({
    block: shapesIn(12_000, SIZE),
    top: [...blocks, ...over],
  });
  expect(layout.macros).toHaveLength(1);

  const keys = new Map(tech.layers.map(({ gds }, i) => [layerKey(...gds), i]));
  const all: { layer: number; box: Box; isInBlock: boolean }[] = [];
  for (const { name, cell, places, ...orientation } of placeCells(gds, "top").placed) {
    for (const [key, { rects }] of cell!.shapes) {
      for (const chunk of rects.chunks()) {
        for (let i = 0; i < chunk.length; i += 4) {
          const [x0, y0, x1, y1] = turnBox(orientation, chunk, i);
          for (const list of places) {
            for (let k = 0; k < list.length; k += 2) {
              const [x, y] = [list[k], list[k + 1]];
              const box: Box = [x0 + x, y0 + y, x1 + x, y1 + y];
              all.push({ layer: keys.get(key)!, box, isInBlock: name === "block" });
            }
          }
        }
      }
    }
  }
  const map = new BoxMap(Int32Array.from(all.flatMap(({ box }) => box)));
  const wholeOf = (first: number) => {
    const known = new Set([first]);
    for (const i of known) {
      const { layer, box } = all[i];
      map.find([box[0] - 1, box[1] - 1, box[2] + 1, box[3] + 1], (k) => {
        const [width, height] = [0, 1].map(
          (axis) =>
            Math.min(box[axis + 2], all[k].box[axis + 2]) - Math.max(box[axis], all[k].box[axis]),
        );
        // Vias touch the metal above and below them, and shapes on one layer also side by side.
        const isNext = Math.abs(all[k].layer - layer) === 1 && width > 0 && height > 0;
        if (isNext || (all[k].layer === layer && width + height > 0)) known.add(k);
      });
    }
    return [...known].map((i) => all[i]);
  };

  let crossing = 0;
  for (let i = 0; i < 300; i++) {
    const first = random(all.length);
    const { layer, box } = all[first];
    const net = netAt(tech.layers[layer].name, box[0] + 40, box[1] + 40)!;
    const expected = Map.groupBy(wholeOf(first), ({ layer }) => layer);
    expect([...net.boxes.keys()].sort()).toEqual([...expected.keys()].sort());
    for (const [layer, own] of expected) {
      expect(areaOf(net.boxes.get(layer)!)).toBe(areaOf(own.map(({ box }) => box)));
    }
    expect(net).toMatchObject({ size: "whole", cellCount: 0, name: null });
    const isIn = [...expected.values()].flat().map(({ isInBlock }) => isInBlock);
    if (isIn.includes(true) && isIn.includes(false)) crossing++;
  }
  expect(crossing).toBeGreaterThan(20);
});

/** Two inverters. M2 connects the output of the first to the input of the second. */
const pair = [
  named("u_a", reference(INVERTER, 0, 0)),
  named("u_b", reference(INVERTER, 1944, 0)),
  named("n1", rect(20, 504, 288, 2088, 360)),
  ...[rect(21, 504, 288, 576, 360), rect(21, 2016, 288, 2088, 360)],
];
/** Where the inverter has its input and output, and a gate, from its lower left corner. */
const [INPUT, OUTPUT, GATE] = [
  [100, 700],
  [540, 700],
  [320, 300],
];

test("goes through standard cells, but ends at transistors", () => {
  const { netAt } = open({ top: pair });
  const net = netAt("M2", 1000, 320)!;
  expect(net).toMatchObject({ name: "n1", size: "whole", cellCount: 2 });
  const names = [...net.boxes.keys()].map((layer) => tech.layers[layer].name);
  // The contacts of one transistor, and the gates of the other.
  expect(names).toEqual(expect.arrayContaining(["M2", "V1", "M1", "V0", "LIG", "Gate", "SDT"]));

  // It is the same from any of its shapes.
  const places: [string, number, number][] = [
    ["M1", OUTPUT[0], OUTPUT[1]],
    ["M1", 1944 + INPUT[0], INPUT[1]],
    ["Gate", 1944 + GATE[0], GATE[1]],
    ["V1", 2050, 320],
  ];
  const areas = (boxes: Map<number, Box[]>) =>
    new Map([...boxes].sort(([a], [b]) => a - b).map(([layer, own]) => [layer, areaOf(own)]));
  for (const place of places) {
    const other = netAt(...place)!;
    expect(other).toMatchObject({ name: "n1", size: "whole", cellCount: 2 });
    expect(areas(other.boxes)).toEqual(areas(net.boxes));
  }
  // The input of the first one isn't connected to anything.
  expect(netAt("M1", INPUT[0], INPUT[1])).toMatchObject({ name: null, cellCount: 1 });
  // Fins are no metal.
  expect(netAt("STI", 300, 300)).toBeNull();
});

test("doesn't follow power before large nets are known, but finds its name above the cells", () => {
  const strap = named("VSS", rect(20, 0, -36, 9000, 36));
  const vias = Array.from({ length: 6 }, (_, i) => rect(21, 36 + i * 108, -36, 108 + i * 108, 36));
  const { netAt, findLarge } = open({ top: [...pair, strap, ...vias] });
  const before = netAt("M2", 5000, 0);
  expect(before).toMatchObject({ name: "VSS", size: "unknown" });
  expect(netAt("M1", 200, 0)).toMatchObject({ name: "VSS", size: "unknown" });
  // The upper rail has no strap.
  expect(netAt("M1", 200, 1080)).toMatchObject({ name: null, size: "unknown" });
  const signal = netAt("M2", 1000, 320);
  expect(signal).toMatchObject({ name: "n1", size: "whole" });

  // This power is so small that it can be followed like any other net.
  findLarge();
  const power = netAt("M2", 5000, 0)!;
  expect(power).toMatchObject({ name: "VSS", size: "whole", number: 0, cellCount: 1 });
  expect(netAt("M2", 5000, 0, before)).toEqual(power);
  expect(netAt("M2", 1000, 320, signal)).toBe(signal);
});

test("knows large nets from any of their shapes once they have been searched", () => {
  // Two rows with shared rails, and signals next to them.
  const cells = Array.from({ length: 6400 }, (_, i) => {
    const row = Math.floor(i / 3200);
    return reference(INVERTER, (i % 3200) * 648, row * 2160, { mirrored: row === 1 });
  });
  const strap = named("VSS", rect(20, 0, -36, 9000, 36));
  const top = [...cells, strap, rect(21, 36, -36, 108, 36), rect(20, 0, 5000, 900, 5072)];
  const { netAt, findLarge } = open({ top });
  const before = netAt("M1", 200, 0);
  expect(before).toMatchObject({ name: "VSS", size: "unknown", number: 0 });
  findLarge();
  const large = { name: "VSS", size: "large", cellCount: 3200 };
  const { number } = netAt("M1", 200, 0, before)!;
  expect(number).toBeGreaterThan(0);
  expect(netAt("M1", 200, 0)).toMatchObject({ ...large, number });
  expect(netAt("M1", 3199 * 648 + 200, 0)).toMatchObject({ ...large, number });
  expect(netAt("M2", 8000, 0)).toMatchObject({ ...large, number });
  // Both rows share the rail between them.
  const upper = netAt("M1", 200, 1080)!;
  expect(upper).toMatchObject({ name: null, size: "large", cellCount: 6400 });
  expect(upper.number).not.toBe(number);
  expect(netAt("M2", 800, 5040)).toMatchObject({ size: "whole", number: 0 });
});

test("gives up on nets that are too large", () => {
  const plate = named("huge", rect(40, 0, 0, 400_000, 400_000));
  const via = rect(45, 0, 0, 96, 96);
  const grid = reference("via", 0, 0, { grid: [200, 200, 1000, 1000] });
  const { netAt, findLarge } = open({ top: [plate, grid], via: [via] });
  const before = netAt("M4", 300_500, 300_500);
  expect(before).toMatchObject({ name: "huge", size: "unknown" });
  // The search starts at power, so it doesn't find this one.
  findLarge();
  const after = netAt("M4", 300_500, 300_500, before)!;
  expect(after).toMatchObject({ name: "huge", size: "too large", number: 0 });
  // It doesn't follow it as far as before.
  const countOf = ({ boxes }: FoundNet) =>
    [...boxes.values()].reduce((sum, own) => sum + own.length, 0);
  expect(countOf(after)).toBeLessThan(countOf(before!) / 10);
});

test("only keeps the names that it needs", () => {
  // 30 wires of 200 pieces each, all part of the same net, and 1000 pieces of a smaller one.
  const pieces = (name: string, lines: number, y: number) =>
    Array.from({ length: lines * 200 }, (_, i) => {
      const [x, line] = [(i % 200) * 1000, y + Math.floor(i / 200) * 1000];
      return named(name, rect(40, x, line, x + 1000, line + 96));
    });
  const top = [
    ...[...pieces("large", 30, 0), ...pieces("small", 5, 50_000)],
    ...[rect(50, 0, 0, 96, 29_096), rect(50, 0, 50_000, 96, 54_096)],
    ...Array.from({ length: 30 }, (_, i) => rect(45, 0, i * 1000, 96, i * 1000 + 96)),
    ...Array.from({ length: 5 }, (_, i) => rect(45, 0, 50_000 + i * 1000, 96, 50_096 + i * 1000)),
  ];
  const { layout, netAt } = open({ top });
  const [{ shapes }] = layout.names!.cells;
  // Large nets have one for each stretch of a wire.
  expect(shapes.length / 3).toBeLessThan(30 * 8 + 2);
  expect(shapes.length / 3).toBeGreaterThan(30 * 6);
  for (const line of [0, 7, 29]) {
    expect(netAt("M4", 150_500, line * 1000 + 40)).toMatchObject({ name: "large" });
  }
  expect(netAt("M4", 150_500, 53_040)).toMatchObject({ name: "small", size: "whole" });
});

test("prefers the names of the design to those in its blocks", () => {
  // The same block twice. A wire over both connects what they call "out" and "in".
  const wire = named("out", rect(40, 0, 0, 3000, 96));
  const block = [wire, named("in", rect(40, 0, 960, 3000, 1056))];
  const top = [
    named("u_1", reference("block", 0, 0)),
    named("u_2", reference("block", 9000, 0)),
    named("link", rect(50, 100, 0, 196, 1056)),
    ...[rect(45, 100, 0, 196, 96), rect(45, 100, 960, 196, 1056)],
  ];
  const { netAt } = open({ block, top });
  expect(netAt("M4", 2000, 40)).toMatchObject({ name: "link" });
  expect(netAt("M4", 2000, 1000)).toMatchObject({ name: "link" });
  expect(netAt("M4", 11_000, 40)).toMatchObject({ name: "u_2/out" });
});
