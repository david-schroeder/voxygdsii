import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { beforeAll, describe, expect, test, vi } from "vitest";

import { layerKey, parseGds, type GdsFile } from "@/gds/parse";
import { toRects } from "@/gds/rects";
import { gdsFile, named, rect, reference } from "@/gds/test-file";
import { placeCells } from "@/gds/walk";
import { PDKS } from "@/pdk";

import { rectsOn } from "./cell-library";
import { readDesign } from "./design";
import { turnBox, type Box } from "./drawings";
import { groupOf, isSameGroup, ShapeFinder, type SightLine } from "./shape-finder";
import { copyCell, storeForTest } from "./store-for-test";
import type { StoredLayout } from "./stored-layout";
import type { Tool } from "./tools";

// In small layouts, all tiles of a layer have the same bins. Here, each can have those that suit it.
vi.mock("./bins", async (load) => {
  const { BinChooser } = await load<typeof import("./bins")>();
  class FreeChooser extends BinChooser {
    constructor(least: number, tileBits: number) {
      super(least, tileBits, Infinity);
    }
  }
  return { BinChooser: FreeChooser };
});

const [{ tech, cells }] = PDKS;
const INVERTER = "INVx1_ASAP7_75t_R";
const library = parseGds(gunzipSync(readFileSync(`public${cells}`)));
// 0.25 nm
const { nmPerUnit } = library;
const layerOf = (name: string) => tech.layers.findIndex((layer) => layer.name === name);
const show = new Set<number>();

/** Pseudo-random whole numbers below a limit, the same in every run. */
let seed = 1;
const random = (limit: number) => {
  seed = (seed * 48271) % 2147483647;
  return seed % limit;
};

/** Reads a file, and adds the inverter if there are any. */
const load = (cells: Record<string, number[][]>): GdsFile => {
  const gds = parseGds(gdsFile(cells, nmPerUnit));
  if (gds.names.includes(INVERTER)) copyCell(library, INVERTER, gds);
  return gds;
};
const finderOf = (gds: GdsFile) => {
  const read = readDesign(gds, tech);
  return { finder: new ShapeFinder(storeForTest(read)), layout: read.layout };
};

const ORIENTATIONS = [false, true].flatMap((mirrored) =>
  [0, 90, 180, 270].map((angle) => ({ mirrored, angle })),
);

