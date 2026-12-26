import type { GdsFile } from "@/gds/parse";

import type { readDesign } from "./design";
import type { Layout } from "./layout";
import {
  bitsOf,
  tilesIn,
  unpackWire,
  type LayerGrid,
  type PackedBatch,
  type ShapeBatch,
  type TileArea,
} from "./loose-layers";
import { boxOfCopy, COPY_NUMBERS } from "./macros";
import { countRows } from "./rows";
import type { StoredLayout, StoredTiles } from "./stored-layout";

/** Sorts a design like the GPU does, but slowly and without maps. Tests have no GPU. */
export function storeForTest({
  layout,
  batches,
  inMacros,
}: ReturnType<typeof readDesign>): StoredLayout {
  const extents = [
    ...layout.loose.map(({ extent }) => extent),
    ...layout.macros.flatMap(({ extent, copies }) =>
      Array.from({ length: copies.length / COPY_NUMBERS }, (_, i) =>
        boxOfCopy(extent, copies, i * COPY_NUMBERS),
      ),
    ),
  ];
  const side = (i: number) => extents.map((extent) => extent[i]);
  const tiles = tilesIn([
    ...[Math.min(...side(0)), Math.min(...side(1))],
    ...[Math.max(...side(2)), Math.max(...side(3))],
  ] as [number, number, number, number]);
  return {
    ...{ layout, tiles, ...sortCells(layout), maps: null, sortTime: 0 },
    loose: layout.loose.map((grid) => ({
      tiles: sortTiles(batches.get(grid.layer) ?? [], tiles),
      map: undefined as never,
    })),
    macros: layout.macros.map(({ extent, layers }, macro) => {
      const area = tilesIn(extent);
      const own = layout.loose.map(({ layer }) =>
        layers.some((grid) => grid.layer === layer)
          ? sortTiles(inMacros[macro].get(layer) ?? [], area)
          : new Map(),
      );
      return { tiles: area, layers: own };
    }),
  };
}

function sortCells({ cells, groups }: Layout): Pick<StoredLayout, "rows" | "cells"> {
  let next = 0;
  const sorted = groups.flatMap(({ firstRow, cellCount }) =>
    Array.from({ length: cellCount }, () => {
      const [bits, row] = [cells[next++], cells[next++]];
      return { bits, row: firstRow + row };
    }),
  );
  sorted.sort((a, b) => a.row - b.row || a.bits - b.bits);
  const rows = new Uint32Array(countRows(groups) + 1);
  for (const { row } of sorted) rows[row + 1]++;
  for (let row = 1; row < rows.length; row++) rows[row] += rows[row - 1];
  return { rows, cells: Uint32Array.from(sorted, ({ bits }) => bits) };
}

/** Adds a cell from another file, with the names in it. */
export function copyCell(from: GdsFile, name: string, to: GdsFile): void {
  const cell = from.cells.get(name)!;
  const first = to.parts.length;
  to.parts.push(...from.parts);
  const names = cell.names.map((own) => ({ ...own, part: own.part + first }));
  to.cells.set(name, { ...cell, names });
}

function sortTiles(batches: PackedBatch[], area: TileArea): StoredTiles {
  const stored: StoredTiles = new Map();
  for (const { grid, batch } of batches) {
    const { tiles, wires, boxes } = batch;
    for (let tile = 0; tile < tiles.length / 2; tile++) {
      const at = (tiles[tile * 2 + 1] - area.y) * area.columns + tiles[tile * 2] - area.x;
      stored.set(at, {
        binBits: grid.binBits,
        wires: wires && sortWires(grid, wires, tile),
        boxes: boxes && sortBoxes(grid, boxes, tile),
      });
    }
  }
  return stored;
}

function sortWires({ tracks }: LayerGrid, packed: Uint32Array, tile: number) {
  const { perTile } = tracks!;
  const wires = Array.from({ length: packed.length / 2 }, (_, i) =>
    unpackWire(packed[i * 2], packed[i * 2 + 1]),
  ).filter(({ track }) => Math.floor(track / perTile) === tile);
  const byTrack = Map.groupBy(wires, ({ track }) => track % perTile);
  const starts = [0];
  const numbers: number[] = [];
  for (let track = 0; track < perTile; track++) {
    const own = (byTrack.get(track) ?? []).sort((a, b) => a.start - b.start);
    let before = { start: 0, end: -1, isRun: false };
    for (const { start, length, isRun } of own) {
      const end = start + length;
      if (!isRun && !before.isRun && start <= before.end) {
        before.end = Math.max(before.end, end);
        numbers[numbers.length - 1] = before.end;
        continue;
      }
      before = { start, end, isRun };
      numbers.push(start + 2 ** 31, end + (isRun ? 2 ** 31 : 0));
    }
    starts.push(numbers.length / 2);
  }
  const lists = { marks: new Uint32Array(), starts: Uint32Array.from(starts) };
  if (numbers.length === 0) return null;
  return { ...lists, wires: Uint32Array.from(numbers), origin: tracks!.origin };
}

function sortBoxes(
  { binBits }: LayerGrid,
  { pieces, keys, indexBits }: NonNullable<ShapeBatch["boxes"]>,
  tile: number,
) {
  const shift = 18 - binBits;
  const sorted = Array.from({ length: keys.length / 2 }, (_, i) => {
    const [low, high] = [keys[i * 2], keys[i * 2 + 1]];
    const row = bitsOf(low, high, indexBits + shift, 64 - indexBits - shift);
    const column = bitsOf(low, high, indexBits, shift);
    return { index: bitsOf(low, high, 0, indexBits), column, row: row - tile * 2 ** shift };
  })
    .filter(({ row }) => row >= 0 && row < 2 ** shift)
    .sort((a, b) => a.row - b.row || a.column - b.column);
  if (sorted.length === 0) return null;
  const starts = Array.from(
    { length: 2 ** shift + 1 },
    (_, end) => sorted.filter(({ row }) => row < end).length,
  );
  return {
    ...{ marks: new Uint32Array(), starts: Uint32Array.from(starts) },
    pieces: Uint32Array.from(
      sorted.flatMap(({ index }) => [...pieces.subarray(index * 2, index * 2 + 2)]),
    ),
  };
}
