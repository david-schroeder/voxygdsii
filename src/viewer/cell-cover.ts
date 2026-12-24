import type { Rect } from "@/gds/rects";

import { rectsOn, type CellInfo, type CellLibrary } from "./cell-library";
import { unpackCell } from "./layout";

/**
 * Finds shapes that can't be seen because they are inside the cells' own metal. For example,
 * routed designs draw the lowest power rails twice: once as a wire and once in every cell.
 */
export class CellCover {
  /** Cells by row and site, as row * 2 ** 32 + the packed cell. */
  private readonly sorted: Float64Array;
  private readonly infos: CellInfo[];
  private readonly site: number;
  private readonly row: number;
  private readonly rects = new Map<number, Rect[]>();

  /** Takes two numbers per cell, like those in `Layout.cells`. */
  constructor(
    private readonly library: CellLibrary,
    cells: ArrayLike<number>,
  ) {
    this.infos = [...library.cells.values()];
    this.site = library.tech.site.width / library.nmPerUnit;
    this.row = library.tech.site.height / library.nmPerUnit;
    this.sorted = new Float64Array(cells.length / 2);
    for (let i = 0; i < this.sorted.length; i++) {
      this.sorted[i] = cells[i * 2 + 1] * 2 ** 32 + (cells[i * 2] >>> 0);
    }
    this.sorted.sort();
  }

  /** Whether cells hide a box. Its position is in grid units from the corner of the first site. */
  hides(layer: number, box: Rect): boolean {
    // Power rails lie between two rows, and the cells of both draw them.
    const first = Math.floor(box.y0 / this.row);
    const last = Math.ceil(box.y1 / this.row) - 1;
    if (last - first > 1) return false;
    return this.rowHides(first, layer, box) || (last > first && this.rowHides(last, layer, box));
  }

  /** Whether the cells of one row hide a box, each the part of it in its own space. */
  private rowHides(row: number, layer: number, { x0, y0, x1, y1 }: Rect): boolean {
    let x = x0;
    for (let i = this.lastBefore(row, x0); i < this.sorted.length && x < x1; i++) {
      if (i < 0 || Math.floor(this.sorted[i] / 2 ** 32) !== row) return false;
      const { site, index, flipX, flipY } = unpackCell(this.sorted[i] % 2 ** 32);
      const info = this.infos[index];
      const [width, height] = info.space;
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
      if (!isCovered(part, this.rectsOn(info, layer), 0)) return false;
      x = end;
    }
    return x >= x1;
  }

  /** The last cell of a row that starts at or before x. It can also be one of another row. */
  private lastBefore(row: number, x: number): number {
    const site = Math.floor(x / this.site);
    if (row < 0 || site < 0) return -1;
    // Larger than any cell at that site.
    const key = row * 2 ** 32 + (site + 1) * CELLS_PER_SITE;
    let [low, high] = [0, this.sorted.length];
    while (low < high) {
      const middle = (low + high) >> 1;
      if (this.sorted[middle] < key) low = middle + 1;
      else high = middle;
    }
    return low - 1;
  }

  private rectsOn(info: CellInfo, layer: number): Rect[] {
    const key = info.index * 256 + layer;
    let rects = this.rects.get(key);
    if (!rects) this.rects.set(key, (rects = rectsOn(this.library, info, layer)));
    return rects;
  }
}

/** How far apart packed cells are that are one site apart. */
const CELLS_PER_SITE = 2 ** 14;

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