describe("in a design with repeated blocks", () => {
  /** What there is at a place, found by looking at every shape. */
  interface Drawn {
    layer: number;
    box: Box;
    /** The cell that has it, and its number. */
    owner: string;
  }
  let all: Drawn[];
  /** The same for each layer, with the numbers of their boxes one after the other. */
  let byLayer: Map<number, { drawn: Drawn[]; boxes: Float64Array }>;
  let finder: ShapeFinder;
  let corner: [number, number];
  let stored: StoredLayout;
  /** Many small shapes of M6 are here, so that bins are narrower than in the tiles next to it. */
  const CROWD: Box = [500_000, 500_000, 530_000, 524_000];
  /** Blocks are up to 157,000 units wide and high, on any side of their origin. */
  const SPACING = 320_000;

  beforeAll(() => {
    seed = 1;
    // Wires of M4 and M5 with random ends, both on their tracks and off them, and plates of M3.
    const part = Array.from({ length: 101 * 101 }, (_, i) => {
      const [x, y] = [(i % 101) * 1536, Math.floor(i / 101) * 1536];
      const length = 300 + random(1500);
      const shift = random(4) === 0 ? 20 : 0;
      if (i % 3 === 0) return rect(40, x, y + 48 + shift, x + length, y + 144 + shift);
      if (i % 3 === 1) return rect(50, x + 48 + shift, y, x + 144 + shift, y + length);
      return rect(30, x, y, x + 200 + random(1400), y + 72 + random(1500));
    });
    // Vias that repeat.
    part.push(reference("via", 0, 0, { grid: [60, 50, 768, 1536] }));
    const blocks = ORIENTATIONS.concat(ORIENTATIONS).map((orientation, i) =>
      named(
        `u_${i}`,
        reference("block", (i % 4) * SPACING, Math.floor(i / 4) * SPACING, orientation),
      ),
    );
    const over = Array.from({ length: 300 }, () => {
      const [x, y] = [random(1_300_000) - 160_000, random(1_300_000) - 160_000];
      const isLong = random(5) === 0;
      const size = isLong ? 300_000 : 5_000;
      return rect(60 + 10 * random(2), x, y, x + 300 + random(size), y + 256 + random(4000));
    });
    const crowd = Array.from({ length: 2000 }, (_, i) => {
      const [x, y] = [CROWD[0] + (i % 50) * 600, CROWD[1] + Math.floor(i / 50) * 600];
      return rect(60, x, y, x + 400, y + 200 + (i % 7) * 50);
    });
    const rows = Array.from({ length: 200 }, (_, i) => {
      const [column, row] = [(i % 20) * 3 + 3, Math.floor(i / 20)];
      const [x, y] = [-320_000 + column * 216, row * 1080];
      const flips = [
        reference(INVERTER, x, y),
        reference(INVERTER, x, y + 1080, { mirrored: true }),
        reference(INVERTER, x + 648, y, { mirrored: true, angle: 180 }),
        reference(INVERTER, x + 648, y + 1080, { angle: 180 }),
      ];
      return named(`_${i}_`, flips[random(4)]);
    });
    const via = [rect(45, 0, 48, 96, 144)];
    const gds = load({ via, block: part, top: [...blocks, ...over, ...crowd, ...rows] });
    const read = readDesign(gds, tech);
    expect(read.layout.macros).toHaveLength(1);
    corner = read.layout.origin;
    stored = storeForTest(read);
    finder = new ShapeFinder(stored);

    all = [];
    let count = 0;
    const keys = new Map(tech.layers.map(({ gds }, i) => [layerKey(...gds), i]));
    const { placed } = placeCells(gds, "top", (name) => name === INVERTER || name === "block");
    const add = (
      name: string,
      { places, ...orientation }: { places: Int32Array[]; mirrored: boolean; quarterTurns: number },
      shapes: { layer: number; box: Box }[],
    ) => {
      for (const list of places) {
        for (let i = 0; i < list.length; i += 2) {
          const owner = `${name}${count++}`;
          for (const { layer, box } of shapes) {
            const [x0, y0, x1, y1] = turnBox(orientation, box, 0);
            const [x, y] = [list[i] - corner[0], list[i + 1] - corner[1]];
            all.push({ layer, owner, box: [x0 + x, y0 + y, x1 + x, y1 + y] });
          }
        }
      }
    };
    const shapesIn = (name: string, isClosed: (name: string) => boolean = () => false) =>
      placeCells(gds, name, isClosed).placed.flatMap(({ name, cell, places, ...orientation }) =>
        [...(isClosed(name) ? [] : cell!.shapes)].flatMap(([key, { rects }]) =>
          [...rects.chunks()].flatMap((chunk) =>
            Array.from({ length: chunk.length / 4 }, (_, k) => k * 4).flatMap((k) =>
              places.flatMap((list) =>
                Array.from({ length: list.length / 2 }, (_, i) => {
                  const [x0, y0, x1, y1] = turnBox(orientation, chunk, k);
                  const [x, y] = [list[i * 2], list[i * 2 + 1]];
                  const box: Box = [x0 + x, y0 + y, x1 + x, y1 + y];
                  return { layer: keys.get(key)!, box };
                }),
              ),
            ),
          ),
        ),
      );
    const info = read.layout.library.cells.get(INVERTER)!;
    const inverter = tech.layers.flatMap((_, layer) =>
      rectsOn(read.layout.library, info, layer).map(({ x0, y0, x1, y1 }) => {
        const [x, y] = info.corner;
        return { layer, box: [x0 + x, y0 + y, x1 + x, y1 + y] as Box };
      }),
    );
    for (const cell of placed) {
      if (cell.name === INVERTER) add(INVERTER, cell, inverter);
      else if (cell.name === "block") add("block", cell, shapesIn("block"));
    }
    add(
      "top",
      { places: [new Int32Array(2)], mirrored: false, quarterTurns: 0 },
      shapesIn("top", (name) => name !== "top"),
    );
    byLayer = new Map(
      [...Map.groupBy(all, ({ layer }) => layer)].map(([layer, drawn]) => {
        const boxes = new Float64Array(drawn.length * 4);
        drawn.forEach(({ box }, i) => boxes.set(box, i * 4));
        return [layer, { drawn, boxes }];
      }),
    );
  });

  const enterDistance = ({ origin, direction }: SightLine, layer: number, box: Box) => {
    const { bottom, thickness } = tech.layers[layer];
    const low = [box[0], box[1], bottom / nmPerUnit];
    const high = [box[2], box[3], (bottom + thickness) / nmPerUnit];
    const ends = [0, 1, 2].map((i) =>
      [low, high].map((side) => (side[i] - origin[i]) / direction[i]).sort((a, b) => a - b),
    );
    const near = Math.max(...ends.map(([near]) => near));
    return near <= Math.min(...ends.map(([, far]) => far)) && near > 0 ? near : Infinity;
  };
  const closest = (line: SightLine, hidden: ReadonlySet<number>) => {
    let best: { distance: number; drawn: Drawn } | null = null;
    for (const [layer, { drawn, boxes }] of byLayer) {
      if (hidden.has(layer)) continue;
      const { bottom, thickness } = tech.layers[layer];
      const [a, b] = [bottom, bottom + thickness]
        .map((nm) => (nm / nmPerUnit - line.origin[2]) / line.direction[2])
        .sort((a, b) => a - b);
      // What the line passes over at the height of the layer.
      const at = [a, b].flatMap((t) => [0, 1].map((i) => line.origin[i] + t * line.direction[i]));
      const [x0, x1] = [Math.min(at[0], at[2]), Math.max(at[0], at[2])];
      const [y0, y1] = [Math.min(at[1], at[3]), Math.max(at[1], at[3])];
      for (let i = 0; i < drawn.length; i++) {
        const k = i * 4;
        if (boxes[k] > x1 || boxes[k + 2] < x0 || boxes[k + 1] > y1 || boxes[k + 3] < y0) continue;
        const distance = enterDistance(line, layer, drawn[i].box);
        if (distance < (best?.distance ?? Infinity)) best = { distance, drawn: drawn[i] };
      }
    }
    return best;
  };
  const areaOf = (boxes: Box[]) =>
    toRects({ shapes: boxes.map(([x0, y0, x1, y1]) => [x0, y0, x1, y0, x1, y1, x0, y1]) })
      .map(({ x0, y0, x1, y1 }) => (x1 - x0) * (y1 - y0))
      .reduce((sum, area) => sum + area, 0);
  /** Everything of the same owner that is connected to a shape on its layer. */
  const wholeOf = ({ layer, owner, box }: Drawn) => {
    const others = new Set(byLayer.get(layer)!.drawn.filter((other) => other.owner === owner));
    const boxes = [box];
    for (const [x0, y0, x1, y1] of boxes) {
      for (const other of others) {
        const [a, b, c, d] = other.box;
        const [width, height] = [
          Math.min(x1, c) - Math.max(x0, a),
          Math.min(y1, d) - Math.max(y0, b),
        ];
        if (width < 0 || height < 0 || width + height === 0) continue;
        others.delete(other);
        boxes.push(other.box);
      }
    }
    return boxes;
  };

  /** Compares lines from random places. `slope` is how far they go sideways, compared to down. */
  const compare = (count: number, area: Box, slope: number, hidden = show) => {
    const kinds = new Set<string>();
    for (let i = 0; i < count; i++) {
      const isUp = i % 4 === 3;
      const [x, y] = [random(area[2] - area[0]) + area[0], random(area[3] - area[1]) + area[1]];
      const [dx, dy] = [0, 1].map(() => ((random(2001) - 1000) / 1000) * slope);
      const line: SightLine = {
        origin: [x + 0.37 - corner[0], y + 0.41 - corner[1], isUp ? -10 : 5000],
        direction: [dx, dy, isUp ? 1 : -1],
      };
      const expected = closest(line, hidden);
      const found = finder.findOn(line, hidden);
      if (!expected || !found) {
        expect(found).toBe(expected);
        continue;
      }
      const distances = found.boxes.map((box) => enterDistance(line, found.layer, box));
      expect(Math.min(...distances)).toBeCloseTo(expected.distance, 6);
      expect(found.layer).toBe(expected.drawn.layer);
      const kind = found.cell ?? (found.blocks.length > 0 ? "block" : "top");
      expect(expected.drawn.owner.startsWith(kind)).toBe(true);
      if (i % 8 === 0) expect(areaOf(found.boxes)).toBe(areaOf(wholeOf(expected.drawn)));
      kinds.add(`${kind} ${tech.layers[found.layer].name}`);
    }
    return [...kinds].sort();
  };

  test("finds the same shapes as looking at each of them", () => {
    const kinds = compare(400, [-160_000, -160_000, 1_120_000, 1_120_000], 3);
    expect(kinds).toEqual(["block M3", "block M4", "block M5", "top M6", "top M7"]);
  });

  test("finds them in tiles with bins of any width", () => {
    const place = stored.layout.loose.findIndex(({ layer }) => layer === layerOf("M6"));
    const kinds = [...stored.loose[place].tiles.values()].map(({ bins }) => bins.join());
    expect(new Set(kinds).size).toBeGreaterThan(1);
    expect(compare(100, CROWD, 0.5)).toContain("top M6");
    // Long shapes that go from there to other tiles.
    compare(400, [300_000, 300_000, 760_000, 760_000], 1);
  });

  test("finds single vias of those that repeat", () => {
    const hidden = new Set(["M3", "M4", "M5", "M6", "M7"].map(layerOf));
    const kinds = compare(100, [-160_000, -160_000, 1_120_000, 1_120_000], 20, hidden);
    expect(kinds).toContain("block V4");
  });

  test("follows lines that are almost level", () => {
    const kinds = compare(60, [-160_000, -160_000, 1_120_000, 1_120_000], 200);
    expect(kinds.length).toBeGreaterThan(3);
  });

  test("finds the shapes of standard cells", () => {
    const kinds = compare(160, [-320_000, 0, -307_000, 10_800], 1);
    expect(kinds).toContain(`${INVERTER} M1`);
    expect(kinds).toContain(`${INVERTER} Gate`);
  });

  test("tells which block it is, but not for what lies over it", () => {
    const down = (x: number, y: number): SightLine => ({
      origin: [x - corner[0], y - corner[1], 5000],
      direction: [0, 0, -1],
    });
    const above = new Set(["M6", "M7"].map(layerOf));
    // The second one is turned to the left, so it reaches from its origin to the upper left.
    const found = finder.findOn(down(SPACING - 1536 * 50 - 60, 1536 * 50 + 60), above);
    expect(found).toMatchObject({ blocks: ["block"], instance: "u_1", cell: null });
    const over = all.filter(({ owner, layer }) => owner.startsWith("top") && above.has(layer));
    const [x, y] = [0, 1].map((i) => (over[0].box[i] + over[0].box[i + 2]) / 2 + corner[i]);
    expect(finder.findOn(down(x, y), show)!.blocks).toEqual([]);
  });
});

