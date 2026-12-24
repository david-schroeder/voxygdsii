import type { GdsFile, GdsPolygon, GdsReference } from "./parse";

/** Where a cell ends up: mirrored upside down, then rotated, then moved. */
export interface Placement {
  mirrored: boolean;
  /** Counterclockwise, in steps of 90°. */
  quarterTurns: number;
  x: number;
  y: number;
}

export const UNMOVED: Placement = { mirrored: false, quarterTurns: 0, x: 0, y: 0 };

export interface Visitor {
  /** Called for every cell that is placed. Return false to not look inside. */
  enter?: (name: string, placement: Placement) => boolean;
  /**
   * Called with what every placed cell draws itself. Copies of a cell pass the same array.
   */
  polygons: (polygons: GdsPolygon[], placement: Placement) => void;
  /** Called for everything that can't be placed: odd angles, scaled or missing cells, paths. */
  skip: (count: number) => void;
}

/** Visits everything in a cell and the cells inside it, in the outer cell's coordinates. */
export function walk(gds: GdsFile, name: string, visitor: Visitor, placement = UNMOVED): void {
  const cell = gds.cells.get(name);
  if (!cell) return visitor.skip(1);
  if (cell.polygons.length > 0) visitor.polygons(cell.polygons, placement);
  if (cell.skippedPaths) visitor.skip(cell.skippedPaths);

  for (const reference of cell.references) {
    const { columns, rows, columnStep, rowStep } = reference;
    const inner = placementOf(reference);
    if (!inner) {
      visitor.skip(columns * rows);
      continue;
    }
    for (let row = 0; row < rows; row++) {
      for (let column = 0; column < columns; column++) {
        const [x, y] = place(
          placement,
          reference.x + column * columnStep[0] + row * rowStep[0],
          reference.y + column * columnStep[1] + row * rowStep[1],
        );
        // Turning before mirroring is the same as turning the other way after it.
        const turns = placement.mirrored ? -inner.quarterTurns : inner.quarterTurns;
        const next = {
          mirrored: placement.mirrored !== inner.mirrored,
          quarterTurns: (placement.quarterTurns + turns + 4) % 4,
          x,
          y,
        };
        if (visitor.enter?.(reference.name, next) ?? true) {
          walk(gds, reference.name, visitor, next);
        }
      }
    }
  }
}

/** The names of the cells that no other cell contains, from the largest to the smallest. */
export function topCells({ cells }: GdsFile): string[] {
  const inner = new Set(
    [...cells.values()].flatMap(({ references }) => references.map(({ name }) => name)),
  );
  const sizes = new Map<string, number>();
  // Counts everything that a cell draws, including the cells in it.
  const sizeOf = (name: string): number => {
    const known = sizes.get(name);
    if (known !== undefined) return known;
    // In case that a damaged file has a cell inside itself.
    sizes.set(name, 0);
    const cell = cells.get(name);
    if (!cell) return 0;
    let size = cell.polygons.length;
    for (const { name, columns, rows } of cell.references) size += columns * rows * sizeOf(name);
    sizes.set(name, size);
    return size;
  };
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

function placementOf({ mirrored, angle, scale, x, y }: GdsReference): Placement | null {
  const quarterTurns = Math.round(angle / 90);
  if (Math.abs(angle - quarterTurns * 90) > 1e-6 || Math.abs(scale - 1) > 1e-9) return null;
  return { mirrored, quarterTurns: ((quarterTurns % 4) + 4) % 4, x, y };
}
