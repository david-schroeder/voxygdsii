import { rangeOf } from "@/gds/ranges";
import { RecordList } from "@/gds/record-list";
import { combine, turn, type PlacedCell } from "@/gds/walk";

import { BoxMap } from "./box-map";
import type { CellLibrary } from "./cell-library";
import { turnBox } from "./drawings";
import { spaceIn } from "./flat-cells";
import type { Extent } from "./loose-layers";
import { boxOfCopy, COPY_NUMBERS } from "./macros";

/**
 * Standard cells in rows that touch each other, all on one grid. The design has one or more such groups,
 * and so has each macro. Those of a macro are only stored once.
 */
export interface RowGroup {
  /**
   * Where the corner of the first site in row 0 is, from the corner of the design or macro, and how the
   * rows are turned around it, as in `Macro.copies`.
   */
  place: [x: number, y: number, orientation: number];
  /** How many rows there are in the groups before it, and how many it has. */
  firstRow: number;
  rowCount: number;
  /** Length of the longest row, in sites. */
  sites: number;
  cellCount: number;
  boxCount: number;
  /** Has everything in its cells, from the corner of the first site. Their shapes reach out of the rows. */
  extent: Extent;
}

/** How many rows there are in all groups together. */
export function countRows(groups: RowGroup[]): number {
  const last = groups.at(-1);
  return last ? last.firstRow + last.rowCount : 0;
}

/**
 * Numbers for each place of a group: where the corner of its first site is from that of the design, how it
 * is turned, the group, and the copy that it is in, as in `CopyMap`, or -1 for the design itself.
 */
export const PLACED_NUMBERS = COPY_NUMBERS + 2;

/** Standard cells that are in line, as seen from a grid with rows along x. */
export interface CellGrid {
  /** How many quarter turns take the grid to where it is, which are 0 or 1. */
  quarterTurns: number;
  cells: PlacedCell[];
}

/** How many places are enough to find the grid that cells are on. */
const SAMPLED_PLACES = 100_000;
/** Steps per grid unit when places are compared, so that rounding doesn't matter. */
const STEPS = 1e3;
/** With fewer cells, a grid isn't worth it, because rays have to look for each. */
const LEAST_IN_LINE = 1000;
const MOST_GRIDS = 8;

type Point = [x: number, y: number];

/**
 * Sorts the standard cells of a design or macro by the grids that they are on. There are few, like one
 * for each half of an SRAM. `others` has those that are only in line with a few others.
 */
export function splitByGrid(
  cells: PlacedCell[],
  library: CellLibrary,
): { grids: CellGrid[]; others: PlacedCell[] } {
  const grids: CellGrid[] = [];
  const others: PlacedCell[] = [];
  for (const quarterTurns of [0, 1]) {
    let left = cells.filter((cell) => cell.quarterTurns % 2 === quarterTurns && cell.count > 0);
    if (quarterTurns === 1) left = left.map((cell) => turnCell(cell, 3));
    while (left.length > 0 && grids.length < MOST_GRIDS) {
      const split = splitAt(left, commonPhase(left, library), library);
      if (grids.length > 0 && countPlaces(split.inLine) < LEAST_IN_LINE) break;
      grids.push({ quarterTurns, cells: split.inLine });
      left = split.others;
    }
    others.push(...(quarterTurns === 1 ? left.map((cell) => turnCell(cell, 1)) : left));
  }
  return { grids, others };
}

export function countPlaces(placed: PlacedCell[]): number {
  return placed.reduce((sum, { count }) => sum + count, 0);
}

/** From the place of a cell to the lower left corner of its space. It must not stand upright. */
export function cornerOf(cell: PlacedCell, { cells }: CellLibrary): Point {
  const [x, y] = turnBox(cell, spaceIn(cells.get(cell.name)!), 0);
  return [x, y];
}

/** The lower left corner of the first site and row on a grid. */
export function cornerOfGrid({ cells }: CellGrid, library: CellLibrary): Point {
  const corner: Point = [Infinity, Infinity];
  for (const cell of cells) {
    const inCell = cornerOf(cell, library);
    for (const chunk of cell.places) {
      const range = rangeOf(chunk, 2);
      for (const axis of [0, 1]) corner[axis] = Math.min(corner[axis], range[axis] + inCell[axis]);
    }
  }
  return corner;
}

