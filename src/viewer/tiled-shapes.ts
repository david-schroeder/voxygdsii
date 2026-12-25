import type { Box } from "./drawings";
import {
  centerOf,
  firstPeriodOf,
  MOST_NETS,
  NET_SHIFT,
  TILE_BITS,
  TILE_SIZE,
  WIRE_END,
  type LayerGrid,
  type Repeat,
  type TileArea,
} from "./loose-layers";
import { tilesAt } from "./macros";
import type { SortedShapes } from "./sorter";
import type { StoredTiles } from "./stored-layout";

/** The highest bit of a wire's start has another meaning. */
const WIRE_START = 0x7fffffff;
const RUN = 2 ** 31;
/** Shapes of more boxes than this aren't put together. */
const MOST_BOXES = 2000;
/** Looking at more bins than this for each track takes longer than searching the track. */
const MOST_BINS = 4;

/** Also gets the number of the net that the box is part of, as in `NET_SHIFT`. */
type Visit = (box: Box, net: number) => void;

/**
 * Gets a wire, a whole run of wires or a piece of a box as it is stored. The number at `at` in the list
 * has its net.
 */
export type VisitStored = (
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  list: Uint32Array,
  at: number,
  isRun: boolean,
) => void;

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
    const tracks = this.layers.get(layer)?.grid.tracks;
    const along = tracks?.tracks.direction === "vertical" ? 1 : 0;
    this.findStored(layer, box, (x0, y0, x1, y1, list, at, isRun) => {
      const net = (list[at] >>> NET_SHIFT) & MOST_NETS;
      if (!isRun) return visit([x0, y0, x1, y1], net);
      // Every shape of a run is one of its own.
      const { length, step } = tracks!.repeat!;
      const [start, end] = along === 0 ? [x0, x1] : [y0, y1];
      const before = Math.max(Math.floor((box[along] - start - length) / step) + 1, 0);
      const last = Math.min(box[along + 2] - 1, end - length);
      for (let from = start + before * step; from <= last; from += step) {
        visit(along === 0 ? [from, y0, from + length, y1] : [x0, from, x1, from + length], net);
      }
    });
  }

  /** The same for what is stored. Of a run, the box can also overlap just a gap. */
  findStored(layer: number, box: Box, visit: VisitStored): void {
    const own = this.layers.get(layer);
    if (!own) return;
    const { grid, tiles } = own;
    for (const tile of tilesAt(box, this.area)) {
      const lists = tiles.get(tile);
      if (!lists) continue;
      const column = this.area.x + (tile % this.area.columns);
      const row = this.area.y + Math.floor(tile / this.area.columns);
      if (lists.wires) findWires(grid, lists.wires, [column, row], box, visit);
      if (lists.boxes) findPieces(grid.binBits, lists.boxes, [column, row], box, visit);
    }
  }

  /** Whether there are any shapes on a layer. */
  has(layer: number): boolean {
    return (this.layers.get(layer)?.tiles.size ?? 0) > 0;
  }

  /** What the runs of a layer repeat, and the axis that they run along. Null if it has none. */
  runsOn(layer: number): (Repeat & { along: 0 | 1 }) | null {
    const tracks = this.layers.get(layer)?.grid.tracks;
    if (!tracks?.repeat) return null;
    return { ...tracks.repeat, along: tracks.tracks.direction === "horizontal" ? 0 : 1 };
  }

  /**
   * Puts the whole shape together that a box from `find` is a part of: everything on the layer that
   * is connected to it without leaving the layer. If that is too much, it is only the box itself, as
   * large as it was before it was cut.
   */
  wholeShape(layer: number, part: Box): Box[] {
    const join = (box: Box) => this.join(layer, box);
    return connected(join(part), (box, visit) => this.find(layer, box, visit), join);
  }

  /** Makes a box from `find` as large as it was before it was cut along bins and tiles. */
  join(layer: number, part: Box): Box {
    const box: Box = [...part];
    const { binBits } = this.layers.get(layer)!.grid;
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
  { tracks: inTiles, binBits }: LayerGrid,
  { marks, starts, wires }: NonNullable<SortedShapes<Uint32Array>["wires"]>,
  tile: [column: number, row: number],
  box: Box,
  visit: VisitStored,
): void {
  const { tracks, origin, perTile } = inTiles!;
  const { direction, width, period, offsets } = tracks;
  const isUpright = direction === "vertical";
  const [along, across] = isUpright ? [1, 0] : [0, 1];
  const [from, to] = [box[along], box[along + 2]];
  const corner = tile[along] * TILE_SIZE;
  const edge = tile[across] * TILE_SIZE;
  const first = firstPeriodOf(inTiles!, tile[across]) * offsets.length;
  const periodAt = (position: number) => Math.floor((position - origin) / period);
  const lowest = periodAt(box[across] - width / 2) * offsets.length - first;
  const highest = (periodAt(box[across + 2] + width / 2) + 1) * offsets.length - first;
  // The maps tell where there is nothing on many tracks at once.
  const lastBin = 2 ** (TILE_BITS - binBits) - 1;
  const binAt = (position: number) => Math.min(Math.max(position, 0) >> binBits, lastBin);
  const [firstBin, endBin] = [binAt(from - corner), binAt(to - 1 - corner)];
  const isShort = marks.length > 0 && endBin - firstBin < MOST_BINS;
  const isMarked = (bin: number) => {
    for (let other = firstBin; other <= endBin; other++) {
      const [column, row] = isUpright ? [bin, other] : [other, bin];
      if ((marks[((row * (lastBin + 1)) >> 5) + (column >> 5)] >>> (column & 31)) & 1) return true;
    }
    return false;
  };
  let [knownBin, isKnown] = [-1, true];
  const end = Math.min(highest, perTile);
  for (let track = Math.max(lowest, 0); track < end; track++) {
    const [next, last] = [starts[track] - starts[0], starts[track + 1] - starts[0]];
    if (next === last) continue;
    const low = origin + centerOf(tracks, first + track) - width / 2;
    if (low >= box[across + 2] || low + width <= box[across]) continue;
    if (isShort) {
      // Tracks can reach into two bins, but both are marked then.
      const bin = binAt(low - edge);
      if (bin !== knownBin) [knownBin, isKnown] = [bin, isMarked(bin)];
      if (!isKnown) continue;
    }
    // Find the first wire that ends behind the start of the box.
    let [i, count] = [next, last - next];
    while (count > 0) {
      const half = count >> 1;
      if (corner + (wires[(i + half) * 2 + 1] & WIRE_END) <= from) {
        i += half + 1;
        count -= half + 1;
      } else count = half;
    }
    for (; i < last; i++) {
      const start = corner + (wires[i * 2] & WIRE_START);
      if (start >= to) break;
      const at = i * 2 + 1;
      const stop = corner + (wires[at] & WIRE_END);
      const isRun = wires[at] >= RUN;
      if (isUpright) visit(low, start, low + width, stop, wires, at, isRun);
      else visit(start, low, stop, low + width, wires, at, isRun);
    }
  }
}

