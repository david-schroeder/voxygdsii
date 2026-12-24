import type { Rect } from "@/gds/rects";

import { rectsOn, type CellInfo, type CellLibrary } from "./cell-library";
import { SITE_SHIFT, unpackCell } from "./layout";

/**
 * Finds shapes on one layer that can't be seen because they are inside the cells' own metal. For
 * example, routed designs draw the lowest power rails twice: once as a wire and once in every cell.
 */
export class CellCover {
  /** Cells that have the layer, as in `Layout.cells`, sorted by row and then by site. */
  private readonly cells: Uint32Array;
  /** Where the cells of each row start. One more at the end has the number of cells. */
  private readonly starts: Uint32Array;
  private readonly infos: CellInfo[];
  /** By the index of the cell. */
  private readonly rects: Rect[][];
  private readonly site: number;
  private readonly row: number;

  /**
   * Takes two numbers per cell, like those in `Layout.cells`. `origin` is the corner of the first
   * site, from the design's origin.
   */
  constructor(
    library: CellLibrary,
    placed: ArrayLike<number>,
    layer: number,
    private readonly origin: { x: number; y: number },
  ) {
    this.infos = [...library.cells.values()];
    this.rects = this.infos.map((info) => rectsOn(library, info, layer));
    this.site = library.tech.site.width / library.nmPerUnit;
    this.row = library.tech.site.height / library.nmPerUnit;

    const hasLayer = (i: number) => this.rects[unpackCell(placed[i]).index].length > 0;
    let rowCount = 0;
    for (let i = 1; i < placed.length; i += 2) rowCount = Math.max(rowCount, placed[i] + 1);
    this.starts = new Uint32Array(rowCount + 1);
    for (let i = 0; i < placed.length; i += 2) if (hasLayer(i)) this.starts[placed[i + 1] + 1]++;
    for (let row = 0; row < rowCount; row++) this.starts[row + 1] += this.starts[row];
    this.cells = new Uint32Array(this.starts[rowCount]);
    const next = this.starts.slice();
    for (let i = 0; i < placed.length; i += 2) {
      if (hasLayer(i)) this.cells[next[placed[i + 1]]++] = placed[i];
    }
    // The site is in the highest bits.
    for (let row = 0; row < rowCount; row++) {
      this.cells.subarray(this.starts[row], this.starts[row + 1]).sort();
    }
  }

  /** Whether cells hide a box. Its position is in grid units from the design's origin. */
  hides(x0: number, y0: number, x1: number, y1: number): boolean {
    const bottom = y0 - this.origin.y;
    const top = y1 - this.origin.y;
    // Power rails lie between two rows, and the cells of both draw them.
    const first = Math.floor(bottom / this.row);
    const last = Math.ceil(top / this.row) - 1;
    if (last - first > 1) return false;
    const [left, right] = [x0 - this.origin.x, x1 - this.origin.x];
    return (
      this.rowHides(first, left, bottom, right, top) ||
      (last > first && this.rowHides(last, left, bottom, right, top))
    );
  }

  /** Whether the cells of one row hide a box, each the part of it in its own space. */
  private rowHides(row: number, x0: number, y0: number, x1: number, y1: number): boolean {
    const { cells, starts } = this;
    if (row < 0 || row + 1 >= starts.length) return false;
    let x = x0;
    for (let i = this.lastBefore(row, x0); i < starts[row + 1] && x < x1; i++) {
      if (i < starts[row]) return false;
      const { site, index, flipX, flipY } = unpackCell(cells[i]);
      const [width, height] = this.infos[index].space;
      const start = site * this.site;
      if (start > x || start + width <= x) return false;
      const end = Math.min(x1, start + width);
      const part = {
        x0: x - start,
        x1: end - start,
        y0: y0 - row * this.row,
        y1: y1 - row * this.row,
      };
      if (flipX) [part.x0, part.x1] = [width - part.x1, width - part.x0];
      if (flipY) [part.y0, part.y1] = [height - part.y1, height - part.y0];
      if (!isCovered(part, this.rects[index], 0)) return false;
      x = end;
    }
    return x >= x1;
  }

  /** The last cell of a row that starts at or before x, or the one before the row. */
  private lastBefore(row: number, x: number): number {
    const site = Math.floor(x / this.site);
    let [low, high] = [this.starts[row], this.starts[row + 1]];
    while (low < high) {
      const middle = (low + high) >> 1;
      if (this.cells[middle] >>> SITE_SHIFT <= site) low = middle + 1;
      else high = middle;
    }
    return low - 1;
  }
}

/** Whether the rectangles from `next` on cover all of a box together. */
function isCovered({ x0, y0, x1, y1 }: Rect, rects: Rect[], next: number): boolean {
  for (let i = next; i < rects.length; i++) {
    const rect = rects[i];
    if (rect.x0 >= x1 || rect.x1 <= x0 || rect.y0 >= y1 || rect.y1 <= y0) continue;
    // The others have to cover what lies beside this one.
    const [left, right] = [Math.max(x0, rect.x0), Math.min(x1, rect.x1)];
    const isRest = (x0: number, y0: number, x1: number, y1: number) =>
      x0 >= x1 || y0 >= y1 || isCovered({ x0, y0, x1, y1 }, rects, i + 1);
    return (
      isRest(x0, y0, left, y1) &&
      isRest(right, y0, x1, y1) &&
      isRest(left, y0, right, rect.y0) &&
      isRest(left, rect.y1, right, y1)
    );
  }
  return false;
}
