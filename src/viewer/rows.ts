import type { Orientation } from "@/gds/parse";
import { RecordList } from "@/gds/record-list";
import { combine, turn, type PlacedCell } from "@/gds/walk";

import type { CellLibrary } from "./cell-library";
import { turnBox, type Box } from "./drawings";
import { packOrientation } from "./macros";

/** How many places are enough to find the grid that cells are on. */
const SAMPLED_PLACES = 100_000;
/** Steps per grid unit when places are compared, so that rounding doesn't matter. */
const STEPS = 1e3;

type Point = [x: number, y: number];

/** The design or a macro, with what is placed directly in it. Inner macros come first in lists. */
interface PlacedBlock {
  name: string;
  standardCells: PlacedCell[];
  macros: PlacedCell[];
}

/** Copies of a block that lie on the rows in the same way. */
export interface Shift extends Orientation {
  /** How far they are from the last site and row, in grid units. */
  place: Point;
  count: number;
}

/**
 * Finds out in which ways the copies of each block lie on the rows. There are few, even if there are many
 * copies. The last block is the design.
 */
export function shiftsOf(blocks: PlacedBlock[], library: CellLibrary): Map<string, Shift[]> {
  const steps = siteOf(library);
  const found = new Map(blocks.map(({ name }) => [name, new Map<string, Shift>()]));
  const design = { mirrored: false, quarterTurns: 0, place: [0, 0] as Point, count: 1 };
  found.get(blocks.at(-1)!.name)!.set("", design);
  for (const { name, macros } of blocks.toReversed()) {
    for (const outer of found.get(name)!.values()) {
      for (const cell of macros) {
        const own = found.get(cell.name)!;
        const orientation = combine(outer, cell);
        const bits = packOrientation(orientation);
        for (const chunk of cell.places) {
          for (let i = 0; i < chunk.length; i += 2) {
            const [x, y] = turn(outer, chunk[i], chunk[i + 1]);
            const place = [x + outer.place[0], y + outer.place[1]].map((v, axis) =>
              phaseOf(v, steps[axis]),
            ) as Point;
            const key = `${bits},${place}`;
            const known = own.get(key);
            if (known) known.count += outer.count;
            else own.set(key, { ...orientation, place, count: outer.count });
          }
        }
      }
    }
  }
  return new Map([...found].map(([name, shifts]) => [name, [...shifts.values()]]));
}

/** Finds the grid that most standard cells are on, from a sample. Returns its line closest to 0. */
export function chooseRows(
  blocks: PlacedBlock[],
  shifts: Map<string, Shift[]>,
  library: CellLibrary,
): Point {
  const steps = siteOf(library);
  const total = blocks
    .flatMap(({ standardCells }) => standardCells)
    .reduce((sum, { count }) => sum + count, 0);
  const stride = Math.ceil(total / SAMPLED_PLACES) * 2;
  // Both axes together, or else it could be a grid that no cell is on.
  const counts = new Map<string, { place: Point; count: number }>();
  let next = 0;
  for (const { name, standardCells } of blocks) {
    for (const cell of standardCells) {
      const all = shifts
        .get(name)!
        .map((shift) => ({ shift, corner: cornerIn(cell, shift, library) }));
      for (const chunk of cell.places) {
        for (; next < chunk.length; next += stride) {
          for (const { shift, corner } of all) {
            if (!corner) continue;
            const place = turn(shift, chunk[next], chunk[next + 1]).map((v, axis) =>
              phaseOf(v + corner[axis], steps[axis]),
            ) as Point;
            const known = counts.get(`${place}`);
            if (known) known.count += shift.count;
            else counts.set(`${place}`, { place, count: shift.count });
          }
        }
        next -= chunk.length;
      }
    }
  }
  let most = { place: [0, 0] as Point, count: 0 };
  for (const grid of counts.values()) if (grid.count > most.count) most = grid;
  return most.place;
}

/**
 * Splits the standard cells of a block into those that are on the rows in all of its copies, and all
 * others.
 */
export function splitRows(
  cells: PlacedCell[],
  shifts: Shift[],
  rows: Point,
  library: CellLibrary,
): { inRows: PlacedCell[]; others: PlacedCell[] } {
  const [width, height] = siteOf(library);
  const [inRows, others]: PlacedCell[][] = [[], []];
  for (const cell of cells) {
    const checks = shifts.map((shift) => {
      const corner = cornerIn(cell, shift, library);
      if (!corner) return null;
      const [xx, yx] = turn(shift, 1, 0);
      const [xy, yy] = turn(shift, 0, 1);
      return { xx, xy, yx, yy, left: corner[0] - rows[0], bottom: corner[1] - rows[1] };
    });
    if (checks.includes(null)) {
      others.push(cell);
      continue;
    }
    // Designs can have many millions of places, so this doesn't call anything for each.
    let outside = 0;
    const isOutside = cell.places.map((chunk) => new Uint8Array(chunk.length / 2));
    for (const [part, chunk] of cell.places.entries()) {
      const marks = isOutside[part];
      for (const { xx, xy, yx, yy, left, bottom } of checks as NonNullable<(typeof checks)[0]>[]) {
        for (let i = 0; i < chunk.length; i += 2) {
          const across = (chunk[i] * xx + chunk[i + 1] * xy + left) / width;
          const up = (chunk[i] * yx + chunk[i + 1] * yy + bottom) / height;
          const isInLine =
            Math.abs(across - Math.round(across)) < 1e-6 && Math.abs(up - Math.round(up)) < 1e-6;
          if (isInLine || marks[i / 2]) continue;
          marks[i / 2] = 1;
          outside++;
        }
      }
    }
    if (outside === 0) inRows.push(cell);
    else if (outside === cell.count) others.push(cell);
    else {
      for (const [side, list] of [inRows, others].entries()) {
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
  return { inRows, others };
}

/** From the place of a cell to the lower left corner of its space, or null if it stands upright. */
function cornerIn(cell: PlacedCell, shift: Shift, { cells }: CellLibrary): Point | null {
  const orientation = combine(shift, cell);
  if (orientation.quarterTurns % 2 === 1) return null;
  const { corner, space } = cells.get(cell.name)!;
  const [left, bottom] = corner;
  const box: Box = [left, bottom, left + space[0], bottom + space[1]];
  const [x, y] = turnBox(orientation, box, 0);
  return [x + shift.place[0], y + shift.place[1]];
}

/** Width of a site and height of a row, in grid units. */
function siteOf({ tech: { site }, nmPerUnit }: CellLibrary): Point {
  return [site.width / nmPerUnit, site.height / nmPerUnit];
}

/** How far something is from the last line of a grid. */
function phaseOf(position: number, step: number): number {
  const phase = position - Math.floor(position / step + 1e-6) * step;
  return Math.round(phase * STEPS) / STEPS;
}
