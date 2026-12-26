import type { Rect } from "@/gds/rects";

import { rectsOn, type CellInfo, type CellLibrary } from "./cell-library";
import type { Box } from "./drawings";
import { SITE_SHIFT, unpackCell } from "./layout";

/** Standard cells in rows on one grid. */
export interface CoveringRows {
  /** The corner of the first site, from the design's origin. */
  origin: { x: number; y: number };
  /** Two numbers per cell, as in `Layout.cells`. */
  cells: Int32Array;
}

/**
 * Finds shapes on one layer that can't be seen because they are inside the cells' own metal. For
 * example, routed designs draw the lowest power rails twice: once as a wire and once in every cell.
 */
export class CellCover {
  /** Cells that have the layer, as in `Layout.cells`, sorted by row and then by site. */
  private readonly cells: Uint32Array;
  /** Where the cells of each row start. One more at the end has the number of cells. */
  private readonly starts: Uint32Array;
  /**
   * Every row is cut into equal stretches. For each, the last cell that starts in one before it, or
   * the one before the row. There are about as many stretches as cells, so that finding a cell takes
   * a step or two.
   */
  private readonly before: Int32Array;
  private readonly stretch: number;
  private readonly perRow: number;
  private readonly infos: CellInfo[];
  /** By the index of the cell. */
  private readonly rects: Rect[][];
  private readonly site: number;
  private readonly row: number;
  /**
   * By y in the space of a cell, counted from `lowest`: up to where any of the cells has something,
   * without a gap. Most boxes reach past that, so there is no need to look for the cells there.
   */
  private readonly reach: Int32Array;
  /** The same for each kind of cell on its own, one after the other. Every other one is upside down. */
  private readonly reachOfKind: Int32Array;
  /** By the index of the cell. */
  private readonly widths: Float64Array;
  private readonly lowest: number;
  private readonly origin: { x: number; y: number };

  constructor(library: CellLibrary, { origin, cells: placed }: CoveringRows, layer: number) {
    this.origin = origin;
    this.infos = [...library.cells.values()];
    this.rects = this.infos.map((info) => rectsOn(library, info, layer));
    this.site = library.tech.site.width / library.nmPerUnit;
    this.row = library.tech.site.height / library.nmPerUnit;
    this.widths = Float64Array.from(this.infos, ({ space }) => space[0]);
    const found = this.findReach();
    this.lowest = found.lowest;
    this.reach = found.reach;
    this.reachOfKind = found.reachOfKind;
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
    let lastSite = 0;
    for (const cell of this.cells) lastSite = Math.max(lastSite, cell >>> SITE_SHIFT);
    // The list may only have cells of some rows.
    let usedRows = 0;
    for (let row = 0; row < rowCount; row++) {
      if (this.starts[row + 1] > this.starts[row]) usedRows++;
    }
    this.stretch = Math.ceil((usedRows * (lastSite + 1)) / Math.max(this.cells.length, 1)) || 1;
    this.perRow = Math.floor(lastSite / this.stretch) + 1;
    this.before = new Int32Array(rowCount * this.perRow);
    for (let row = 0; row < rowCount; row++) {
      // The site is in the highest bits.
      this.cells.subarray(this.starts[row], this.starts[row + 1]).sort();
      let i = this.starts[row];
      for (let k = 0; k < this.perRow; k++) {
        const site = k * this.stretch;
        while (i < this.starts[row + 1] && this.cells[i] >>> SITE_SHIFT < site) i++;
        this.before[row * this.perRow + k] = i - 1;
      }
    }
  }

