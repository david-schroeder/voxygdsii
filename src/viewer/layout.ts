import type { CellInfo, CellLibrary } from "./cell-library";
import { NumberList, type LooseLayer } from "./loose-layers";
import type { Macro } from "./macros";
import type { LayoutNames } from "./shape-names";

// How a placed cell fits into 32 bits. The site comes first, so sorting the numbers
// sorts the cells by x.
export const SITE_SHIFT = 14;
const CELL_SHIFT = 2;
const MAX_SITE = 2 ** (32 - SITE_SHIFT) - 1;
const MAX_CELL = 2 ** (SITE_SHIFT - CELL_SHIFT) - 1;

/**
 * Standard cells in rows, and the wires and other shapes outside of them. The rows touch, and
 * row 0 starts at y = 0. The raytracer sorts everything on the GPU, so the lists can have any
 * order.
 */
export interface Layout {
  library: CellLibrary;
  /** The standard cells in rows. */
  cellCount: number;
  /** How many more there are that don't fit the rows. Their shapes are with those outside of cells. */
  flatCellCount: number;
  /** Those that aren't in macros. See `FLAT_NUMBERS`. */
  flatCells: Int32Array;
  boxCount: number;
  rowCount: number;
  /** Where the corner of the first site is in the file, in grid units. Everything counts from there. */
  origin: [x: number, y: number];
  /** Extent in nm. */
  min: [x: number, y: number, z: number];
  max: [x: number, y: number, z: number];
  /** Extent of the cells alone, from bottom to top. */
  cellHeights: [bottom: number, top: number];
  /** Length of the longest row, in sites. */
  sites: number;
  /** Indices into `Tech.layers` of the layers that are used. */
  layers: Set<number>;
  /** Two numbers per cell: flipX | flipY << 1 | cell << 2 | site << 14, and the row. */
  cells: Uint32Array<ArrayBuffer>;
  /**
   * The layers that have shapes outside the cells or in macros, from the lowest to the highest. The
   * grid is that of the shapes outside of macros.
   */
  loose: LooseLayer[];
  /** Large cells that are placed several times. Only the copies tell where their shapes are. */
  macros: Macro[];
  /** Number of shapes outside the cells, with those of all copies of macros. */
  looseCount: number;
  /** How many more there are that nobody can see, because cells have metal all around them. */
  hiddenCount: number;
  skipped: Skipped;
  /** What the file calls nets and instances. They come later. Null until then, or if it has none. */
  names: LayoutNames | null;
}

/** What a file has, but can't be drawn yet. */
export interface Skipped {
  /** Standard cells that are turned by 90° or not in line with the rows. */
  cells: number;
  /**
   * Shapes with slanted edges, or on layers that other layers cut, by their index into
   * `Tech.layers`.
   */
  shapes: Map<number, number>;
  /** Paths and cells at odd angles, on any layer. */
  other: number;
  /** How often cells are placed that the file doesn't have, by their name. */
  missing: Map<string, number>;
  /** Cells that are not inside the one that is shown. */
  tops: number;
}

/** Takes a packed cell apart. The shaders do the same. */
export function unpackCell(bits: number) {
  return {
    site: bits >>> SITE_SHIFT,
    index: (bits >>> CELL_SHIFT) & MAX_CELL,
    flipX: (bits & 1) !== 0,
    flipY: (bits & 2) !== 0,
  };
}

/** The lower bits of a cell in `Layout.cells`. */
function bitsOf({ index }: CellInfo, flipX: boolean, flipY: boolean): number {
  return (index << CELL_SHIFT) | (flipY ? 2 : 0) | (flipX ? 1 : 0);
}

/** Collects cells in any order. */
export class LayoutBuilder {
  /** As in `Layout`. */
  origin: Layout["origin"] = [0, 0];
  readonly skipped: Skipped = {
    ...{ cells: 0, shapes: new Map(), other: 0, missing: new Map(), tops: 0 },
  };
  hiddenCount = 0;
  flatCellCount = 0;
  flatCells: Int32Array = new Int32Array();
  private readonly cells = new NumberList();
  /** The cell types that occur, by their index. */
  private readonly used: CellInfo[] = [];
  private readonly low = { x: Infinity, y: Infinity };
  private readonly high = { x: -Infinity, y: -Infinity };
  private boxCount = 0;
  private rowCount = 0;
  private sites = 0;

