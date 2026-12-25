import { describe, expect, test } from "vitest";

import { PDKS } from "@/pdk";

import { coveredEnds, mappedLayers, planCoverage } from "./coverage";
import type { Extent } from "./loose-layers";

const [{ tech }, { tech: tallTech }] = PDKS;
const library = { tech, nmPerUnit: 0.25 };

const layersOf = (names: string[], binBits = 10, { layers } = tech) =>
  names.map((name) => ({ layer: layers.findIndex((layer) => layer.name === name), binBits }));

const indicesOf = (names: string[], { layers } = tech) =>
  new Set(names.map((name) => layers.findIndex((layer) => layer.name === name)));

test.each([tech, tallTech])("finds the metal on both ends of every via ($name)", (tech) => {
  const vias = [...tech.layers.keys()].filter((layer) => {
    const { tracks } = tech.layers[layer];
    return tracks && "of" in tracks;
  });
  expect(vias.length).toBeGreaterThan(5);
  for (const via of vias) expect(coveredEnds(tech, via, new Set())).toBe(3);
  const [v3, m3, m4] = [...indicesOf(["V3", "M3", "M4"])];
  if (tech.name !== "ASAP7") return;
  expect(coveredEnds(tech, v3, new Set([m4]))).toBe(2);
  expect(coveredEnds(tech, v3, new Set([m3]))).toBe(1);
  expect(coveredEnds(tech, m3, new Set())).toBe(0);
});

describe("mappedLayers", () => {
  const names = ["M2", "V2", "M3", "V3", "M4"];
  const mapped = (squareBits: number, ...hidden: string[]) =>
    mappedLayers(layersOf(names), library, squareBits, indicesOf(hidden)).map((i) => names[i]);

  test("leaves out flat vias, whatever is left", () => {
    expect(mapped(9)).toEqual(["M2", "M3", "M4"]);
    expect(mappedLayers(layersOf(["V2"]), library, 9, new Set())).toEqual([]);
  });

  test("has vias that are taller than a square is wide", () => {
    const names = ["Metal1", "Via1", "TopVia1", "TopVia2", "TopMetal2"];
    // The vias are 540, 850 and 2800 nm tall.
    const mapped = (squareBits: number) =>
      mappedLayers(
        layersOf(names, 10, tallTech),
        { tech: tallTech, nmPerUnit: 1 },
        squareBits,
        new Set(),
      );
    expect(mapped(9)).toEqual([0, 1, 2, 3, 4]);
    expect(mapped(10)).toEqual([0, 3, 4]);
  });

  test("leaves out hidden layers, and has vias that lose their metal", () => {
    expect(mapped(9, "M4")).toEqual(["M2", "M3", "V3"]);
    expect(mapped(9, "M3")).toEqual(["M2", "V2", "V3", "M4"]);
    expect(mapped(9, "M3", "V2")).toEqual(["M2", "V3", "M4"]);
    expect(mapped(9, ...names)).toEqual([]);
  });
});

describe("planCoverage", () => {
  const plan = (loose: ReturnType<typeof layersOf>, extent: Extent, largestSize = 8192) =>
    planCoverage(loose, extent, library, 0.5, largestSize);

  test("covers everything with squares half as wide as the smallest bin", () => {
    const loose = [...layersOf(["M2"], 10), ...layersOf(["M4"], 11), ...layersOf(["V2"], 9)];
    // Flat vias don't get a map, so their bins don't matter.
    expect(plan(loose, [0, 0, 200_000, 80_000])).toEqual({
      ...{ squareBits: 9, corner: [0, 0], width: 512, height: 256 },
    });
    expect(plan(layersOf(["V2"], 9), [0, 0, 1, 1])).toMatchObject({ squareBits: 8, width: 128 });
  });

  test("starts with a whole block of squares", () => {
    const { corner, width } = plan(layersOf(["M2"]), [-3000, 5000, 62_000, 6000]);
    // Blocks are 2048 units wide.
    expect(corner).toEqual([-4096, 4096]);
    // 65,000 units are 127 squares, but the first one starts 2 squares earlier.
    expect(width).toBe(256);
  });

  test("uses wider squares for layouts that would take too much memory or space", () => {
    // 10 x 10 mm with 0.25 nm per unit.
    const loose = layersOf(["M2", "M3", "M4", "M5", "M6"]);
    const extent: Extent = [0, 0, 4e7, 4e7];
    const { squareBits, width, height } = plan(loose, extent);
    expect({ squareBits, width, height }).toEqual({ squareBits: 13, width: 4992, height: 4992 });
    expect((5 * width * height * 0.5 * 4) / 3).toBeLessThan(256e6);
    // The next finer version would take 4 times as much.
    expect((5 * width * height * 2 * 4) / 3).toBeGreaterThan(256e6);
    expect(plan(loose, extent, 4096)).toMatchObject({ squareBits: 14, width: 2560 });
    expect(() => plan(loose, extent, 64)).toThrow("too large");
  });
});
