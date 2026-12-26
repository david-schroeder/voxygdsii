import type { Orientation } from "@/gds/parse";
import type { PlacedCell } from "@/gds/walk";

import { BoxMap } from "./box-map";
import type { CellInfo, CellLibrary } from "./cell-library";
import { turnBox, type Box } from "./drawings";
import { packOrientation, unpackOrientation } from "./macros";

/**
 * Numbers per standard cell that is off the rows: its kind and how it is turned, and the lower left
 * corner of the space that it takes up.
 */
export const FLAT_NUMBERS = 3;
const ORIENTATION_BITS = 3;

/** Lists standard cells that are off the rows. Their places count from the given corner. */
export function listFlatCells(
  placed: PlacedCell[],
  library: CellLibrary,
  corner: readonly [x: number, y: number],
): Int32Array {
  const list = new Int32Array(placed.reduce((sum, { count }) => sum + count, 0) * FLAT_NUMBERS);
  let next = 0;
  for (const cell of placed) {
    const info = library.cells.get(cell.name)!;
    const kind = (info.index << ORIENTATION_BITS) | packOrientation(cell);
    const [left, bottom] = turnBox(cell, spaceIn(info), 0);
    for (const chunk of cell.places) {
      for (let i = 0; i < chunk.length; i += 2) {
        list[next++] = kind;
        list[next++] = chunk[i] + left - corner[0];
        list[next++] = chunk[i + 1] + bottom - corner[1];
      }
    }
  }
  return list;
}

/** The space that a kind of cell takes up, from its own origin. */
export function spaceIn({ corner: [left, bottom], space: [width, height] }: CellInfo): Box {
  return [left, bottom, left + width, bottom + height];
}

/** Finds the standard cells that are off the rows, in the design or in a macro. */
export class FlatCells {
  private map: BoxMap | null = null;

  /** Takes the kinds of standard cells by index. */
  constructor(
    private readonly list: Int32Array,
    private readonly kinds: { info: CellInfo }[],
  ) {}

  get count(): number {
    return this.list.length / FLAT_NUMBERS;
  }

  at(index: number): { kind: number; orientation: Orientation } {
    const bits = this.list[index * FLAT_NUMBERS];
    return { kind: bits >> ORIENTATION_BITS, orientation: unpackOrientation(bits) };
  }

  spaceOf(index: number): Box {
    const { kind, orientation } = this.at(index);
    const [, x, y] = this.list.subarray(index * FLAT_NUMBERS, (index + 1) * FLAT_NUMBERS);
    const [width, height] = this.kinds[kind].info.space;
    const isUpright = orientation.quarterTurns % 2 === 1;
    return [x, y, x + (isUpright ? height : width), y + (isUpright ? width : height)];
  }

  /** Visits the cells whose space is not farther from a box than the margin. Some can come twice. */
  find([x0, y0, x1, y1]: Box, margin: number, visit: (index: number) => void): void {
    if (this.count === 0) return;
    // Only the first click or so needs this.
    this.map ??= new BoxMap(
      Int32Array.from(Array.from({ length: this.count }, (_, i) => this.spaceOf(i)).flat()),
    );
    this.map.find([x0 - margin, y0 - margin, x1 + margin, y1 + margin], visit);
  }
}
