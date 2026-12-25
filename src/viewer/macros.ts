import type { GdsFile, Orientation } from "@/gds/parse";
import { copiesIn, placeCells, turn, turnBack } from "@/gds/walk";

import { BoxMap } from "./box-map";
import { extentOfAll, type Box } from "./drawings";
import { TILE_SIZE, type Extent, type LayerGrid, type TileArea } from "./loose-layers";

/**
 * A large cell that a design places several times, like an SRAM. Its shapes are stored once, in
 * tiles of its own. Positions in it count from its own corner, which is to the lower left of all.
 */
export interface Macro {
  /** Its name in the file. */
  name: string;
  /** Has all of its shapes outside the standard cells in it, from its corner. */
  extent: Extent;
  /** The layers that it has shapes on. */
  layers: LayerGrid[];
  /**
   * COPY_NUMBERS for each copy: where the macro's corner is, as x and y from the corner of the
   * design's first site, and how the macro is turned around it. See `packOrientation`.
   */
  copies: Int32Array;
}

export const COPY_NUMBERS = 3;

/** Smaller cells aren't worth it: rays would have to look at too many of them. */
const LEAST_SHAPES = 10_000;
/**
 * How wide and high they have to be, in grid units. In ASAP7, this is about 1 µm. Long rows of vias
 * are narrower, and they are stored as runs, which is better.
 */
const LEAST_SIZE = 4096;
/** How many shapes a macro has to save, because it needs tiles and lists of its own. */
const LEAST_SAVED = 100_000;

/** Packs an orientation into 3 bits. The shaders take them apart in the same way. */
export function packOrientation({ mirrored, quarterTurns }: Orientation): number {
  return quarterTurns | (mirrored ? 4 : 0);
}

export function unpackOrientation(bits: number): Orientation {
  return { mirrored: (bits & 4) !== 0, quarterTurns: bits & 3 };
}

/**
 * Chooses the cells to store as macros: those that save the most shapes, at whichever level of the
 * file they are. There is only one level of macros: a cell with a macro in it can't be another one,
 * and what a macro has inside is flattened, even if that is a macro somewhere else. `isClosed`
 * returns true for standard cells, and `keys` are the layers that count.
 */
export function chooseMacros(
  gds: GdsFile,
  top: string,
  isClosed: (name: string) => boolean,
  keys: ReadonlySet<number>,
): string[] {
  const { cells, names } = gds;
  const sizes = new Map<string, number>();
  /** Outer cells come after those inside them. */
  const order: string[] = [];
  // Counts what a cell draws outside the standard cells, with the cells in it.
  const sizeOf = (name: string): number => {
    const known = sizes.get(name);
    if (known !== undefined) return known;
    sizes.set(name, 0);
    const cell = cells.get(name);
    if (!cell || isClosed(name)) return 0;
    let size = 0;
    for (const [key, { count }] of cell.shapes) if (keys.has(key)) size += count;
    for (const [inner, copies] of copiesIn(cell)) size += copies * sizeOf(names[inner]);
    sizes.set(name, size);
    order.push(name);
    return size;
  };
  sizeOf(top);

  const chosen = new Set<string>();
  /** Cells that have a chosen one inside, and all that can't be chosen. */
  const outer = new Set<string>();
  const excluded = new Set([top]);
  const isNarrow = (name: string) => {
    const drawings = placeCells(gds, name, isClosed).placed.flatMap(({ cell, places, ...rest }) =>
      [...(cell?.shapes ?? [])]
        .filter(([key]) => keys.has(key) && !isClosed(rest.name))
        .map(([, { rects, outlines }]) => ({
          ...{ rects: [...rects.chunks()], outlines: [...outlines.chunks()] },
          ...{ isFill: false, orientation: rest, places },
        })),
    );
    const [x0, y0, x1, y1] = extentOfAll(drawings);
    return Math.min(x1 - x0, y1 - y0) < LEAST_SIZE;
  };
  for (;;) {
    // Counts copies that aren't inside of a chosen cell.
    const counts = new Map([[top, 1]]);
    for (const name of order.toReversed()) {
      const count = counts.get(name);
      if (!count || chosen.has(name)) continue;
      for (const [inner, copies] of copiesIn(cells.get(name)!)) {
        counts.set(names[inner], (counts.get(names[inner]) ?? 0) + count * copies);
      }
    }
    let best = { name: "", saved: LEAST_SAVED };
    for (const name of order) {
      const size = sizes.get(name)!;
      if (size < LEAST_SHAPES || chosen.has(name) || excluded.has(name)) continue;
      const saved = ((counts.get(name) ?? 0) - 1) * size;
      if (saved >= best.saved) best = { name, saved };
    }
    if (!best.name) return [...chosen];
    if (isNarrow(best.name)) {
      excluded.add(best.name);
      continue;
    }
    chosen.add(best.name);
    for (const name of order) {
      const inside = [...copiesIn(cells.get(name)!).keys()].map((inner) => names[inner]);
      if (inside.some((inner) => chosen.has(inner) || outer.has(inner))) {
        outer.add(name);
        excluded.add(name);
      }
    }
  }
}

