import { expect, test } from "vitest";

import { NET_SHIFT, TILE_BITS, type LayerGrid } from "./loose-layers";
import { pickNet } from "./net-maps";
import type { StoredTiles } from "./stored-layout";

// Tiles with two tracks and two rows of bins.
const bins = [TILE_BITS - 2, TILE_BITS - 1] as const;
const grid = { layer: 0, binBits: TILE_BITS - 2, tracks: { perTile: 2 } } as LayerGrid;
const marks = new Uint32Array();
const net = (number: number, end: number) => number * 2 ** NET_SHIFT + end;
const tiles: StoredTiles = new Map([
  [
    1,
    {
      bins,
      // The lists of a tile can start anywhere in those that were sorted with it.
      wires: {
        marks,
        starts: Uint32Array.of(7, 9, 10),
        wires: Uint32Array.of(1, net(2, 5), 6, net(3, 9), 2, net(2, 4)),
        origin: 0,
      },
      boxes: {
        marks,
        starts: Uint32Array.of(4, 4, 6),
        pieces: Uint32Array.of(11, net(3, 1), 12, net(0, 1)),
      },
    },
  ],
  [
    2,
    {
      bins,
      wires: { marks, starts: Uint32Array.of(0, 1, 1), wires: Uint32Array.of(1, 2), origin: 0 },
      boxes: null,
    },
  ],
  [
    5,
    {
      bins,
      wires: {
        marks,
        starts: Uint32Array.of(0, 0, 1),
        // Runs have the highest bit set.
        wires: Uint32Array.of(3, net(2, 8) + 2 ** 31),
        origin: 0,
      },
      boxes: null,
    },
  ],
]);
const area = { x: -1, y: 10, columns: 4, rows: 2 };

test("picks the shapes of a net, with only those tiles that have some", () => {
  const [picked, ...rest] = pickNet(grid, area, tiles, 1 << 2);
  expect(rest).toEqual([]);
  // Tiles 1 and 5.
  expect([...picked.tiles]).toEqual([0, 10, 0, 11]);
  expect([...picked.wires!.starts]).toEqual([0, 1, 2, 2, 3]);
  expect([...picked.wires!.shapes]).toEqual([1, net(2, 5), 2, net(2, 4), 3, net(2, 8) + 2 ** 31]);
  expect(picked.boxes).toBeNull();
});

test("picks what several numbers stand for", () => {
  const [picked] = pickNet(grid, area, tiles, (1 << 2) | (1 << 3));
  expect([...picked.wires!.starts]).toEqual([0, 2, 3, 3, 4]);
  expect([...picked.boxes!.starts]).toEqual([0, 0, 1, 1, 1]);
  expect([...picked.boxes!.shapes]).toEqual([11, net(3, 1)]);
});

test("picks nothing where the net has nothing", () => {
  expect(pickNet(grid, area, tiles, 0)).toEqual([]);
  expect(pickNet(grid, area, tiles, 1 << 6)).toEqual([]);
});

test("keeps tiles apart where tracks begin at different places", () => {
  const moved: StoredTiles = new Map(tiles);
  const last = tiles.get(5)!;
  moved.set(5, { ...last, wires: { ...last.wires!, origin: 7 } });
  const picked = pickNet(grid, area, moved, 1 << 2);
  expect(picked.map(({ grid, tiles }) => [grid.tracks!.origin, ...tiles])).toEqual([
    [0, 0, 10],
    [7, 0, 11],
  ]);
});