  constructor(private readonly library: CellLibrary) {}

  addCell(cell: CellInfo, row: number, site: number, flipX: boolean, flipY: boolean): void {
    this.cells.push((site << SITE_SHIFT) | bitsOf(cell, flipX, flipY));
    this.cells.push(row);
    this.countCells(cell, 1, [site, row, site, row], flipX, flipY);
  }

  /** Makes room for this many more cells. */
  reserve(count: number): void {
    this.cells.reserve(count * 2);
  }

  /**
   * Adds a cell at many places, each with x and y in grid units. The lower left corner of its space
   * is at `corner` from there, counted from the first site. Those between sites or rows are skipped.
   * Designs can have many millions of places, so this doesn't call anything for each.
   */
  addCells(
    cell: CellInfo,
    places: Int32Array[],
    corner: readonly [x: number, y: number],
    flipX: boolean,
    flipY: boolean,
  ): void {
    const { cells } = this;
    const { tech, nmPerUnit } = this.library;
    const [width, height] = [tech.site.width / nmPerUnit, tech.site.height / nmPerUnit];
    const [left, bottom] = corner;
    const bits = bitsOf(cell, flipX, flipY);
    const before = cells.length;
    let next = before;
    let [firstSite, firstRow, lastSite, lastRow] = [Infinity, Infinity, 0, 0];
    for (const chunk of places) {
      const list = cells.open(chunk.length);
      for (let i = 0; i < chunk.length; i += 2) {
        const across = (chunk[i] + left) / width;
        const up = (chunk[i + 1] + bottom) / height;
        // Adding a half and cutting off the rest is much faster than Math.round.
        const site = (across + 0.5) | 0;
        const row = (up + 0.5) | 0;
        const isInLine = Math.abs(across - site) < 1e-6 && Math.abs(up - row) < 1e-6;
        if (!isInLine || site < 0 || row < 0) {
          this.skipped.cells++;
          continue;
        }
        list[next] = (site << SITE_SHIFT) | bits;
        list[next + 1] = row;
        next += 2;
        if (site < firstSite) firstSite = site;
        if (site > lastSite) lastSite = site;
        if (row < firstRow) firstRow = row;
        if (row > lastRow) lastRow = row;
      }
      cells.length = next;
    }
    const count = (next - before) / 2;
    if (count === 0) return;
    this.countCells(cell, count, [firstSite, firstRow, lastSite, lastRow], flipX, flipY);
  }

  /** Takes note of cells that have been added. `range` has their first and last sites and rows. */
  private countCells(
    cell: CellInfo,
    count: number,
    [firstSite, firstRow, lastSite, lastRow]: [number, number, number, number],
    flipX: boolean,
    flipY: boolean,
  ): void {
    this.sites = Math.max(this.sites, lastSite + cell.sites);
    this.rowCount = Math.max(this.rowCount, lastRow + 1);
    const { width, height } = this.library.tech.site;
    if (cell.index > MAX_CELL) throw new Error("The design has too many different standard cells");
    if (this.sites > MAX_SITE) {
      const [own, most] = [this.sites, MAX_SITE].map((sites) => ((sites * width) / 1e6).toFixed(1));
      throw new Error(`The design is too large. Its rows are ${own} mm long, and ${most} mm fit.`);
    }
    const { min, max } = cell;
    this.include(
      firstSite * width + (flipX ? cell.sites * width - max[0] : min[0]),
      firstRow * height + (flipY ? height - max[1] : min[1]),
      lastSite * width + (flipX ? cell.sites * width - min[0] : max[0]),
      lastRow * height + (flipY ? height - min[1] : max[1]),
    );
    this.used[cell.index] = cell;
    this.boxCount += cell.boxCount * count;
  }
  /** The cells so far, in the same form as `Layout.cells`. */
  get placedCells(): Int32Array {
    return this.cells.values;
  }

