import {
  GRID_NUMBERS,
  SINGLE_NUMBERS,
  unpackReference,
  type GdsCell,
  type GdsFile,
  type Orientation,
} from "./parse";

/** Where a cell ends up: mirrored upside down, then rotated, then moved. */
export interface Placement extends Orientation {
  x: number;
  y: number;
}

export const UNMOVED: Placement = { mirrored: false, quarterTurns: 0, x: 0, y: 0 };

export interface Visitor {
  /** Called for every cell that is placed. Return false to not look inside. */
  enter?: (name: string, placement: Placement) => boolean;
  /** Called for every placed cell that draws something itself. */
  draw?: (cell: GdsCell, placement: Placement) => void;
  /** Called for everything that can't be placed: cells at odd angles or scaled, and paths. */
  skip?: (count: number) => void;
  /** Called for every placed cell that the file doesn't have. */
  miss?: (name: string) => void;
}

/** Visits everything in a cell and the cells inside it, in the outer cell's coordinates. */
export function walk(gds: GdsFile, name: string, visitor: Visitor, placement = UNMOVED): void {
  const cell = gds.cells.get(name);
  if (!cell) return visitor.miss?.(name);
  if (cell.shapes.size > 0) visitor.draw?.(cell, placement);
  if (cell.skippedPaths > 0) visitor.skip?.(cell.skippedPaths);

  const visit = (name: string, inner: Orientation, x: number, y: number) => {
    // Turning before mirroring is the same as turning the other way after it.
    const turns = placement.mirrored ? -inner.quarterTurns : inner.quarterTurns;
    const [placedX, placedY] = place(placement, x, y);
    const next = {
      mirrored: placement.mirrored !== inner.mirrored,
      quarterTurns: (placement.quarterTurns + turns + 4) % 4,
      x: placedX,
      y: placedY,
    };
    if (visitor.enter?.(name, next) ?? true) walk(gds, name, visitor, next);
  };

  for (const chunk of cell.references.single.chunks()) {
    for (let i = 0; i < chunk.length; i += SINGLE_NUMBERS) {
      const { name, orientation } = unpackReference(chunk[i]);
      if (orientation) visit(gds.names[name], orientation, chunk[i + 1], chunk[i + 2]);
      else visitor.skip?.(1);
    }
  }
  for (const chunk of cell.references.grids.chunks()) {
    for (let i = 0; i < chunk.length; i += GRID_NUMBERS) {
      const [bits, x, y, columns, rows, ...reach] = chunk.subarray(i, i + GRID_NUMBERS);
      const { name, orientation } = unpackReference(bits);
      if (!orientation) {
        visitor.skip?.(columns * rows);
        continue;
      }
      const [columnX, columnY] = [reach[0] / columns, reach[1] / columns];
      const [rowX, rowY] = [reach[2] / rows, reach[3] / rows];
      for (let row = 0; row < rows; row++) {
        for (let column = 0; column < columns; column++) {
          visit(
            gds.names[name],
            orientation,
            x + column * columnX + row * rowX,
            y + column * columnY + row * rowY,
          );
        }
      }
    }
  }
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

    const placed = new Map<number, number>();
    const count = (bits: number, copies: number) => {
      const { name } = unpackReference(bits);
      placed.set(name, (placed.get(name) ?? 0) + copies);
    };
    const { single, grids } = cell.references;
    for (const chunk of single.chunks()) {
      for (let i = 0; i < chunk.length; i += SINGLE_NUMBERS) count(chunk[i], 1);
    }
    for (const chunk of grids.chunks()) {
      for (let i = 0; i < chunk.length; i += GRID_NUMBERS) {
        count(chunk[i], chunk[i + 3] * chunk[i + 4]);
      }
    }
    let size = 0;
    for (const { count } of cell.shapes.values()) size += count;
    for (const [index, copies] of placed) {
      inner.add(names[index]);
      size += copies * sizeOf(names[index]);
    }
    sizes.set(name, size);
    return size;
  };
  for (const name of cells.keys()) sizeOf(name);
  return [...cells.keys()].filter((name) => !inner.has(name)).sort((a, b) => sizeOf(b) - sizeOf(a));
}

/** Moves a point from a cell to where the cell is placed. */
export function place(
  { mirrored, quarterTurns, x, y }: Placement,
  pointX: number,
  pointY: number,
): [x: number, y: number] {
  const up = mirrored ? -pointY : pointY;
  if (quarterTurns === 0) return [x + pointX, y + up];
  if (quarterTurns === 1) return [x - up, y + pointX];
  if (quarterTurns === 2) return [x - pointX, y - up];
  return [x + up, y - pointX];
}
