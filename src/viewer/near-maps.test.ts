import { expect, test } from "vitest";

import type { CoveragePlan } from "./coverage";
import type { LayerGrid } from "./loose-layers";
import { NearMaps, planNearMaps } from "./near-maps";

const tracks = {} as LayerGrid["tracks"];
const plan = (squareBits: number): CoveragePlan => ({
  ...{ squareBits, corner: [0, 0], width: 4, height: 4 },
});

test("squares get finer from those of the whole layout down to those that narrow metal needs", () => {
  const loose = [
    { layer: 0, binBits: 8, tracks: null },
    { layer: 1, binBits: 11, tracks },
    { layer: 2, binBits: 10, tracks },
  ];
  // Fins are narrower, but have no tracks.
  expect(planNearMaps(loose, [0, 1, 2], plan(9))).toEqual({
    ...{ squareBits: 5, levels: 5 },
  });
  // Only layers that have a map count.
  expect(planNearMaps(loose, [0, 1], plan(9)).squareBits).toBe(6);
  expect(planNearMaps(loose, [0], plan(9)).squareBits).toBe(3);
  expect(planNearMaps(loose, [], plan(9)).levels).toBe(0);
  // In a small layout, the maps of all of it can be as fine.
  expect(planNearMaps(loose, [1], plan(6))).toEqual({
    ...{ squareBits: 6, levels: 1 },
  });
});

test("larger images get room for more blocks", () => {
  // Views from a flat angle need so many at most.
  const needed: [number, number, number][] = [
    [960, 540, 467],
    [1952, 1080, 1651],
    [3840, 2160, 6031],
  ];
  for (const [width, height, count] of needed) {
    const room = NearMaps.acrossFor(width, height) ** 2;
    expect(room).toBeGreaterThan(count);
    expect(room).toBeLessThan(count * 1.6);
  }
  expect(NearMaps.acrossFor(1, 1)).toBe(8);
});