function findPieces(
  binBits: number,
  { starts, pieces }: NonNullable<SortedShapes<Uint32Array>["boxes"]>,
  [tileX, tileY]: [column: number, row: number],
  box: Box,
  visit: VisitStored,
): void {
  const [left, bottom] = [tileX * TILE_SIZE, tileY * TILE_SIZE];
  const last = 2 ** (TILE_BITS - binBits) - 1;
  const binAt = (position: number) => Math.min(Math.max(position, 0) >> binBits, last);
  const [firstColumn, lastColumn] = [binAt(box[0] - left), binAt(box[2] - left)];
  const [firstRow, lastRow] = [binAt(box[1] - bottom), binAt(box[3] - bottom)];
  // This is where the search spends most of its time, so it takes the numbers apart itself. Bins have
  // 9 to 12 bits, so each number is where these shifts expect it.
  const columnShift = 4 * binBits + 1 - 32;
  const mask = 2 ** binBits - 1;
  for (let row = firstRow; row <= lastRow; row++) {
    const end = starts[row + 1] - starts[0];
    let i = starts[row] - starts[0];
    let count = end - i;
    while (count > 0) {
      const half = count >> 1;
      if (((pieces[(i + half) * 2 + 1] >>> columnShift) & last) < firstColumn) {
        i += half + 1;
        count -= half + 1;
      } else count = half;
    }
    for (; i < end; i++) {
      const [low, high] = [pieces[i * 2], pieces[i * 2 + 1]];
      const column = (high >>> columnShift) & last;
      if (column > lastColumn) break;
      const x = left + (column << binBits);
      const x0 = x + (low & mask);
      const x1 = x + (((low >>> (2 * binBits)) | (high << (32 - 2 * binBits))) & mask) + 1;
      if (x0 >= box[2] || x1 <= box[0]) continue;
      const y = bottom + (row << binBits);
      const y0 = y + ((low >>> binBits) & mask);
      const upper =
        3 * binBits < 32
          ? (low >>> (3 * binBits)) | (high << (32 - 3 * binBits))
          : high >>> (3 * binBits - 32);
      const y1 = y + (upper & mask) + 1;
      if (y0 < box[3] && y1 > box[1]) visit(x0, y0, x1, y1, pieces, i * 2 + 1, false);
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
