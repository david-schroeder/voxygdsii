import {
  GRID_NUMBERS,
  SINGLE_NUMBERS,
  unpackReference,
  type GdsCell,
  type GdsFile,
  type Orientation,
} from "./parse";
import { RecordList } from "./record-list";

/** A cell, and all places where it has the same orientation. */
export interface PlacedCell extends Orientation {
  name: string;
  /** Null if the file doesn't have it. */
  cell: GdsCell | null;
  /** x, y of its origin. */
  places: RecordList;
}

/**
 * Finds all places of a cell and the cells inside it, in the outer cell's coordinates. Outer
 * cells come before those inside them. Doesn't look into those that `isClosed` returns true for.
 *
 * Flat designs place the same few cells millions of times, so this collects their places
 * instead of going into each of them. `skipped` counts everything that can't be placed: cells at
 * odd angles or scaled, and paths.
 */
export function placeCells(
  { cells, names }: GdsFile,
  top: string,
  isClosed: (name: string) => boolean = () => false,
): { placed: PlacedCell[]; skipped: number } {
  // Cells that are complete come last, so in reverse, outer cells come first.
  const order = new Set<string>();
  const started = new Set<string>();
  const visit = (name: string) => {
    if (started.has(name)) return;
    started.add(name);
    const cell = cells.get(name);
    if (cell && !isClosed(name)) for (const inner of copiesIn(cell).keys()) visit(names[inner]);
    order.add(name);
  };
  visit(top);

  const placed: PlacedCell[] = [];
  const groups = new Map([...order].map((name) => [name, [] as PlacedCell[]]));
  const groupOf = (name: string, orientation: Orientation): PlacedCell => {
    const group = groups.get(name)!;
    const index = orientation.quarterTurns + (orientation.mirrored ? 4 : 0);
    const cell = cells.get(name) ?? null;
    return (group[index] ??= { ...orientation, name, cell, places: new RecordList() });
  };
  groupOf(top, { mirrored: false, quarterTurns: 0 }).places.append([0, 0]);
  let skipped = 0;
  for (const name of [...order].reverse()) {
    for (const outer of groups.get(name)!.filter(Boolean)) {
      placed.push(outer);
      const { cell, places } = outer;
      if (!cell || isClosed(name)) continue;
      const outerPlaces = [...places.chunks()];
      const copies = places.length / 2;
      skipped += cell.skippedPaths * copies;
      // The first number of a reference is the same for all with the same cell and orientation.
      const targets = new Map<number, RecordList | null>();
      eachReference(cell, (bits, x, y) => {
        let target = targets.get(bits);
        if (target === undefined) {
          const { name, orientation } = unpackReference(bits);
          target = orientation && groupOf(names[name], combine(outer, orientation)).places;
          targets.set(bits, target);
        }
        if (!target) {
          skipped += copies;
          return;
        }
        const [movedX, movedY] = turn(outer, x, y);
        for (const chunk of outerPlaces) {
          for (let i = 0; i < chunk.length; i += 2) {
            const at = target.reserve(2);
            target.current[at] = chunk[i] + movedX;
            target.current[at + 1] = chunk[i + 1] + movedY;
          }
        }
      });
    }
  }
  return { placed, skipped };
}

/** Calls back for every cell that is placed in another one, also for every one of a grid. */
function eachReference(
  { references }: GdsCell,
  visit: (bits: number, x: number, y: number) => void,
): void {
  for (const chunk of references.single.chunks()) {
    for (let i = 0; i < chunk.length; i += SINGLE_NUMBERS) {
      visit(chunk[i], chunk[i + 1], chunk[i + 2]);
    }
  }
  for (const chunk of references.grids.chunks()) {
    for (let i = 0; i < chunk.length; i += GRID_NUMBERS) {
      const [bits, x, y, columns, rows, ...reach] = chunk.subarray(i, i + GRID_NUMBERS);
      const [columnX, columnY] = [reach[0] / columns, reach[1] / columns];
      const [rowX, rowY] = [reach[2] / rows, reach[3] / rows];
      for (let row = 0; row < rows; row++) {
        for (let column = 0; column < columns; column++) {
          visit(bits, x + column * columnX + row * rowX, y + column * columnY + row * rowY);
        }
      }
    }
  }
}

/** How often a cell places others, by the index of their name. */
function copiesIn({ references: { single, grids } }: GdsCell): Map<number, number> {
  const copies = new Map<number, number>();
  const count = (bits: number, more: number) => {
    const { name } = unpackReference(bits);
    copies.set(name, (copies.get(name) ?? 0) + more);
  };
  // The same cell often comes many times in a row.
  let [last, repeats] = [0, 0];
  for (const chunk of single.chunks()) {
    for (let i = 0; i < chunk.length; i += SINGLE_NUMBERS) {
      if (chunk[i] !== last) {
        if (repeats > 0) count(last, repeats);
        [last, repeats] = [chunk[i], 0];
      }
      repeats++;
    }
  }
  if (repeats > 0) count(last, repeats);
  for (const chunk of grids.chunks()) {
    for (let i = 0; i < chunk.length; i += GRID_NUMBERS)
      count(chunk[i], chunk[i + 3] * chunk[i + 4]);
  }
  return copies;
}

/** The names of the cells that no other cell contains, from the largest to the smallest. */
export function topCells({ cells, names }: GdsFile): string[] {
  const inner = new Set<string>();
  const sizes = new Map<string, number>();
  // Counts everything that a cell draws, including the cells in it.
  const sizeOf = (name: string): number => {
    const known = sizes.get(name);
    if (known !== undefined) return known;
    // In case that a damaged file has a cell inside itself.
    sizes.set(name, 0);
    const cell = cells.get(name);
    if (!cell) return 0;

    let size = 0;
    for (const { count } of cell.shapes.values()) size += count;
    for (const [index, copies] of copiesIn(cell)) {
      inner.add(names[index]);
      size += copies * sizeOf(names[index]);
    }
    sizes.set(name, size);
    return size;
  };
  for (const name of cells.keys()) sizeOf(name);
  return [...cells.keys()].filter((name) => !inner.has(name)).sort((a, b) => sizeOf(b) - sizeOf(a));
}

/** The orientation of a cell inside another one that is turned itself. */
function combine(outer: Orientation, inner: Orientation): Orientation {
  // Turning before mirroring is the same as turning the other way after it.
  const turns = outer.mirrored ? -inner.quarterTurns : inner.quarterTurns;
  return {
    mirrored: outer.mirrored !== inner.mirrored,
    quarterTurns: (outer.quarterTurns + turns + 4) % 4,
  };
}

/** Mirrors and turns a point. Add the place of its cell to move it there. */
export function turn(
  { mirrored, quarterTurns }: Orientation,
  x: number,
  y: number,
): [x: number, y: number] {
  const up = mirrored ? -y : y;
  if (quarterTurns === 0) return [x, up];
  if (quarterTurns === 1) return [-up, x];
  if (quarterTurns === 2) return [-x, -up];
  return [up, -x];
}
