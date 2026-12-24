import { describe, expect, test } from "vitest";

import { PDKS } from "@/pdk";
import type { Tracks } from "@/pdk/tech";

import { coveredEnds, planCoverage } from "./coverage";
import { LooseLayerBuilder } from "./loose-layers";

const [{ tech }, { tech: tallTech }] = PDKS;
const library = { tech, nmPerUnit: 0.25 };

const tracks: Tracks = { direction: "horizontal", width: 72, period: 144, offsets: [0] };
const origin = { x: 0, y: 0 };

/** A layer with a single wire, whose track number tells how far up it is. */
function layerWith(name: string, track: number, length: number, { layers } = tech) {
  const index = layers.findIndex((layer) => layer.name === name);
  const builder = new LooseLayerBuilder(index, tracks);
  builder.addWire(0, 0, length, false);
  builder.addWire(track, 0, length, false);
  return builder.finish(origin);
}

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

describe("planCoverage", () => {
  test("covers the largest layer with squares half as wide as a bin", () => {
    const loose = [layerWith("M2", 10, 1000), layerWith("M4", 600, 200_000)];
    // The wires reach over 390.6 x 168.8 squares.
    expect(loose[1].bins.bits).toBe(10);
    expect(planCoverage(loose, library, 0.5, 8192)).toEqual({
      ...{ layers: [0, 1], squareBits: 9, width: 512, height: 256 },
    });
  });

  test("leaves out flat vias, whatever is left", () => {
    const names = ["M2", "V2", "M3", "V3"];
    const loose = names.map((name) => layerWith(name, 1, 100));
    expect(planCoverage(loose, library, 0.5, 8192).layers).toEqual([0, 2]);
    expect(planCoverage([loose[1]], library, 0.5, 8192)).toMatchObject({ layers: [], width: 128 });
    expect(planCoverage([], library, 0.5, 8192)).toMatchObject({ layers: [], height: 128 });
  });

  test("maps vias that are taller than a square is wide", () => {
    const names = ["Metal1", "Via1", "TopVia1", "TopVia2", "TopMetal2"];
    const loose = names.map((name) => layerWith(name, 1, 100, tallTech));
    // Squares are 512 nm wide, and the vias are 540, 850 and 2800 nm tall. Then 1024 nm.
    const plan = (nmPerUnit: number) =>
      planCoverage(loose, { tech: tallTech, nmPerUnit }, 0.5, 8192).layers;
    expect(plan(1)).toEqual([0, 1, 2, 3, 4]);
    expect(plan(2)).toEqual([0, 3, 4]);
  });

  test("leaves out hidden layers, and maps vias that lose their metal", () => {
    const names = ["M2", "V2", "M3", "V3", "M4"];
    const loose = names.map((name) => layerWith(name, 1, 100));
    const plan = (...hidden: string[]) =>
      planCoverage(loose, library, 0.5, 8192, indicesOf(hidden)).layers.map((i) => names[i]);
    expect(plan()).toEqual(["M2", "M3", "M4"]);
    expect(plan("M4")).toEqual(["M2", "M3", "V3"]);
    expect(plan("M3")).toEqual(["M2", "V2", "V3", "M4"]);
    expect(plan("M3", "V2")).toEqual(["M2", "V3", "M4"]);
    expect(plan(...names)).toEqual([]);
  });

  test("uses wider squares for layouts that would take too much memory or space", () => {
    // 10 x 10 mm with 0.25 nm per unit.
    const loose = ["M2", "M3", "M4", "M5", "M6"].map((name) => layerWith(name, 277_777, 4e7));
    const plan = planCoverage(loose, library, 0.5, 8192);
    expect(plan).toMatchObject({ squareBits: 13, width: 4992, height: 4992 });
    expect((5 * plan.width * plan.height * 0.5 * 4) / 3).toBeLessThan(256e6);
    // The next finer version would take 4 times as much.
    expect((5 * plan.width * plan.height * 2 * 4) / 3).toBeGreaterThan(256e6);
    expect(planCoverage(loose, library, 0.5, 4096)).toMatchObject({ squareBits: 14, width: 2560 });
  });
});
