import type { Orientation } from "@/gds/parse";

import type { CellInfo } from "./cell-library";
import type { Box } from "./drawings";
import { unpackCell } from "./layout";
import { siteOf, type RowGroup } from "./rows";
import type { StoredLayout } from "./stored-layout";
import { firstWhere } from "./tiled-shapes";

/** The cells in some rows. */
export interface CopiedRows {
  /** The first of the rows. */
  row: number;
  /** The number of the first cell in each row. */
  firsts: Uint32Array;
  /** Where each row starts in `cells`. One more at the end has the length. */
  starts: Uint32Array;
  /** As in `StoredLayout.cells`. */
  cells: Uint32Array;
}

/**
 * Finds the standard cells in a group of rows. Their numbers are those in `StoredLayout.cells`, and rows
 * count from the first one of the group. Boxes count from the corner of its first site.
 */
export class RowCells {
  private readonly width: number;
  private readonly height: number;
  private readonly overhang: { x: number; y: number };
  /** The number of its first cell. */
  readonly first: number;

  /** Takes the kinds of standard cells by index. */
  constructor(
    private readonly stored: Pick<StoredLayout, "layout" | "rows" | "cells">,
    private readonly kinds: { info: CellInfo }[],
    readonly group: RowGroup,
  ) {
    const { library } = stored.layout;
    [this.width, this.height] = siteOf(library);
    this.overhang = library.overhang;
    this.first = stored.rows[group.firstRow];
  }

  /** The first cell of a row, and the one after its last. */
  cellsIn(row: number): [first: number, end: number] {
    const { rows } = this.stored;
    const at = this.group.firstRow + row;
    return [rows[at], rows[at + 1]];
  }

  /** The row that a cell is in. */
  rowOf(index: number): number {
    const { firstRow, rowCount } = this.group;
    const { rows } = this.stored;
    return firstWhere(0, rowCount, (row) => rows[firstRow + row + 1] > index);
  }

  /** Visits the cells whose shapes can reach into a box. */
  find(box: Box, visit: (index: number, row: number) => void): void {
    const [first, end] = this.rowsAt(box);
    for (let row = first; row < end; row++) {
      const [from, to] = this.rangeIn(row, box);
      for (let i = from; i < to; i++) visit(i, row);
    }
  }

  /** Copies those cells row by row. Returns null if there are none. */
  copyIn(box: Box): CopiedRows | null {
    const [first, end] = this.rowsAt(box);
    if (first >= end) return null;
    const firsts = new Uint32Array(end - first);
    const starts = new Uint32Array(end - first + 1);
    for (let i = 0; i < firsts.length; i++) {
      const [from, to] = this.rangeIn(first + i, box);
      firsts[i] = from;
      starts[i + 1] = starts[i] + Math.max(to - from, 0);
    }
    const count = starts[firsts.length];
    if (count === 0) return null;
    const cells = new Uint32Array(count);
    for (let i = 0; i < firsts.length; i++) {
      const length = starts[i + 1] - starts[i];
      cells.set(this.stored.cells.subarray(firsts[i], firsts[i] + length), starts[i]);
    }
    return { row: first, firsts, starts, cells };
  }

  /** The rows with cells that can reach into a box. */
  private rowsAt([, y0, , y1]: Box): [first: number, end: number] {
    const { height, overhang, group } = this;
    const last = Math.min(Math.floor((y1 + overhang.y) / height), group.rowCount - 1);
    return [Math.max(Math.floor((y0 - overhang.y) / height), 0), last + 1];
  }

  /** The cells of a row that can reach into a box. */
  private rangeIn(row: number, [x0, , x1]: Box): [first: number, end: number] {
    const { width, overhang } = this;
    const { cells } = this.stored;
    const [first, end] = this.cellsIn(row);
    if (first === end) return [first, first];
    const nextAfter = (from: number, x: number) =>
      firstWhere(from, end, (index) => unpackCell(cells[index]).site * width > x);
    // Cells don't overlap, so of those that start before the box, only the last can reach into it.
    const from = Math.max(nextAfter(first, x0 - overhang.x) - 1, first);
    return [from, nextAfter(from, x1 + overhang.x)];
  }

  kindOf(index: number): number {
    return unpackCell(this.stored.cells[index]).index;
  }

  /** Whether a cell is upside down in its row. */
  isFlipped(index: number): boolean {
    return unpackCell(this.stored.cells[index]).flipY;
  }

  orientationOf(index: number): Orientation {
    const { flipX, flipY } = unpackCell(this.stored.cells[index]);
    // Half a turn flips both ways, and mirroring flips once more upside down.
    return { mirrored: flipX !== flipY, quarterTurns: flipX ? 2 : 0 };
  }

  /** The space that a cell takes up. */
  spaceOf(index: number, row: number): Box {
    const { site, index: kind } = unpackCell(this.stored.cells[index]);
    const [width, height] = this.kinds[kind].info.space;
    const [x, y] = [site * this.width, row * this.height];
    return [x, y, x + width, y + height];
  }

  /** Returns a function that turns boxes in a cell into those where it is placed. */
  placeIn(index: number, row: number): (box: Box) => Box {
    const { flipX, flipY } = unpackCell(this.stored.cells[index]);
    const [left, bottom, right, top] = this.spaceOf(index, row);
    return ([x0, y0, x1, y1]) => [
      flipX ? right - x1 : left + x0,
      flipY ? top - y1 : bottom + y0,
      flipX ? right - x0 : left + x1,
      flipY ? top - y0 : bottom + y1,
    ];
  }
}