describe("names", () => {
  // A chip that has two cores, with the same wires, vias and cells in both.
  const wire = (layer: number, name: string, box: Box) => named(name, rect(layer, ...box));
  const core = [
    wire(20, "a", [0, 144, 4000, 216]),
    wire(20, "b", [0, 288, 4000, 360]),
    // A bend that takes two boxes.
    wire(30, "bent", [6000, 0, 6500, 100]),
    rect(30, 6400, 100, 6500, 900),
    // Between M2 and M3, on both ends.
    ...[rect(25, 100, 144, 172, 216), rect(30, 100, 0, 172, 1200)],
    named("u_a", reference(INVERTER, 0, 0)),
    named("FILLER_1", reference(INVERTER, 648, 0)),
    named("u_b", reference(INVERTER, 1944, 1080, { mirrored: true, angle: 180 })),
  ];
  const chip = {
    core,
    chip: [
      named("left", reference("core", 0, 0)),
      named("right", reference("core", 50_000 * 216, 2 * 1080, { mirrored: true })),
      wire(70, "vdd", [0, 0, 400, 4000]),
    ],
  };
  const { finder, layout } = finderOf(load(chip));
  const hide = (...names: string[]) => new Set(names.map(layerOf));
  const at = (x: number, y: number, hidden = show, tool?: Tool) =>
    finder.findOn(
      { origin: [x - layout.origin[0], y - layout.origin[1], 9000], direction: [0, 0, -1] },
      hidden,
      tool,
    );
  test("come with those of the cells around them", () => {
    expect(at(1000, 180)).toMatchObject({ net: { name: "left/a" }, cell: null, instance: null });
    expect(at(1000, 324)).toMatchObject({ net: { name: "left/b" } });
    const [x, y] = [50_000 * 216, 2 * 1080];
    // It is mirrored upside down.
    expect(at(x + 1000, y - 180)).toMatchObject({ net: { name: "right/a" } });
    expect(at(200, 3000)).toMatchObject({ net: { name: "vdd" }, layer: layerOf("M7") });
    const cell = at(x + 1296 + 324, y - 1620, hide("M2", "M3", "M7"));
    expect(cell).toMatchObject({ cell: INVERTER, instance: "right/u_b" });
  });

  test("of vias are those of what they connect", () => {
    const hidden = hide("M3", "M7");
    expect(at(136, 180, hidden)).toMatchObject({ layer: layerOf("V2"), net: { name: "left/a" } });
  });

  test("belong to all parts of a shape", () => {
    const bent = at(6450, 800)!;
    expect(bent).toMatchObject({ layer: layerOf("M3"), net: { name: "left/bent" } });
    expect(bent.boxes).toHaveLength(2);
  });

  test("are those of cells below other shapes, if cells are asked for", () => {
    const [x, y] = [50_000 * 216, 2 * 1080];
    expect(at(136, 180)!.cell).toBeNull();
    for (const [place, instance, corner] of [
      [[136, 180], "left/u_a", [0, 0]],
      [[x + 1296 + 324, y - 1620], "right/u_b", [x + 1296, y - 2160]],
    ] as const) {
      const found = at(place[0], place[1], show, "cell")!;
      expect(found).toMatchObject({ cell: INVERTER, instance, net: null });
      const [left, bottom] = [0, 1].map((axis) => corner[axis] - layout.origin[axis]);
      const { space, boxes } = found.wholeCell!;
      expect(space).toEqual([left, bottom, left + 648, bottom + 1080]);
      // All of its layers, also those that weren't hit.
      const { boxCount, layers } = layout.library.cells.get(INVERTER)!;
      expect([...boxes.values()].flat()).toHaveLength(boxCount);
      expect(new Set(boxes.keys())).toEqual(layers);
      expect(boxes.get(found.layer)).toContainEqual(found.boxes[0]);
      expect(groupOf(found)).toBe(boxes);
    }
    // Hidden layers are never hit, and there are no cells everywhere.
    const gate = at(136, 180, hide("M1", "V0", "LISD", "LIG"), "cell")!;
    expect(["M1", "V0", "LISD", "LIG"].map(layerOf)).not.toContain(gate.layer);
    expect(at(200, 3000, show, "cell")).toBeNull();
  });

  test("tells what is highlighted together", () => {
    const [a, b] = [at(1000, 180)!, at(1000, 324)!];
    expect(isSameGroup(a, b)).toBe(false);
    // The latest net was another one, so this one is searched again, from another place.
    const again = at(3500, 180)!;
    expect(again.net).not.toBe(a.net);
    expect(isSameGroup(a, again)).toBe(true);
    // The via and the metal above it are on the same net.
    const wire = at(136, 1000, hide("M7"))!;
    expect(wire.layer).toBe(layerOf("M3"));
    expect(isSameGroup(wire, at(3000, 180)!)).toBe(true);
    expect(groupOf(wire).size).toBeGreaterThan(2);

    const cell = at(136, 180, show, "cell")!;
    expect(isSameGroup(cell, at(500, 700, show, "cell")!)).toBe(true);
    expect(isSameGroup(cell, at(648 + 324, 700, show, "cell")!)).toBe(false);
    expect(isSameGroup(cell, at(136, 700, hide("M2", "M3"))!)).toBe(false);
  });

  test("tells a shape from its net", () => {
    const shape = at(1000, 180, show, "shape")!;
    const net = at(1000, 180)!;
    expect(shape).toMatchObject({ tool: "shape", net: null, wholeCell: null });
    expect(shape.boxes).toEqual(net.boxes);
    expect([...groupOf(shape)]).toEqual([[shape.layer, shape.boxes]]);
    expect(groupOf(net).size).toBeGreaterThan(1);
    expect(isSameGroup(shape, net)).toBe(false);
    expect(isSameGroup(shape, at(3000, 180, show, "shape")!)).toBe(true);
    expect(isSameGroup(shape, at(1000, 324, show, "shape")!)).toBe(false);
    // It stays one when there is more to tell.
    expect(finder.update(shape, "names")).toMatchObject({ tool: "shape", net: null });
  });
  test("are missing for cells that only fill gaps, and in files without names", () => {
    const hidden = hide("M2", "M3", "M7");
    expect(at(324, 540, hidden)).toMatchObject({ instance: "left/u_a" });
    expect(at(648 + 324, 540, hidden)).toMatchObject({ cell: INVERTER, instance: null });
    const { finder, layout } = finderOf(load({ top: [rect(20, 0, 144, 4000, 216)] }));
    expect(layout.names).toBeNull();
    const line: SightLine = { origin: [2000, 180, 9000], direction: [0, 0, -1] };
    const [box] = finder.findOn(line, show)!.boxes;
    expect(box).toEqual([0, 144, 4000, 216]);
    expect(finder.findOn({ ...line, origin: [2000, 500, 9000] }, show)).toBeNull();
  });
});

