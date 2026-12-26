import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

import { PDKS } from ".";
import { parseTech, PIN_ROLES, roleOf, tracksOf } from "./tech";

const [asap7, sg13g2] = PDKS.map(({ tech }) => tech);
const layerOf = (tech: typeof asap7, name: string) => {
  const layer = tech.layers.find((candidate) => candidate.name === name);
  if (!layer) throw new Error(`No layer ${name}`);
  return layer;
};

describe("parseTech", () => {
  const layer = {
    name: "M1",
    gds: [19, 0],
    bottom: 0,
    thickness: 36,
    color: "#39bfff",
    material: "metal",
    source: "test",
  };
  const tech = {
    format: 1,
    name: "Test",
    version: "1",
    license: "MIT",
    site: { width: 54, height: 270 },
    boundary: [100, 0],
    layers: [layer],
  };

  test("accepts a valid file", () => {
    expect(parseTech(tech)).toEqual(tech);
  });

  test.each([
    ["a missing height", { bottom: undefined }, 'Layer "M1": bottom must be a number'],
    ["a flat layer", { thickness: 0 }, 'Layer "M1": thickness must be positive'],
    ["a bad color", { color: "blue" }, 'Layer "M1": color must look like #39bfff'],
    ["a bad GDS layer", { gds: [19] }, 'Layer "M1": gds must be [layer, datatype]'],
    ["a bad fill layer", { fill: 7 }, 'Layer "M1": fill must be [layer, datatype]'],
    ["a misspelled field", { cutby: {} }, 'Layer "M1": unknown field "cutby"'],
    ["a bad rule", { cutBy: { gds: 7 } }, 'Layer "M1", cutBy: gds must be [layer, datatype]'],
  ])("names the layer when there is %s", (_, change, message) => {
    expect(() => parseTech({ ...tech, layers: [{ ...layer, ...change }] })).toThrow(message);
  });

  test("rejects a missing or flat site", () => {
    expect(() => parseTech({ ...tech, site: undefined })).toThrow("site must be an object");
    expect(() => parseTech({ ...tech, site: { width: 0, height: 1 } })).toThrow(
      "Tech file, site: width must be positive",
    );
  });

  const tracks = { direction: "vertical", width: 18, period: 36, offsets: [9], source: "test" };

  test("gives vias the tracks of the metal above", () => {
    const via = { ...layer, name: "V0", tracks: { of: "M1", width: 14, source: "test" } };
    const parsed = parseTech({ ...tech, layers: [via, { ...layer, tracks }] });
    expect(tracksOf(parsed, parsed.layers[0])).toEqual({ ...tracks, width: 14 });
    expect(tracksOf(parsed, parsed.layers[1])).toEqual(tracks);
    expect(() => parseTech({ ...tech, layers: [via, layer] })).toThrow(
      'Layer "V0", tracks: of must name a layer with its own tracks',
    );
  });

  test.each([
    ["direction", "up", "direction must be horizontal or vertical"],
    ["width", 0, "width must be positive"],
    ["offsets", [], "offsets must be 1 to 16 ascending positions"],
    ["offsets", [9, 36], "offsets must be 1 to 16 ascending positions"],
    ["offsets", [9, 3], "offsets must be 1 to 16 ascending positions"],
  ])("rejects tracks with a wrong %s", (key, value, message) => {
    const layers = [{ ...layer, tracks: { ...tracks, [key]: value } }];
    expect(() => parseTech({ ...tech, layers })).toThrow(`Layer "M1", tracks: ${message}`);
  });

  test("knows what pins do, also where a cell is an exception", () => {
    const pins = {
      ...{ output: ["Q"], input: ["D"], clock: ["CLK", "GATE"], reset: ["R"], source: "test" },
      exceptions: { gater: { GATE: "input" } },
    };
    const valid = parseTech({ ...tech, pins });
    const roles = ["Q", "CLK", "GATE", "R", "VDD"].map((pin) => roleOf(valid, "latch", pin));
    expect(roles).toEqual(["output", "clock", "clock", "reset", null]);
    expect(roleOf(valid, "gater", "GATE")).toBe("input");
    expect(roleOf(parseTech(tech), "latch", "Q")).toBeNull();
    const twice = { ...pins, reset: ["D"] };
    expect(() => parseTech({ ...tech, pins: twice })).toThrow('pins: "D" is listed twice');
    const wrong = { ...pins, exceptions: { gater: { GATE: "enable" } } };
    expect(() => parseTech({ ...tech, pins: wrong })).toThrow("gater: GATE must be one of output");
  });

  test("rejects duplicate layers", () => {
    expect(() => parseTech({ ...tech, layers: [layer, layer] })).toThrow("defined twice");
  });
});