/** Turns all places of a cell around the origin. */
function turnCell(cell: PlacedCell, quarterTurns: number): PlacedCell {
  const orientation = { mirrored: false, quarterTurns };
  const places = cell.places.map((chunk) => {
    const turned = new Int32Array(chunk.length);
    for (let i = 0; i < chunk.length; i += 2) {
      [turned[i], turned[i + 1]] = turn(orientation, chunk[i], chunk[i + 1]);
    }
    return turned;
  });
  return { ...cell, ...combine(orientation, cell), places };
}

/** Finds the grid that most cells are on, from a sample. Returns its line closest to 0. */
function commonPhase(cells: PlacedCell[], library: CellLibrary): Point {
  const steps = siteOf(library);
  const stride = Math.ceil(countPlaces(cells) / SAMPLED_PLACES) * 2;
  // Both axes together, or else it could be a grid that no cell is on.
  const counts = new Map<string, { phase: Point; count: number }>();
  let next = 0;
  for (const cell of cells) {
    const corner = cornerOf(cell, library);
    for (const chunk of cell.places) {
      for (; next < chunk.length; next += stride) {
        const phase = corner.map((v, axis) =>
          phaseOf(chunk[next + axis] + v, steps[axis]),
        ) as Point;
        const known = counts.get(`${phase}`);
        if (known) known.count++;
        else counts.set(`${phase}`, { phase, count: 1 });
      }
      next -= chunk.length;
    }
  }
  let most = { phase: [0, 0] as Point, count: 0 };
  for (const grid of counts.values()) if (grid.count > most.count) most = grid;
  return most.phase;
}

/** Splits cells into those that are on a grid, and all others. */
function splitAt(
  cells: PlacedCell[],
  phase: Point,
  library: CellLibrary,
): { inLine: PlacedCell[]; others: PlacedCell[] } {
  const [width, height] = siteOf(library);
  const [inLine, others]: PlacedCell[][] = [[], []];
  for (const cell of cells) {
    const corner = cornerOf(cell, library);
    const [left, bottom] = [corner[0] - phase[0], corner[1] - phase[1]];
    // Designs can have many millions of places, so this doesn't call anything for each.
    let outside = 0;
    const isOutside = cell.places.map((chunk) => new Uint8Array(chunk.length / 2));
    for (const [part, chunk] of cell.places.entries()) {
      const marks = isOutside[part];
      for (let i = 0; i < chunk.length; i += 2) {
        const across = (chunk[i] + left) / width;
        const up = (chunk[i + 1] + bottom) / height;
        const isInLine =
          Math.abs(across - Math.round(across)) < 1e-6 && Math.abs(up - Math.round(up)) < 1e-6;
        if (isInLine) continue;
        marks[i / 2] = 1;
        outside++;
      }
    }
    if (outside === 0) inLine.push(cell);
    else if (outside === cell.count) others.push(cell);
    else {
      for (const [side, list] of [inLine, others].entries()) {
        const places = new RecordList();
        for (const [part, chunk] of cell.places.entries()) {
          for (let i = 0; i < chunk.length; i += 2) {
            if (isOutside[part][i / 2] !== side) continue;
            const at = places.reserve(2);
            places.current[at] = chunk[i];
            places.current[at + 1] = chunk[i + 1];
          }
        }
        list.push({ ...cell, count: places.length / 2, places: [...places.chunks()] });
      }
    }
  }
  return { inLine, others };
}

/** Width of a site and height of a row, in grid units. */
export function siteOf({ tech: { site }, nmPerUnit }: CellLibrary): Point {
  return [site.width / nmPerUnit, site.height / nmPerUnit];
}

/** How far something is from the last line of a grid. */
function phaseOf(position: number, step: number): number {
  const phase = position - Math.floor(position / step + 1e-6) * step;
  return Math.round(phase * STEPS) / STEPS;
}

/** Finds groups of rows by where they are placed. */
export class GroupMap {
  /** The boxes around all places, with what reaches out of the rows. */
  readonly map: BoxMap;

  /** `margin` is how far from a group to list it, so that rounding can't make a ray miss one. */
  constructor(groups: RowGroup[], placed: Int32Array, margin = 0) {
    const boxes = new Int32Array((placed.length / PLACED_NUMBERS) * 4);
    for (let at = 0; at < placed.length; at += PLACED_NUMBERS) {
      const [x0, y0, x1, y1] = boxOfCopy(groups[placed[at + COPY_NUMBERS]].extent, placed, at);
      const box = [Math.floor(x0), Math.floor(y0), Math.ceil(x1), Math.ceil(y1)];
      boxes.set(box, (at / PLACED_NUMBERS) * 4);
    }
    this.map = new BoxMap(boxes, margin);
  }
}
