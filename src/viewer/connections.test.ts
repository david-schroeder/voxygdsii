import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { beforeAll, expect, test } from "vitest";

import { parseGds } from "@/gds/parse";
import { gdsFile, named, rect, reference } from "@/gds/test-file";
import { PDKS } from "@/pdk";

import { packCells, type CellInfo } from "./cell-library";
import type { Direction, GrowOptions } from "./connections";
import { readDesign } from "./design";
import { finish } from "./net-finder";
import { ShapeFinder, type FoundShape, type SightLine } from "./shape-finder";
import { copyCell, storeForTest } from "./store-for-test";

const [{ tech, cells }] = PDKS;
const library = parseGds(gunzipSync(readFileSync(`public${cells}`)));
const { nmPerUnit } = library;
const INVERTER = "INVx1_ASAP7_75t_R";
const REGISTER = "DFFHQNx1_ASAP7_75t_R";

/** The cells in a row, from left to right. */
const CELLS: [name: string, kind: string][] = [
  ["a", INVERTER],
  ["b", INVERTER],
  ["c", INVERTER],
  ["d", INVERTER],
  ["first", REGISTER],
  ["second", REGISTER],
];
/** What is connected by wires. `n1` goes to two cells, and `clk` to both registers. */
const NETS: Record<string, string[]> = {
  n1: ["a/Y", "b/A", "first/D"],
  n2: ["b/Y", "second/D"],
  clk: ["c/Y", "first/CLK", "second/CLK"],
  q: ["first/QN", "d/A"],
};

let finder: ShapeFinder;
let corner: [number, number];
let pins: Map<string, [x: number, y: number]>;

beforeAll(() => {
  const { cells: kinds } = packCells(library, tech, [INVERTER, REGISTER]);
  pins = new Map();
  let x = 0;
  const row = CELLS.map(([name, kind]) => {
    const info: CellInfo = kinds.get(kind)!;
    const place = named(name, reference(kind, x - info.corner[0], -info.corner[1]));
    for (const pin of info.pins) pins.set(`${name}/${pin.name}`, [x + pin.x, pin.y]);
    x += info.space[0];
    return place;
  });
  const around = (layer: number, x: number, y: number, size: number) =>
    rect(layer, x - size, y - size, x + size, y + size);
  // Registers have M2 of their own, so wires go up from the pins, along M3, and then across on M4.
  const wires = Object.values(NETS).flatMap((ends, i) => {
    const y = 1400 + i * 200;
    const places = ends.map((end) => pins.get(end)!);
    const across = places.map(([x]) => x);
    return [
      ...places.flatMap(([x, low]) => [
        ...[around(21, x, low, 8), around(20, x, low, 8), around(25, x, low, 8)],
        rect(30, x - 20, low - 20, x + 20, y + 20),
        around(35, x, y, 20),
      ]),
      rect(40, Math.min(...across) - 20, y - 20, Math.max(...across) + 20, y + 20),
    ];
  });
  const gds = parseGds(gdsFile({ top: [...row, ...wires] }, nmPerUnit));
  for (const kind of [INVERTER, REGISTER]) copyCell(library, kind, gds);
  const read = readDesign(gds, tech);
  corner = read.layout.origin;
  finder = new ShapeFinder(storeForTest(read));
  finish(finder.findLargeNets());
});

/** Clicks on a pin, to get its net or its cell. */
function clickOn(pin: string, tool: "net" | "cell"): FoundShape {
  const [x, y] = pins.get(pin)!;
  const line: SightLine = {
    origin: [x - corner[0] + 0.5, y - corner[1] + 0.5, 99_999],
    direction: [0, 0, -1],
  };
  return finder.findOn(line, new Set(), tool)!;
}
const netOf = (pin: string) => clickOn(pin, "net");
const cellOf = (name: string) =>
  clickOn(
    [...pins.keys()].find((pin) => pin.startsWith(name))!,
    "cell",
  );

