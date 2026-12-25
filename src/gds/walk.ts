import {
  GRID_NUMBERS,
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
  /** How many places there are. */
  count: number;
  /** x, y of its origin at each place, in several parts. */
  places: Int32Array[];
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
  // Cells are added after those inside them, so in reverse, outer cells come first.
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
  const addPlaces = (name: string, orientation: Orientation, places: Int32Array[]) => {
    const group = groups.get(name)!;
    const index = orientation.quarterTurns + (orientation.mirrored ? 4 : 0);
    const cell = cells.get(name) ?? null;
    const { places: known } = (group[index] ??= {
      ...{ ...orientation, name, cell, count: 0, places: [] },
    });
    for (const part of places) known.push(part);
    group[index].count += places.reduce((sum, { length }) => sum + length / 2, 0);
  };
  addPlaces(top, { mirrored: false, quarterTurns: 0 }, [new Int32Array(2)]);
  let skipped = 0;
  for (const name of [...order].reverse()) {
    for (const outer of groups.get(name)!.filter(Boolean)) {
      placed.push(outer);
      const { cell, count } = outer;
      if (!cell || isClosed(name)) continue;
      skipped += count * cell.skippedPaths;
      for (const [bits, inner] of placesIn(cell)) {
        const { name: index, orientation } = unpackReference(bits);
        if (!orientation) {
          skipped += (count * inner.length) / 2;
          continue;
        }
        // The outermost cell isn't moved, so its lists don't have to be copied.
        const places = name === top ? [...inner.chunks()] : movePlaces(inner.chunks(), outer);
        addPlaces(names[index], combine(outer, orientation), places);
      }
    }
  }
  return { placed, skipped };
}

/** Takes what is placed inside a cell to all places of that cell. */
export function placeInside(inner: PlacedCell[], outer: PlacedCell[]): PlacedCell[] {
  return outer.flatMap((cell) =>
    inner.map((own) => ({
      ...{ ...own, ...combine(cell, own), count: own.count * cell.count },
      places: movePlaces(own.places, cell),
    })),
  );
}

/** All places of the cells inside a cell, by cell and orientation. Takes grids apart. */
function* placesIn({ references }: GdsCell): Generator<[bits: number, places: RecordList]> {
  yield* references.single;
  for (const chunk of references.grids.chunks()) {
    for (let i = 0; i < chunk.length; i += GRID_NUMBERS) {
      const [bits, x, y, columns, rows, ...reach] = chunk.subarray(i, i + GRID_NUMBERS);
      const [columnX, columnY] = [reach[0] / columns, reach[1] / columns];
      const [rowX, rowY] = [reach[2] / rows, reach[3] / rows];
      const places = new RecordList();
      for (let row = 0; row < rows; row++) {
        for (let column = 0; column < columns; column++) {
          const at = places.reserve(2);
          places.current[at] = x + column * columnX + row * rowX;
          places.current[at + 1] = y + column * columnY + row * rowY;
        }
      }
      yield [bits, places];
    }
  }
}

/** Moves places inside a cell to every place of the cell itself. */
function movePlaces(inner: Iterable<Int32Array>, outer: PlacedCell): Int32Array[] {
  const moved = new RecordList();
  for (const chunk of inner) {
    for (let i = 0; i < chunk.length; i += 2) {
      const [x, y] = turn(outer, chunk[i], chunk[i + 1]);
      for (const places of outer.places) {
        const at = moved.reserve(places.length);
        const { current } = moved;
        for (let j = 0; j < places.length; j += 2) {
          current[at + j] = places[j] + x;
          current[at + j + 1] = places[j + 1] + y;
        }
      }
    }
  }
  return [...moved.chunks()];
}

/** How often a cell places others, by the index of their name. */
export function copiesIn({ references: { single, grids } }: GdsCell): Map<number, number> {
  const copies = new Map<number, number>();
  const add = (bits: number, count: number) => {
    const { name } = unpackReference(bits);
    copies.set(name, (copies.get(name) ?? 0) + count);
  };
  for (const [bits, places] of single) add(bits, places.length / 2);
  for (const chunk of grids.chunks()) {
    for (let i = 0; i < chunk.length; i += GRID_NUMBERS) add(chunk[i], chunk[i + 3] * chunk[i + 4]);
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
export function combine(outer: Orientation, inner: Orientation): Orientation {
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

/** The reverse of `turn`. */
export function turnBack(
  { mirrored, quarterTurns }: Orientation,
  x: number,
  y: number,
): [x: number, y: number] {
  const [across, up] = turn({ mirrored: false, quarterTurns: (4 - quarterTurns) % 4 }, x, y);
  return [across, mirrored ? -up : up];
}
