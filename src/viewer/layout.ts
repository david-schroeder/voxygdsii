import type { Tracks } from "@/pdk/tech";

import type { CellInfo, CellLibrary } from "./cell-library";
import { LooseLayerBuilder, NumberList, type LooseLayer, type Repeat } from "./loose-layers";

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
  cellCount: number;
  boxCount: number;
  rowCount: number;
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
  /** What is outside the cells, from the lowest layer to the highest. */
  loose: LooseLayer[];
  /** Number of shapes outside the cells. */
  looseCount: number;
  /** How many more there are that nobody can see, because cells have metal all around them. */
  hiddenCount: number;
  skipped: Skipped;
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

/** Collects cells and loose shapes in any order. */
export class LayoutBuilder {
  readonly skipped: Skipped = {
    ...{ cells: 0, shapes: new Map(), other: 0, missing: new Map(), tops: 0 },
  };
  hiddenCount = 0;
  private readonly cells = new NumberList();
  /** The cell types that occur, by their index. */
  private readonly used: CellInfo[] = [];
  private readonly loose = new Map<number, LooseLayerBuilder>();
  private readonly low = { x: Infinity, y: Infinity };
  private readonly high = { x: -Infinity, y: -Infinity };
  private boxCount = 0;
  private rowCount = 0;
  private sites = 0;

  constructor(private readonly library: CellLibrary) {}

  addCell(cell: CellInfo, row: number, site: number, flipX: boolean, flipY: boolean): void {
    this.sites = Math.max(this.sites, site + cell.sites);
    this.rowCount = Math.max(this.rowCount, row + 1);
    if (this.sites > MAX_SITE || cell.index > MAX_CELL) throw new Error("The row is too long");
    const flips = (flipY ? 2 : 0) | (flipX ? 1 : 0);
    this.cells.push((site << SITE_SHIFT) | (cell.index << CELL_SHIFT) | flips);
    this.cells.push(row);

    const { width, height } = this.library.tech.site;
    const { min, max } = cell;
    const x = site * width;
    const y = row * height;
    this.include(
      x + (flipX ? cell.sites * width - max[0] : min[0]),
      y + (flipY ? height - max[1] : min[1]),
      x + (flipX ? cell.sites * width - min[0] : max[0]),
      y + (flipY ? height - min[1] : max[1]),
    );
    this.used[cell.index] = cell;
    this.boxCount += cell.boxCount;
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

  /**
   * Adds a wire or via that runs from start to end along a track. All lengths are whole
   * numbers of grid units. Track 0 is the first one after the design's origin.
   */
  addWire(
    layer: number,
    tracks: Tracks,
    track: number,
    start: number,
    end: number,
    isFill = false,
  ): void {
    this.looseLayer(layer, tracks).addWire(track, start, end, isFill);
  }

  /** Adds a number of equal shapes that are one step apart along a track. */
  addRun(
    layer: number,
    tracks: Tracks,
    track: number,
    start: number,
    shapes: number,
    repeat: Repeat,
  ): void {
    this.looseLayer(layer, tracks).addRun(track, start, shapes, repeat);
  }

  /** Adds any box, in whole grid units from the design's origin. */
  addBox(
    layer: number,
    tracks: Tracks | null,
    [x0, y0, x1, y1]: readonly number[],
    isFill = false,
  ): void {
    this.looseLayer(layer, tracks).addBox(x0, y0, x1, y1, isFill);
  }

  private looseLayer(layer: number, tracks: Tracks | null): LooseLayerBuilder {
    let builder = this.loose.get(layer);
    if (!builder) this.loose.set(layer, (builder = new LooseLayerBuilder(layer, tracks)));
    return builder;
  }

  /** `origin` is where row 0 and its first site start, in grid units from the design's origin. */
  finish(origin: { x: number; y: number } = { x: 0, y: 0 }): Layout {
    if (this.cells.length + this.loose.size === 0) throw new Error("There is nothing to show");
    const { library, low, high } = this;
    const { layers } = library.tech;
    const builders = [...this.loose.values()];
    const loose = builders
      .map((builder) => builder.finish(origin))
      .sort((a, b) => layers[a.layer].bottom - layers[b.layer].bottom);
    for (const { bins } of loose) {
      const corners = [bins.x, bins.y, bins.x + bins.width, bins.y + bins.height];
      const [x0, y0, x1, y1] = corners.map((v) => v * library.nmPerUnit);
      this.include(x0, y0, x1, y1);
    }

    const used = this.used.filter(Boolean);
    const bottom = Math.min(...used.map(({ min }) => min[2]));
    const top = Math.max(...used.map(({ max }) => max[2]));
    const above = loose.map(({ layer }) => layers[layer]);
    return {
      library,
      cellCount: this.cells.length / 2,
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
      cells: new Uint32Array(this.cells.values),
      loose,
      looseCount: builders.reduce((sum, { count }) => sum + count, 0),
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