const OPTIONS: GrowOptions = {
  ...{ endsAtRegisters: true, followsClocks: false, followsResets: false },
  ...{ isBarred: () => false, mostCells: 100 },
};
/** Grows a selection, and tells the names of the new cells. */
function grow(from: FoundShape[], direction: Direction, options: Partial<GrowOptions> = {}) {
  const grown = new Set(
    from.flatMap(({ isReached, wholeCell }) => (isReached && wholeCell ? [wholeCell.index] : [])),
  );
  const step = finish(finder.grow(from, direction, { ...OPTIONS, ...options }, grown));
  const found = finder.shapesOf(step);
  const names = found.flatMap(({ instance, wholeCell }) => (wholeCell ? [instance!] : []));
  const { nets, isComplete } = step;
  return { all: [...from, ...found], names: names.sort(), netCount: nets.length, isComplete };
}

test("tells what is connected to a net and to a cell", () => {
  const linksOf = (shape: FoundShape, most = 100) => finish(finder.linksOf(shape, most)).links;
  const ofNet = linksOf(netOf("b/A"));
  expect(ofNet.map(({ pin, to }) => `${to.instance}/${pin.name}`)[0]).toBe("a/Y");
  for (const ends of Object.values(NETS)) {
    const links = linksOf(netOf(ends[0]));
    expect(links.map(({ pin, to }) => `${to.instance}/${pin.name}`).sort()).toEqual(
      ends.toSorted(),
    );
    expect(links.every(({ to }) => to.isReached && to.wholeCell)).toBe(true);
  }
  const ofCell = linksOf(cellOf("first"));
  expect(ofCell.map(({ pin }) => [pin.name, pin.role])).toEqual([
    ["QN", "output"],
    ["D", "input"],
    ["CLK", "clock"],
  ]);
  // They are the same nets as those that were clicked.
  const nets = ["first/QN", "first/D", "first/CLK"].map((pin) => netOf(pin).net);
  ofCell.forEach(({ to }, i) => expect(to.net).toBe(nets[i]));
  expect(finish(finder.linksOf(cellOf("first"), 2))).toMatchObject({ links: [{}, {}], count: 3 });
});

test("grows back to what drives something, and on to where it is used", () => {
  expect(grow([netOf("b/A")], "drivers")).toMatchObject({ names: ["a"], netCount: 0 });
  expect(grow([netOf("a/Y")], "loads")).toMatchObject({ names: ["b", "first"], netCount: 0 });
  const next = grow([cellOf("a")], "loads");
  expect(next).toMatchObject({ names: ["b", "first"], netCount: 1, isComplete: true });
  // The register that was reached is an end, so only the inverter goes on.
  const last = grow(next.all, "loads");
  expect(last).toMatchObject({ names: ["second"], netCount: 1 });
  expect(grow(last.all, "loads")).toMatchObject({ names: [], netCount: 0 });
  expect(grow(next.all, "loads", { endsAtRegisters: false }).names).toEqual(["d", "second"]);
  // One that was clicked isn't.
  expect(grow([cellOf("first")], "loads").names).toEqual(["d"]);
  expect(grow([cellOf("second")], "drivers")).toMatchObject({ names: ["b"], netCount: 1 });
});

test("doesn't get to everything through the clock, unless asked to", () => {
  expect(grow([netOf("c/Y")], "loads").names).toEqual([]);
  expect(grow([netOf("c/Y")], "loads", { followsClocks: true }).names).toEqual(["first", "second"]);
  const { names } = grow([cellOf("second")], "drivers", { followsClocks: true });
  expect(names).toEqual(["b", "c"]);
  // The driver of a clock can still be found from the net.
  expect(grow([netOf("first/CLK")], "drivers").names).toEqual(["c"]);
});

test("stops at nets that it may not follow, and if there are too many cells", () => {
  const { net } = netOf("a/Y");
  const isBarred: GrowOptions["isBarred"] = (other) => other === net;
  expect(grow([cellOf("a")], "loads", { isBarred })).toMatchObject({ names: [], netCount: 0 });
  expect(grow([netOf("a/Y")], "loads", { isBarred }).names).toEqual([]);
  expect(grow([cellOf("a")], "loads", { mostCells: 2 }).isComplete).toBe(true);
  expect(grow([cellOf("a")], "loads", { mostCells: 1 }).isComplete).toBe(false);
});
