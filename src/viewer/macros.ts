import type { GdsFile, Orientation } from "@/gds/parse";
import { copiesIn, placeCells, turn, turnBack } from "@/gds/walk";

import { BoxMap } from "./box-map";
import { extentOfAll, type Box } from "./drawings";
import { TILE_SIZE, type Extent, type LayerGrid, type TileArea } from "./loose-layers";

/**
 * A large cell that a design places several times, like an SRAM. Its shapes are stored once, in
 * tiles of its own. Positions in it count from its own corner, which is to the lower left of all.
 *
 * What it has inside can be macros, too. It doesn't have the shapes of those, and doesn't know about
 * them: the design lists all copies of each macro, wherever they are.
 */
export interface Macro {
  /** Its name in the file. */
  name: string;
  /** Where its corner is in the file, from the origin of the cell. */
  corner: [x: number, y: number];
  /** Has all of its shapes outside the standard cells in it, from its corner. */
  extent: Extent;
  /** The layers that it has shapes on. */
  layers: LayerGrid[];
  /**
   * COPY_NUMBERS for each copy: where the macro's corner is, as x and y from the corner of the
   * design's first site, and how the macro is turned around it. See `packOrientation`.
   */
  copies: Int32Array;
  /** The standard cells in it that are off the rows, as in `Layout.flatCells`, from its corner. */
  flatCells: Int32Array;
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
 * Chooses the cells to store as macros: those that save the most shapes, at any level of the file. A
 * macro can be inside another one, which then only has what is left. `isClosed` returns true for
 * standard cells, and `keys` are the layers that count. Macros come after those inside of them.
 */
export function chooseMacros(
  gds: GdsFile,
  top: string,
  isClosed: (name: string) => boolean,
  keys: ReadonlySet<number>,
): string[] {
  /** What is in each cell. Outer cells come after those inside them. */
  const contents = new Map<string, { count: number; inside: [name: string, copies: number][] }>();
  const started = new Set<string>();
  const visit = (name: string) => {
    const cell = gds.cells.get(name);
    if (started.has(name) || !cell || isClosed(name)) return;
    started.add(name);
    const inside = [...copiesIn(cell)].map(([i, n]): [string, number] => [gds.names[i], n]);
    for (const [inner] of inside) visit(inner);
    let count = 0;
    for (const [key, shapes] of cell.shapes) if (keys.has(key)) count += shapes.count;
    contents.set(name, { count, inside });
  };
  visit(top);

  const chosen = new Set<string>();
  const excluded = new Set([top]);
  for (;;) {
    const { sizes, copies } = countStored(contents, top, chosen);
    // How many shapes there are less because a cell is a macro, or would be if it was one.
    const savedBy = (name: string) => {
      const size = sizes.get(name)!;
      return size < LEAST_SHAPES ? 0 : ((copies.get(name) ?? 0) - 1) * size;
    };
    // Other macros inside of it can leave too little in one.
    const useless = [...chosen].find((name) => savedBy(name) < LEAST_SAVED);
    if (useless !== undefined) {
      chosen.delete(useless);
      excluded.add(useless);
      continue;
    }
    let best = { name: "", saved: LEAST_SAVED };
    for (const name of contents.keys()) {
      if (chosen.has(name) || excluded.has(name)) continue;
      const saved = savedBy(name);
      if (saved >= best.saved) best = { name, saved };
    }
    if (!best.name) return [...contents.keys()].filter((name) => chosen.has(name));
    const isClosedOrChosen = (name: string) => isClosed(name) || chosen.has(name);
    if (isNarrow(gds, best.name, isClosedOrChosen, keys)) excluded.add(best.name);
    else chosen.add(best.name);
  }
}

/**
 * Counts how many shapes each cell has, without those in macros inside of it, and how often it would
 * be stored if it wasn't a macro.
 */
function countStored(
  contents: Map<string, { count: number; inside: [name: string, copies: number][] }>,
  top: string,
  macros: ReadonlySet<string>,
): { sizes: Map<string, number>; copies: Map<string, number> } {
  const sizes = new Map<string, number>();
  for (const [name, { count, inside }] of contents) {
    const inner = inside.map(([other, n]) => (macros.has(other) ? 0 : n * (sizes.get(other) ?? 0)));
    sizes.set(
      name,
      inner.reduce((sum, size) => sum + size, count),
    );
  }
  const copies = new Map([[top, 1]]);
  for (const [name, { inside }] of [...contents].reverse()) {
    const stored = macros.has(name) ? 1 : (copies.get(name) ?? 0);
    for (const [other, n] of inside) copies.set(other, (copies.get(other) ?? 0) + stored * n);
  }
  return { sizes, copies };
}

/** Whether everything that a cell draws is on a strip that is narrower than LEAST_SIZE. */
function isNarrow(
  gds: GdsFile,
  top: string,
  isClosed: (name: string) => boolean,
  keys: ReadonlySet<number>,
): boolean {
  const { placed } = placeCells(gds, top, (name) => name !== top && isClosed(name));
  const drawings = placed.flatMap(({ name, cell, places, ...orientation }) =>
    [...(cell?.shapes ?? [])]
      .filter(([key]) => keys.has(key) && (name === top || !isClosed(name)))
      .map(([, { rects, outlines }]) => ({
        ...{ rects: [...rects.chunks()], outlines: [...outlines.chunks()] },
        ...{ isFill: false, orientation, places },
      })),
  );
  const [x0, y0, x1, y1] = extentOfAll(drawings);
  return Math.min(x1 - x0, y1 - y0) < LEAST_SIZE;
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

type Copied = Pick<Macro, "extent" | "copies">;

/** The maps of all copies that are still in use, by the list of the first macro. */
const copyMaps = new WeakMap<Int32Array, { macros: Copied[]; map: CopyMap }>();

/** Previews of a layout have the same copies as the finished one, so they share the map of them. */
export function copyMapOf(macros: Copied[]): CopyMap {
  if (macros.length === 0) return new CopyMap(macros);
  const [{ copies }] = macros;
  const known = copyMaps.get(copies);
  const isSame =
    known?.macros.length === macros.length &&
    known.macros.every(
      ({ copies, extent }, i) =>
        copies === macros[i].copies && extent.every((v, axis) => v === macros[i].extent[axis]),
    );
  if (isSame) return known.map;
  const map = new CopyMap(macros);
  copyMaps.set(copies, { macros, map });
  return map;
}

/** Finds the copies of macros at a place. They are numbered macro by macro. */
export class CopyMap {
  /** The macro of each copy, and where the copy is in the macro's list. */
  readonly macroOf: Uint32Array;
  readonly placeOf: Uint32Array;
  /** The boxes around the copies, as four numbers each, from the corner of the first site. */
  readonly boxes: Int32Array;
  readonly map: BoxMap;

  constructor(macros: Copied[]) {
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
