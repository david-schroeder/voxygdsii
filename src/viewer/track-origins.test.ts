import { describe, expect, test } from "vitest";

import type { Tracks } from "@/pdk/tech";

import { drawingOf, type Drawing } from "./drawings";
import { TILE_SIZE, tileTracks, TrackFinder } from "./loose-layers";
import { findOrigins } from "./track-origins";

const vertical: Tracks = { direction: "vertical", width: 4, period: 20, offsets: [2, 13] };
const horizontal: Tracks = { ...vertical, direction: "horizontal" };
const area = { x: 0, y: 0, columns: 2, rows: 2 };
const corner = { x: 0, y: 0 };

/** Wires on every track across the tiles, given where they are, and where the first track begins. */
function wiresIn(tracks: Tracks, tile: [number, number], origin: number, count: number): Drawing {
  const isUpright = tracks === vertical;
  const [along, across] = isUpright ? [tile[1], tile[0]] : tile;
  const places = Array.from({ length: count }, (_, i) => {
    const track = 10 + (i % 6000);
    const edge = Math.floor(track / 2) * 20 + (track % 2) * 11 + origin;
    const start = along * TILE_SIZE + 100 + Math.floor(i / 6000) * 100;
    const at = across * TILE_SIZE + edge;
    return isUpright ? [at, start] : [start, at];
  });
  const rect = isUpright ? [0, 0, 4, 50] : [0, 0, 50, 4];
  return { ...drawingOf([Int32Array.from(rect)]), places: [Int32Array.from(places.flat())] };
}

const find = (tracks: Tracks, drawings: Drawing[]) =>
  findOrigins(tileTracks(tracks, corner, null), drawings, corner, area);

describe.each([vertical, horizontal])("origins of $direction tracks", (tracks) => {
  test("are where the PDK has them if most wires are there", () => {
    const usual = wiresIn(tracks, [0, 0], 0, 60_000);
    expect(find(tracks, [usual])).toEqual({ list: [0], ofTile: null });
    // A few others aren't worth it.
    const few = wiresIn(tracks, [1, 0], 5, 200);
    expect(find(tracks, [usual, few])).toEqual({ list: [0], ofTile: null });
    expect(find(tracks, [])).toEqual({ list: [0], ofTile: null });
  });

  test("can be others in some tiles", () => {
    // Tiles don't begin at a multiple of the period.
    const [first, second] = [0, 7].map((at, i) => (i * TILE_SIZE + at) % 20);
    const parts = [wiresIn(tracks, [0, 0], 0, 60_000), wiresIn(tracks, [1, 1], 7, 60_000)];
    const { list, ofTile } = find(tracks, parts);
    expect(list.toSorted()).toEqual([first, second].toSorted());
    expect([0, 3].map((tile) => list[ofTile![tile]])).toEqual([first, second]);
  });

  test("move if all wires are somewhere else", () => {
    expect(find(tracks, [wiresIn(tracks, [0, 0], 7, 60_000)])).toEqual({ list: [7], ofTile: null });
  });
});

test("tracks have numbers that count from their tile", () => {
  const origins = { list: [0, 7], ofTile: Uint8Array.of(0, 1, 0, 0) };
  const finder = new TrackFinder(vertical, origins, area);
  // Each tile has the period before it, too.
  expect(finder.trackIn(0, 0, 0)).toBe(2);
  expect(finder.trackIn(0, 0, 11)).toBe(3);
  expect(finder.trackIn(0, 0, 7)).toBeNull();
  expect(finder.originOf(1)).toBe(7);
  const inSecond = Math.ceil(TILE_SIZE / 20) * 20;
  expect(finder.trackIn(1, 1, inSecond)).toBeNull();
  expect(finder.trackIn(1, 1, inSecond + 7)).toBe(finder.trackIn(1, 1, inSecond + 18)! - 1);
});