  /** Counts shapes that can't be drawn. The layer is null if it isn't known. */
  skipShapes(layer: number | null, count: number): void {
    const { skipped } = this;
    if (layer === null) skipped.other += count;
    else skipped.shapes.set(layer, (skipped.shapes.get(layer) ?? 0) + count);
  }

  /** Takes the layers of what is outside the cells, in any order. */
  finish(looseLayers: LooseLayer[] = [], macros: Macro[] = []): Layout {
    if (this.cells.length + looseLayers.length === 0) throw new Error("There is nothing to show");
    return this.build(looseLayers, macros);
  }

  /** The cells so far, without anything else. */
  start(): Layout {
    return this.build([], []);
  }

  private build(looseLayers: LooseLayer[], macros: Macro[]): Layout {
    const { library, low, high } = this;
    const { layers } = library.tech;
    const loose = looseLayers.toSorted((a, b) => layers[a.layer].bottom - layers[b.layer].bottom);
    for (const { extent } of loose) {
      const [x0, y0, x1, y1] = extent.map((v) => v * library.nmPerUnit);
      this.include(x0, y0, x1, y1);
    }

    const used = this.used.filter(Boolean);
    const bottom = Math.min(...used.map(({ min }) => min[2]));
    const top = Math.max(...used.map(({ max }) => max[2]));
    const above = loose.map(({ layer }) => layers[layer]);
    return {
      ...{ library, origin: this.origin, names: null },
      cellCount: this.cells.length / 2,
      ...{ flatCellCount: this.flatCellCount, flatCells: this.flatCells },
      boxCount: this.boxCount,
      rowCount: this.rowCount,
      min: [low.x, low.y, Math.min(bottom, ...above.map((layer) => layer.bottom))],
      max: [high.x, high.y, Math.max(top, ...above.map((layer) => layer.bottom + layer.thickness))],
      cellHeights: used.length > 0 ? [bottom, top] : [0, 0],
      sites: this.sites,
      layers: new Set([
        ...used.flatMap((cell) => [...cell.layers]),
        ...loose.map(({ layer }) => layer),
      ]),
      cells: new Uint32Array(this.cells.values.slice().buffer),
      ...{ loose, macros },
      looseCount: loose.reduce((sum, { count }) => sum + count, 0),
      hiddenCount: this.hiddenCount,
      skipped: this.skipped,
    };
  }

  private include(x0: number, y0: number, x1: number, y1: number): void {
    this.low.x = Math.min(this.low.x, x0);
    this.low.y = Math.min(this.low.y, y0);
    this.high.x = Math.max(this.high.x, x1);
    this.high.y = Math.max(this.high.y, y1);
  }
}

/** A single cell on its own. */
export function singleCell(library: CellLibrary, name: string): Layout {
  const cell = library.cells.get(name);
  if (!cell) throw new Error(`${library.tech.name} has no cell called ${name}`);
  const builder = new LayoutBuilder(library);
  builder.origin = cell.corner;
  builder.addCell(cell, 0, 0, false, false);
  return builder.finish();
}

/**
 * Fills equally long rows with random cells. As in real layouts, every other row is
 * upside down, so that neighboring rows share their power rails. The result is always
 * the same for the same arguments.
 */
export function randomRows(library: CellLibrary, rowCount: number, cellsPerRow: number): Layout {
  const narrowestFirst = [...library.cells.values()].sort((a, b) => a.sites - b.sites);
  const average = narrowestFirst.reduce((sum, { sites }) => sum + sites, 0) / library.cells.size;
  const rowSites = Math.round(average * cellsPerRow);
  const builder = new LayoutBuilder(library);
  let seed = 1;

  for (let row = 0; row < rowCount; row++) {
    let fitting = narrowestFirst.length;
    let site = 0;
    for (;;) {
      while (fitting > 0 && site + narrowestFirst[fitting - 1].sites > rowSites) fitting--;
      if (fitting === 0) break;
      // A xorshift generator: fast, and unlike Math.random it repeats itself.
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      const pick = (seed >>> 0) % (fitting * 2);
      const cell = narrowestFirst[pick >>> 1];
      builder.addCell(cell, row, site, (pick & 1) === 1, row % 2 === 1);
      site += cell.sites;
    }
  }
  return builder.finish();
}
