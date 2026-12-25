import type { Box } from "./drawings";
import {
  bitsOf,
  centerOf,
  firstPeriodOf,
  TILE_BITS,
  TILE_SIZE,
  type LayerGrid,
  type TileArea,
} from "./loose-layers";
import { tilesAt } from "./macros";
import type { SortedShapes } from "./sorter";
import type { StoredTiles } from "./stored-layout";

/** The highest bit of a wire's start and end has another meaning. */
const POSITION = 0x7fffffff;
/** Shapes of more boxes than this aren't put together. */
const MOST_BOXES = 2000;

type Visit = (box: Box) => void;

/** Finds the shapes of a design or macro in the page's memory by where they are. */
export class TiledShapes {
  /** By their index into `Tech.layers`. */
  private readonly layers: Map<number, { grid: LayerGrid; tiles: StoredTiles }>;

  constructor(
    private readonly area: TileArea,
    layers: { grid: LayerGrid; tiles: StoredTiles }[],
  ) {
    this.layers = new Map(layers.map((own) => [own.grid.layer, own]));
  }

  /**
   * Visits all shapes of a layer that overlap a box, which has to be at least one unit wide and high.
   * They are cut along tiles, and boxes along bins as well. Some can come twice.
   */
  find(layer: number, box: Box, visit: Visit): void {
    const own = this.layers.get(layer);
    if (!own) return;
    const { grid, tiles } = own;
    for (const tile of tilesAt(box, this.area)) {
      const { wires, boxes } = tiles.get(tile) ?? {};
      const column = this.area.x + (tile % this.area.columns);
      const row = this.area.y + Math.floor(tile / this.area.columns);
      if (wires) findWires(grid, wires, [column, row], box, visit);
      if (boxes) findPieces(grid.binBits, boxes, [column, row], box, visit);
    }
  }

  /**
   * Puts the whole shape together that a box from `find` is a part of: everything on the layer that
   * is connected to it without leaving the layer. If that is too much, it is only the box itself, as
   * large as it was before it was cut.
   */
  wholeShape(layer: number, part: Box): Box[] {
    const own = this.layers.get(layer);
    if (!own) return [part];
    const join = (box: Box) => this.join(own.grid, box);
    return connected(join(part), (box, visit) => this.find(layer, box, visit), join);
  }

  /** Makes a box as large as it was before it was cut along bins and tiles. */
  private join({ layer, binBits }: LayerGrid, part: Box): Box {
    const box: Box = [...part];
    for (const side of [0, 2, 1, 3]) {
      while (box[side] % 2 ** binBits === 0) {
        const end = this.endBeyond(layer, box, side);
        if (end === null) break;
        box[side] = end;
      }
    }
    return box;
  }

  /**
   * How far a box goes on behind one of its sides, given as the index of its position. Returns null if
   * what is there isn't as wide as the side.
   */
  private endBeyond(layer: number, box: Box, side: number): number | null {
    const isHigh = side >= 2;
    const across = 1 - (side % 2);
    const [low, high] = [box[across], box[across + 2]];
    const edge = box[side];
    const strip: Box = [...box];
    [strip[side % 2], strip[(side % 2) + 2]] = isHigh ? [edge, edge + 1] : [edge - 1, edge];
    let end = isHigh ? Infinity : -Infinity;
    const spans: [number, number][] = [];
    this.find(layer, strip, (found) => {
      if (found[across] < low || found[across + 2] > high) return;
      spans.push([found[across], found[across + 2]]);
      end = isHigh ? Math.min(end, found[side]) : Math.max(end, found[side]);
    });
    let reached = low;
    for (const [from, to] of spans.sort((a, b) => a[0] - b[0])) {
      if (from > reached) return null;
      reached = Math.max(reached, to);
    }
    return spans.length > 0 && reached === high ? end : null;
  }
}

/**
 * Collects all boxes that are connected to the first one, or only that one if there are too many.
 * `find` visits those that overlap a box.
 */
export function connected(
  first: Box,
  find: (box: Box, visit: Visit) => void,
  join: (box: Box) => Box = (box) => box,
): Box[] {
  const boxes = [first];
  for (let i = 0; i < boxes.length && boxes.length <= MOST_BOXES; i++) {
    const [x0, y0, x1, y1] = boxes[i];
    find([x0 - 1, y0 - 1, x1 + 1, y1 + 1], (box) => {
      const width = Math.min(x1, box[2]) - Math.max(x0, box[0]);
      const height = Math.min(y1, box[3]) - Math.max(y0, box[1]);
      // Boxes that only meet at a corner aren't connected.
      if (width < 0 || height < 0 || width + height === 0) return;
      if (!boxes.some((known) => contains(known, box))) boxes.push(join(box));
    });
  }
  return boxes.length > MOST_BOXES ? [first] : boxes;
}

