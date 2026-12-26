import { expect, test } from "vitest";

import type { StoredMap } from "./coverage";
import { placeMaps, runsOf, type MappedLayer } from "./map-textures";

const mapped = (place: number): MappedLayer => ({
  ...{ place, layer: {} as MappedLayer["layer"], isNet: false },
  map: { coarser: [] } as unknown as StoredMap,
});

test("maps stay where they are in the texture, and new ones take what is free", () => {
  const [a, b, c, d, e] = [0, 1, 2, 3, 4].map(mapped);
  const first = placeMaps([], [a, b, c]);
  expect(first).toEqual({ places: [a, b, c], added: [0, 1, 2] });
  // Hiding a layer copies nothing.
  const without = placeMaps(first.places, [a, c]);
  expect(without).toEqual({ places: [a, null, c], added: [] });
  // Two vias whose metal is hidden need more room than that metal.
  const vias = placeMaps(first.places, [a, d, c, e]);
  expect(vias.places.map((own) => own?.place)).toEqual([0, 3, 2, 4]);
  expect(vias.added).toEqual([1, 3]);
  expect(placeMaps(vias.places, [a, b, c]).places.map((own) => own?.place)).toEqual([
    ...[0, 1, 2],
    undefined,
  ]);
});

test("another map of the same layer is a new one", () => {
  const before = mapped(0);
  expect(placeMaps([before], [mapped(0)]).added).toEqual([0]);
});

test("numbers that follow each other are copied at once", () => {
  expect(runsOf([])).toEqual([]);
  expect(runsOf([0, 1, 2, 5, 7, 8])).toEqual([
    { first: 0, count: 3 },
    { first: 5, count: 1 },
    { first: 7, count: 2 },
  ]);
});