test("ASAP7 layers from V0 up are stacked without gaps", () => {
  const stack = asap7.layers.slice(asap7.layers.findIndex(({ name }) => name === "V0"));
  expect(stack).toHaveLength(18);
  let height = layerOf(asap7, "LISD").bottom + layerOf(asap7, "LISD").thickness;
  for (const { name, bottom, thickness } of stack) {
    expect(bottom, name).toBeCloseTo(height, 6);
    height = bottom + thickness;
  }
});

// These compare the tech files with the PDKs themselves, on machines that have them.

const ASAP7_NETLISTS = join(
  process.env.ASAP7_ROOT ?? join(homedir(), "asap7"),
  "asap7sc7p5t_28/CDL/xAct3D_extracted/asap7sc7p5t_28_R.sp",
);
test.skipIf(!existsSync(ASAP7_NETLISTS))("ASAP7 heights match the extracted netlists", () => {
  const netlists = readFileSync(ASAP7_NETLISTS, "utf8").replaceAll("\n+", " ");
  const counts = new Map<string, Map<number, number>>();
  for (const [, layer, meters] of netlists.matchAll(/\$layer=(\S+)\s+\$thickness=(\S+)/g)) {
    const nm = Number((Number(meters) * 1e9).toFixed(1));
    const byThickness = counts.get(layer) ?? new Map<number, number>();
    counts.set(layer, byThickness.set(nm, (byThickness.get(nm) ?? 0) + 1));
  }
  // Where layers overlap, the extraction reports combined values. Use the common one.
  const usual = (layer: string) =>
    [...(counts.get(layer) ?? [])].sort((a, b) => b[1] - a[1])[0]?.[0];
  expect(usual("Gate_1")).toBe(layerOf(asap7, "Gate").thickness);
  for (const name of ["LIG", "LISD", "M1", "M2"]) {
    expect(usual(name), name).toBe(layerOf(asap7, name).thickness);
  }
});

const SG13G2_STACK = join(
  process.env.SG13G2_ROOT ?? join(homedir(), "IHP-Open-PDK/ihp-sg13g2"),
  "libs.tech/palace/workflow/SG13G2_100um.xml",
);
test.skipIf(!existsSync(SG13G2_STACK))("SG13G2 heights match the simulation stack", () => {
  const xml = readFileSync(SG13G2_STACK, "utf8");
  const attribute = (tag: string, key: string) => tag.match(`${key}="([^"]*)"`)?.[1];
  const compared = [...xml.matchAll(/<Layer Name=[^>]*>/g)].flatMap(([tag]) => {
    const gds = Number(attribute(tag, "Layer"));
    const layer = sg13g2.layers.find((candidate) => candidate.gds[0] === gds);
    if (!layer) return [];
    const top = layer.bottom + layer.thickness;
    expect(Math.abs(Number(attribute(tag, "Zmin")) * 1000 - layer.bottom)).toBeLessThan(1);
    expect(Math.abs(Number(attribute(tag, "Zmax")) * 1000 - top)).toBeLessThan(1);
    return [layer.name];
  });
  // The simulation has no polysilicon.
  expect(compared).toHaveLength(sg13g2.layers.length - 1);
});

const SG13G2_LAYERS = join(
  process.env.SG13G2_ROOT ?? join(homedir(), "IHP-Open-PDK/ihp-sg13g2"),
  "libs.tech/klayout/tech/sg13g2.lyp",
);
test.skipIf(!existsSync(SG13G2_LAYERS))("SG13G2 fill layers match the PDK", () => {
  const list = readFileSync(SG13G2_LAYERS, "utf8");
  const published = [...list.matchAll(/<name>(\w+)\.filler<\/name>\s*<source>(\d+)\/(\d+)/g)];
  const fill = new Map(published.map(([, name, ...gds]) => [name, gds.map(Number)]));
  expect(fill.size).toBeGreaterThan(8);
  for (const layer of sg13g2.layers) expect(layer.fill, layer.name).toEqual(fill.get(layer.name));
});

const read = (file: string) => readFileSync(file, "utf8");
/** The direction, pitch and width of every layer in a LEF file, in nm. */
function lefLayers(file: string) {
  const layers = new Map<string, { type?: string; direction?: string; width: number }>();
  for (const [, name, body] of read(file).matchAll(/^LAYER (\S+)\s*\n([\s\S]*?)^END \1\s*$/gm)) {
    const field = (key: string) => body.match(new RegExp(`^\\s*${key}\\s+([^;]+?)\\s*;`, "m"))?.[1];
    const width = Math.round(Number(field("WIDTH")) * 1e6) / 1e3;
    layers.set(name, { type: field("TYPE"), direction: field("DIRECTION")?.toLowerCase(), width });
  }
  return layers;
}