  private findReach() {
    // Each kind of cell as it is, and upside down, like in every other row.
    const ranges = this.rects.flatMap((rects, index) => {
      const height = this.infos[index].space[1];
      return [
        rects.map(({ y0, y1 }) => [y0, y1]),
        rects.map(({ y0, y1 }) => [height - y1, height - y0]),
      ];
    });
    // Shapes can reach out of the row on both sides.
    const lowest = ranges.flat().reduce((low, [y0]) => Math.min(low, y0), 0);
    const highest = ranges.flat().reduce((high, [, y1]) => Math.max(high, y1), 0);
    const length = highest - lowest;
    const fill = (reach: Int32Array, ranges: number[][]) => {
      for (const [y0, y1] of ranges) reach.fill(1, y0 - lowest, y1 - lowest);
      for (let i = length - 1; i >= 0; i--) {
        if (reach[i] === 1) reach[i] = Math.max(reach[i + 1] ?? 0, i + 1 + lowest);
        else reach[i] = lowest;
      }
      return reach;
    };
    const reachOfKind = new Int32Array(length * ranges.length);
    ranges.forEach((own, i) => fill(reachOfKind.subarray(i * length, (i + 1) * length), own));
    return { lowest, reach: fill(new Int32Array(length), ranges.flat()), reachOfKind };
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
      this.hiddenUntil(first, left, bottom, right, top) >= right ||
      (last > first && this.hiddenUntil(last, left, bottom, right, top) >= right)
    );
  }

  /**
   * What of a box is left if cells hide some of it: where each part starts and ends along x. Stretches that
   * aren't longer than `least` aren't worth a cut. The cells of one row have to hide each, and those that follow
   * each other overlap. So whatever was connected by the box is still connected by the cells.
   */
  visibleIn([x0, y0, x1, y1]: Box, least: number): [start: number, end: number][] {
    const { x, y } = this.origin;
    const [bottom, top] = [y0 - y, y1 - y];
    const first = Math.floor(bottom / this.row);
    const last = Math.ceil(top / this.row) - 1;
    if (last - first > 1 || x1 - x0 <= least) return [[x0, x1]];
    const rows = last > first ? [first, last] : [first];
    const right = x1 - x;
    const visible: [number, number][] = [];
    /** Where the latest part starts, or null while cells hide the box. */
    let start: number | null = null;
    for (let at = x0 - x; at < right;) {
      const isAfterHidden = start === null && at > x0 - x;
      const looked = isAfterHidden ? at - 1 : at;
      const end = Math.max(...rows.map((row) => this.hiddenUntil(row, looked, bottom, right, top)));
      if (end - looked > least) {
        if (start !== null) visible.push([start + x, at + x]);
        start = null;
        at = end;
      } else {
        start ??= at;
        at = Math.min(...rows.map((row) => this.nextAfter(row, at)));
      }
    }
    if (start !== null) visible.push([start + x, x1]);
    return visible;
  }

  /** Where the next cell of a row starts, behind x. */
  private nextAfter(row: number, x: number): number {
    const { cells, starts } = this;
    if (row < 0 || row + 1 >= starts.length) return Infinity;
    const next = this.lastBefore(row, x) + 1;
    return next < starts[row + 1] ? (cells[next] >>> SITE_SHIFT) * this.site : Infinity;
  }

  /**
   * How far the cells of one row hide a box without a gap, each the part of it in its own space. This is its
   * left side if they don't hide anything there.
   */
  private hiddenUntil(row: number, x0: number, y0: number, x1: number, y1: number): number {
    const { cells, starts, widths, reachOfKind } = this;
    if (row < 0 || row + 1 >= starts.length) return x0;
    const [bottom, top] = [y0 - row * this.row, y1 - row * this.row];
    const from = bottom - this.lowest;
    // Outside of the list, nothing has any metal.
    if (!(top <= this.reach[from])) return x0;
    let x = x0;
    for (let i = this.lastBefore(row, x0); i < starts[row + 1] && x < x1; i++) {
      if (i < starts[row]) return x;
      const start = (cells[i] >>> SITE_SHIFT) * this.site;
      if (start > x) return x;
      const { index, flipX, flipY } = unpackCell(cells[i]);
      const width = widths[index];
      if (start + width <= x) return x;
      // Most cells only have rails, and most shapes are between them.
      const at = (index * 2 + (flipY ? 1 : 0)) * this.reach.length + from;
      if (top > reachOfKind[at]) return x;
      const end = Math.min(x1, start + width);
      const height = this.infos[index].space[1];
      const part = { x0: x - start, x1: end - start, y0: bottom, y1: top };
      if (flipX) [part.x0, part.x1] = [width - part.x1, width - part.x0];
      if (flipY) [part.y0, part.y1] = [height - part.y1, height - part.y0];
      if (!isCovered(part, this.rects[index], 0)) return x;
      x = end;
    }
    return x;
  }

  /** The last cell of a row that starts at or before x, or the one before the row. */
  private lastBefore(row: number, x: number): number {
    const { cells, starts, before, stretch, perRow } = this;
    const site = Math.floor(x / this.site);
    if (site < 0) return starts[row] - 1;
    let i = before[row * perRow + Math.min(Math.floor(site / stretch), perRow - 1)];
    while (i + 1 < starts[row + 1] && cells[i + 1] >>> SITE_SHIFT <= site) i++;
    return i;
  }
}

/** Whether the rectangles from `next` on cover all of a box together. */
function isCovered({ x0, y0, x1, y1 }: Rect, rects: Rect[], next: number): boolean {
  // Mostly, a single one does.
  for (let i = next; i < rects.length; i++) {
    const rect = rects[i];
    if (rect.x0 <= x0 && rect.y0 <= y0 && rect.x1 >= x1 && rect.y1 >= y1) return true;
  }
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