/** Whether a box has all of another one in it. */
export function contains(outer: Box, inner: Box): boolean {
  return (
    outer[0] <= inner[0] && outer[1] <= inner[1] && outer[2] >= inner[2] && outer[3] >= inner[3]
  );
}

function findWires(
  { tracks: inTiles }: LayerGrid,
  { starts, wires }: NonNullable<SortedShapes<Uint32Array>["wires"]>,
  tile: [column: number, row: number],
  box: Box,
  visit: Visit,
): void {
  const { tracks, origin, perTile, repeat } = inTiles!;
  const { direction, width, period, offsets } = tracks;
  const along = direction === "horizontal" ? 0 : 1;
  const across = 1 - along;
  const [from, to] = [box[along], box[along + 2]];
  const corner = tile[along] * TILE_SIZE;
  const first = firstPeriodOf(inTiles!, tile[across]) * offsets.length;
  const periodAt = (position: number) => Math.floor((position - origin) / period);
  const lowest = periodAt(box[across] - width / 2) * offsets.length - first;
  const highest = (periodAt(box[across + 2] + width / 2) + 1) * offsets.length - first;
  for (let track = Math.max(lowest, 0); track < Math.min(highest, perTile); track++) {
    const low = origin + centerOf(tracks, first + track) - width / 2;
    if (low >= box[across + 2] || low + width <= box[across]) continue;
    const report = (start: number, end: number) =>
      visit(along === 0 ? [start, low, end, low + width] : [low, start, low + width, end]);
    const [next, end] = [starts[track] - starts[0], starts[track + 1] - starts[0]];
    const endOf = (i: number) => corner + (wires[i * 2 + 1] & POSITION);
    for (let i = firstWhere(next, end, (i) => endOf(i) > from); i < end; i++) {
      const start = corner + (wires[i * 2] & POSITION);
      if (start >= to) break;
      if (wires[i * 2 + 1] <= POSITION) {
        report(start, endOf(i));
        continue;
      }
      // Every shape of a run is one of its own.
      const { length, step } = repeat!;
      const before = Math.max(Math.floor((from - start - length) / step) + 1, 0);
      const last = Math.min(to - 1, endOf(i) - length);
      for (let at = start + before * step; at <= last; at += step) report(at, at + length);
    }
  }
}

function findPieces(
  binBits: number,
  { starts, pieces }: NonNullable<SortedShapes<Uint32Array>["boxes"]>,
  [tileX, tileY]: [column: number, row: number],
  box: Box,
  visit: Visit,
): void {
  const size = 2 ** binBits;
  const columnBit = 4 * binBits + 1;
  const [left, bottom] = [tileX * TILE_SIZE, tileY * TILE_SIZE];
  const last = 2 ** (TILE_BITS - binBits) - 1;
  const binAt = (position: number) => Math.min(Math.max(Math.floor(position / size), 0), last);
  const columnOf = (i: number) =>
    bitsOf(pieces[i * 2], pieces[i * 2 + 1], columnBit, 64 - columnBit);
  const [firstColumn, lastColumn] = [binAt(box[0] - left), binAt(box[2] - left)];
  for (let row = binAt(box[1] - bottom); row <= binAt(box[3] - bottom); row++) {
    const [next, end] = [starts[row] - starts[0], starts[row + 1] - starts[0]];
    for (let i = firstWhere(next, end, (i) => columnOf(i) >= firstColumn); i < end; i++) {
      const column = columnOf(i);
      if (column > lastColumn) break;
      const [x, y] = [left + column * size, bottom + row * size];
      const [low, high] = [pieces[i * 2], pieces[i * 2 + 1]];
      const x0 = x + bitsOf(low, high, 0, binBits);
      const y0 = y + bitsOf(low, high, binBits, binBits);
      const x1 = x + bitsOf(low, high, 2 * binBits, binBits) + 1;
      const y1 = y + bitsOf(low, high, 3 * binBits, binBits) + 1;
      if (x0 < box[2] && x1 > box[0] && y0 < box[3] && y1 > box[1]) visit([x0, y0, x1, y1]);
    }
  }
}

/** The first number from `start` on that something is true for, or `end`. It stays true after it. */
export function firstWhere(start: number, end: number, isTrue: (index: number) => boolean): number {
  let [low, high] = [start, end];
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (isTrue(middle)) high = middle;
    else low = middle + 1;
  }
  return low;
}