const ASAP7_LEF = join(
  process.env.ASAP7_ROOT ?? join(homedir(), "asap7"),
  "asap7sc7p5t_28/techlef_misc/asap7_tech_1x_201209.lef",
);
const SG13G2_LEF = join(
  process.env.SG13G2_ROOT ?? join(homedir(), "IHP-Open-PDK/ihp-sg13g2"),
  "libs.ref/sg13g2_stdcell/lef/sg13g2_tech.lef",
);
test.skipIf(!existsSync(ASAP7_LEF) || !existsSync(SG13G2_LEF)).each([
  ["ASAP7", asap7, ASAP7_LEF],
  ["SG13G2", sg13g2, SG13G2_LEF],
] as const)("%s tracks have the directions and widths of the PDK", (_, tech, file) => {
  const published = lefLayers(file);
  const compared: string[] = [];
  for (const layer of tech.layers) {
    if (!layer.tracks || "of" in layer.tracks) continue;
    const { direction, width } = published.get(layer.name)!;
    expect([layer.name, direction, width]).toEqual([
      ...[layer.name, layer.tracks.direction, layer.tracks.width],
    ]);
    compared.push(layer.name);
  }
  expect(compared.length).toBeGreaterThan(5);
});

const ASAP7_CELLS = join(
  process.env.ASAP7_ROOT ?? join(homedir(), "asap7"),
  "asap7sc7p5t_28/LEF/asap7sc7p5t_28_R_1x_220121a.lef",
);
const ASAP7_LIB = join(
  process.env.ORFS_ROOT ?? join(homedir(), "work/tools/ORFS"),
  "flow/platforms/asap7/lib/NLDM/asap7sc7p5t_SEQ_RVT_TT_nldm_220123.lib",
);
const SG13G2_CELLS = join(SG13G2_LEF, "../sg13g2_stdcell.lef");
const SG13G2_LIB = join(SG13G2_LEF, "../../lib/sg13g2_stdcell_typ_1p20V_25C.lib");

/** The pins of each cell in a LEF file, apart from those of power. */
function lefPins(file: string) {
  const pins: { cell: string; pin: string; direction: string; isClock: boolean }[] = [];
  for (const [, cell, body] of read(file).matchAll(/^MACRO (\S+)\s*\n([\s\S]*?)^END \1\s*$/gm)) {
    for (const [, pin, own] of body.matchAll(/^\s*PIN (\S+)\s*\n([\s\S]*?)^\s*END \1\s*$/gm)) {
      const field = (key: string) => own.match(new RegExp(`^\\s*${key}\\s+(\\w+)`, "m"))?.[1];
      const use = field("USE") ?? "SIGNAL";
      if (use === "POWER" || use === "GROUND") continue;
      pins.push({ cell, pin, direction: field("DIRECTION")!, isClock: use === "CLOCK" });
    }
  }
  return pins;
}

/** Which pins are clocks or resets in a Liberty file, as `cell/pin`. */
function libertyPins(file: string) {
  const [clocks, resets] = [new Set<string>(), new Set<string>()];
  let [cell, pin] = ["", ""];
  for (const line of read(file).split("\n")) {
    cell = line.match(/^\s*cell\s*\(\s*"?(\w+)/)?.[1] ?? cell;
    pin = line.match(/^\s*pin\s*\(\s*"?(\w+)/)?.[1] ?? pin;
    if (/^\s*clock\s*:\s*"?true/.test(line)) clocks.add(`${cell}/${pin}`);
    const reset = line.match(/^\s*(?:clear|preset)\s*:\s*"\W*(\w+)\W*"/)?.[1];
    if (reset) resets.add(`${cell}/${reset}`);
  }
  return { clocks, resets };
}

test.skipIf(![ASAP7_CELLS, ASAP7_LIB, SG13G2_CELLS, SG13G2_LIB].every(existsSync)).each([
  ["ASAP7", asap7, ASAP7_CELLS, ASAP7_LIB, 1100],
  ["SG13G2", sg13g2, SG13G2_CELLS, SG13G2_LIB, 280],
] as const)("%s pins do what the PDK says", (_, tech, lef, liberty, least) => {
  const { clocks, resets } = libertyPins(liberty);
  expect(Math.min(clocks.size, resets.size)).toBeGreaterThan(1);
  const pins = lefPins(lef);
  expect(pins.length).toBeGreaterThan(least);
  const wrong = pins.filter(({ cell, pin, direction, isClock }) => {
    const name = `${cell}/${pin}`;
    const role = roleOf(tech, cell, pin);
    // Neither an output nor an input, like the pin of a cell that keeps the level of a wire.
    if (direction === "INOUT") return role !== null;
    if (direction === "OUTPUT") return role !== "output";
    if (resets.has(name)) return role !== "reset";
    if (isClock || clocks.has(name)) return role !== "clock";
    return role !== "input";
  });
  expect(wrong).toEqual([]);
  // Nothing is listed that no cell has.
  const used = new Set(pins.map(({ pin }) => pin));
  const listed = PIN_ROLES.flatMap((role) => tech.pins![role]);
  expect(listed.filter((pin) => !used.has(pin))).toEqual([]);
});