/** The box around a macro's box at one of its copies, from the corner of the first site. */
export function boxOfCopy(box: ArrayLike<number>, copies: Int32Array, at: number): Box {
  const orientation = unpackOrientation(copies[at + 2]);
  const [ax, ay] = turn(orientation, box[0], box[1]);
  const [bx, by] = turn(orientation, box[2], box[3]);
  const [x, y] = [copies[at], copies[at + 1]];
  return [
    ...[x + Math.min(ax, bx), y + Math.min(ay, by)],
    ...[x + Math.max(ax, bx), y + Math.max(ay, by)],
  ] as Box;
}

/** The reverse of `boxOfCopy`: a box in the design, as seen from a copy of a macro. */
export function boxInCopy(box: ArrayLike<number>, copies: Int32Array, at: number): Box {
  const orientation = unpackOrientation(copies[at + 2]);
  const [x, y] = [copies[at], copies[at + 1]];
  const [ax, ay] = turnBack(orientation, box[0] - x, box[1] - y);
  const [bx, by] = turnBack(orientation, box[2] - x, box[3] - y);
  return [Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx), Math.max(ay, by)];
}

/** A macro's box, cut along its tiles, given as numbers in an area. */
export function boxInTile({ extent }: Pick<Macro, "extent">, area: TileArea, tile: number): Box {
  const x = (area.x + (tile % area.columns)) * TILE_SIZE;
  const y = (area.y + Math.floor(tile / area.columns)) * TILE_SIZE;
  return [
    ...[Math.max(extent[0], x), Math.max(extent[1], y)],
    ...[Math.min(extent[2], x + TILE_SIZE), Math.min(extent[3], y + TILE_SIZE)],
  ] as Box;
}

/** The numbers of the tiles in an area that a box reaches into. */
export function tilesAt([x0, y0, x1, y1]: Box, { x, y, columns, rows }: TileArea): number[] {
  const tiles: number[] = [];
  const firstColumn = Math.max(Math.floor(x0 / TILE_SIZE) - x, 0);
  const lastColumn = Math.min(Math.ceil(x1 / TILE_SIZE) - x, columns) - 1;
  const lastRow = Math.min(Math.ceil(y1 / TILE_SIZE) - y, rows) - 1;
  for (let row = Math.max(Math.floor(y0 / TILE_SIZE) - y, 0); row <= lastRow; row++) {
    for (let column = firstColumn; column <= lastColumn; column++) {
      tiles.push(row * columns + column);
    }
  }
  return tiles;
}

/** Squares list copies that are this close, so that rounding can't make a ray miss one. */
const MARGIN = 64;

/** Finds the copies of macros at a place. They are numbered macro by macro. */
export class CopyMap {
  /** The macro of each copy, and where the copy is in the macro's list. */
  readonly macroOf: Uint32Array;
  readonly placeOf: Uint32Array;
  /** The boxes around the copies, as four numbers each, from the corner of the first site. */
  readonly boxes: Int32Array;
  readonly map: BoxMap;

  constructor(macros: Pick<Macro, "extent" | "copies">[]) {
    const count = macros.reduce((sum, { copies }) => sum + copies.length / COPY_NUMBERS, 0);
    this.macroOf = new Uint32Array(count);
    this.placeOf = new Uint32Array(count);
    this.boxes = new Int32Array(count * 4);
    let next = 0;
    for (const [index, { extent, copies }] of macros.entries()) {
      for (let at = 0; at < copies.length; at += COPY_NUMBERS) {
        this.macroOf[next] = index;
        this.placeOf[next] = at;
        this.boxes.set(boxOfCopy(extent, copies, at), next++ * 4);
      }
    }
    this.map = new BoxMap(this.boxes, MARGIN);
  }

  get count(): number {
    return this.macroOf.length;
  }
}