test("finds standard cells in repeated blocks that are turned, and those off the rows", () => {
  const wires = Array.from({ length: 10_201 }, (_, i) => {
    const [x, y] = [(i % 101) * 1536, Math.floor(i / 101) * 1536];
    return rect(40, x, y + 4048, x + 1000, y + 4144);
  });
  // Two inverters side by side, one of them mirrored, and one that isn't in line with them.
  const pair = [
    named("u_a", reference(INVERTER, 100, 50)),
    named("u_b", reference(INVERTER, 100 + 2 * 648, 50, { mirrored: true, angle: 180 })),
    named("u_c", reference(INVERTER, 9000, 70, { angle: 90 })),
  ];
  const spacing = 400_000;
  const places = ORIENTATIONS.concat(ORIENTATIONS).map((orientation, i) => {
    return { ...orientation, x: (i % 4) * spacing, y: Math.floor(i / 4) * spacing };
  });
  const top = [
    ...places.map(({ x, y, ...turned }, i) => named(`u_${i}`, reference("block", x, y, turned))),
    ...Array.from({ length: 40 }, (_, i) => reference(INVERTER, i * 648, -300 * 1080)),
    named("alone", reference(INVERTER, 5000, -290 * 1080 + 7, { angle: 90 })),
  ];
  const { finder, layout } = finderOf(load({ block: [...wires, ...pair], top }));
  expect(layout.macros.map(({ name }) => name)).toEqual(["block"]);
  expect(layout).toMatchObject({ cellCount: 40 + 2 * 16, flatCellCount: 16 + 1 });

  const kind = layout.library.cells.get(INVERTER)!;
  const own = [...kind.layers].map((layer) => {
    const boxes = rectsOn(layout.library, kind, layer);
    return [layer, boxes.map(({ x0, y0, x1, y1 }): Box => [x0, y0, x1, y1])] as const;
  });
  /** Turns a box and moves it, first by where the cell is, and then by where the block is. */
  const [left, bottom] = kind.corner;
  const fromCell = ([x0, y0, x1, y1]: Box): Box => [x0 + left, y0 + bottom, x1 + left, y1 + bottom];
  const turned = (
    place: { mirrored?: boolean; angle?: number; x: number; y: number },
    box: Box,
  ) => {
    const { mirrored = false, angle = 0, x, y } = place;
    const [x0, y0, x1, y1] = turnBox({ mirrored, quarterTurns: angle / 90 }, box, 0);
    return [x0 + x, y0 + y, x1 + x, y1 + y] as Box;
  };
  const inFile = (box: Box) => turned({ x: -layout.origin[0], y: -layout.origin[1] }, box);
  const check = (place: (box: Box) => Box, instance: string, blocks: string[]) => {
    const space = inFile(place(fromCell([0, 0, ...kind.space])));
    const [x, y] = [0, 1].map((axis) => (space[axis] + space[axis + 2]) / 2 + 1);
    const line: SightLine = { origin: [x, y, 99_999], direction: [0, 0, -1] };
    const found = finder.findOn(line, show, "cell")!;
    expect(found).toMatchObject({ cell: INVERTER, instance, blocks, wholeCell: { space } });
    for (const [layer, boxes] of own) {
      const expected = boxes.map((box) => inFile(place(fromCell(box))));
      expect(found.wholeCell!.boxes.get(layer)).toEqual(expected);
    }
    return found;
  };
  const inBlock = [
    { x: 100, y: 50 },
    { mirrored: true, angle: 180, x: 1396, y: 50 },
    { angle: 90, x: 9000, y: 70 },
  ];
  const cells = places.map((block, i) => {
    const found = inBlock.map((own, k) =>
      check((box) => turned(block, turned(own, box)), `u_${i}/u_${"abc"[k]}`, ["block"]),
    );
    expect(isSameGroup(found[0], found[1])).toBe(false);
    return found;
  });
  const numbers = cells.flat().map(({ wholeCell }) => wholeCell!.index);
  expect(new Set(numbers).size).toBe(places.length * 3);
  check((box) => turned({ angle: 90, x: 5000, y: -290 * 1080 + 7 }, box), "alone", []);
  // Other tools see shapes of those off the rows as if they were outside of cells, but nets know where
  // they end.
  const m1 = own.find(([layer]) => layer === layerOf("M1"))![1];
  const flat = [0, 2].flatMap((k) => places.map((block, i) => ({ block, i, k })));
  for (const { block, i, k } of flat) {
    for (const box of m1) {
      const [x0, y0, x1, y1] = inFile(turned(block, turned(inBlock[k], fromCell(box))));
      const origin: SightLine["origin"] = [(x0 + x1) / 2, (y0 + y1) / 2, 99_999];
      const found = finder.findOn({ origin, direction: [0, 0, -1] }, show)!;
      expect(found).toMatchObject({ layer: layerOf("M1"), cell: k === 0 ? INVERTER : null });
      // In rows, some of these boxes are rails.
      if (k > 0) expect(found.net!.size).toBe("whole");
      const ends = found.net!.ends.map(({ cell }) => cell.index);
      expect(ends).toContain(cells[i][k].wholeCell!.index);
      expect(found.net!.cellCount).toBe(new Set(ends).size);
    }
  }
});
