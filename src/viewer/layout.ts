import type { Tracks } from "@/pdk/tech";

import type { CellInfo, CellLibrary } from "./cell-library";

// How a placed cell fits into 32 bits. The site comes first, so sorting the numbers
// sorts the cells by x.
export const SITE_SHIFT = 14;
const CELL_SHIFT = 2;
const MAX_SITE = 2 ** (32 - SITE_SHIFT) - 1;
const MAX_CELL = 2 ** (SITE_SHIFT - CELL_SHIFT) - 1;

/**
 * Standard cells in rows, and the wires above them. The rows touch, and row 0 starts at
 * y = 0. The raytracer sorts everything on the GPU, so the lists can have any order.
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
  /** From bottom to top. */
  wires: WireLayer[];
  skipped: Skipped;
}

/** What a file has, but can't be drawn yet. */
export interface Skipped {
  /** Standard cells that are turned by 90° or not in line with the rows. */
  cells: number;
  /** Shapes that aren't on the tracks, by their index into `Tech.layers`. */
  shapes: Map<number, number>;
  /** Paths and cells at odd angles, on any layer. */
  other: number;
}

/**
 * The wires or vias of one layer. Each shape takes two numbers, which make up 64 bits: its
 * length in the lowest bits, then its start along the track, then the track. Sorting them
 * sorts the shapes by track and start. Shapes may touch or overlap.
 */
export interface WireLayer {
  /** Index into `Tech.layers`. */
  layer: number;
  /** In grid units, unlike in tech files. */
  tracks: Tracks;
  trackCount: number;
  /** Extent along the tracks. */
  length: number;
  /**
   * Where the first track's period begins, and the point that starts count from. Both are in
   * grid units and relative to the corner of the first site.
   */
  origin: { across: number; along: number };
  lengthBits: number;
  startBits: number;
  shapes: Uint32Array<ArrayBuffer>;
}

/** A list of whole numbers that grows. */
class NumberList {
  private data = new Int32Array(1024);
  length = 0;

  push(value: number): void {
    if (this.length === this.data.length) {
      const larger = new Int32Array(this.length * 2);
      larger.set(this.data);
      this.data = larger;
    }
    this.data[this.length++] = value;
  }

  get values(): Int32Array {
    return this.data.subarray(0, this.length);
  }
}

/** Collects cells and wires in any order. */
export class LayoutBuilder {
  readonly skipped: Skipped = { cells: 0, shapes: new Map(), other: 0 };
  private readonly cells = new NumberList();
  /** The cell types that occur, by their index. */
  private readonly used: CellInfo[] = [];
  private readonly wires = new Map<number, { tracks: Tracks; list: NumberList }>();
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

  /** Counts shapes that can't be drawn. The layer is null if it isn't known. */
  skipShapes(layer: number | null, count: number): void {
    const { skipped } = this;
    if (layer === null) skipped.other += count;
    else skipped.shapes.set(layer, (skipped.shapes.get(layer) ?? 0) + count);
  }

  /**
   * Adds a wire or via that runs from start to end along a track. All lengths are whole
   * numbers of grid units. Track 0 is the first one after the origin of the tracks.
   */
  addWire(layer: number, tracks: Tracks, track: number, start: number, end: number): void {
    let wires = this.wires.get(layer);
    if (!wires) this.wires.set(layer, (wires = { tracks, list: new NumberList() }));
    wires.list.push(track);
    wires.list.push(start);
    wires.list.push(end);
  }

  /** `origin` is where row 0 and its first site start, in grid units from track 0's period. */
  finish(origin: { x: number; y: number } = { x: 0, y: 0 }): Layout {
    if (this.cells.length === 0) throw new Error("There are no cells to show");
    const { library, low, high } = this;
    const { layers } = library.tech;
    const wires = [...this.wires]
      .map(([layer, { tracks, list }]) => packWires(layer, tracks, list.values, origin))
      .sort((a, b) => layers[a.layer].bottom - layers[b.layer].bottom);
    for (const layer of wires) this.include(...extentOf(layer, library.nmPerUnit));

    const used = this.used.filter(Boolean);
    const bottom = Math.min(...used.map(({ min }) => min[2]));
    const top = Math.max(...used.map(({ max }) => max[2]));
    const wireLayers = wires.map(({ layer }) => layers[layer]);
    return {
      library,
      cellCount: this.cells.length / 2,
      boxCount: this.boxCount,
      rowCount: this.rowCount,
      min: [low.x, low.y, Math.min(bottom, ...wireLayers.map((layer) => layer.bottom))],
      max: [
        high.x,
        high.y,
        Math.max(top, ...wireLayers.map((layer) => layer.bottom + layer.thickness)),
      ],
      cellHeights: [bottom, top],
      sites: this.sites,
      layers: new Set([
        ...used.flatMap((cell) => [...cell.layers]),
        ...wires.map(({ layer }) => layer),
      ]),
      cells: new Uint32Array(this.cells.values),
      wires,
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

/** Packs shapes given as track, start and end. */
function packWires(
  layer: number,
  tracks: Tracks,
  list: Int32Array,
  rows: { x: number; y: number },
): WireLayer {
  let [firstTrack, lastTrack] = [Infinity, -Infinity];
  let [low, high, longest] = [Infinity, -Infinity, 1];
  for (let i = 0; i < list.length; i += 3) {
    firstTrack = Math.min(firstTrack, list[i]);
    lastTrack = Math.max(lastTrack, list[i]);
    low = Math.min(low, list[i + 1]);
    high = Math.max(high, list[i + 2]);
    longest = Math.max(longest, list[i + 2] - list[i + 1]);
  }
  // Start with a whole period, so that the shader can divide.
  const firstPeriod = Math.floor(firstTrack / tracks.offsets.length);
  firstTrack = firstPeriod * tracks.offsets.length;
  const trackCount = lastTrack - firstTrack + 1;

  const startBits = bitsFor(high - low);
  const spare = 64 - startBits - bitsFor(trackCount - 1);
  const lengthBits = Math.min(bitsFor(longest), spare, 31);
  if (spare < 11) throw new Error("The layout is too large");
  // Shapes that are too long for their bits are split. They get merged again when sorted.
  const maxLength = 2 ** lengthBits - 1;
  let count = 0;
  for (let i = 0; i < list.length; i += 3) {
    count += Math.ceil((list[i + 2] - list[i + 1]) / maxLength);
  }

  const shapes = new Uint32Array(count * 2);
  let next = 0;
  for (let i = 0; i < list.length; i += 3) {
    const track = list[i] - firstTrack;
    for (let start = list[i + 1]; start < list[i + 2]; start += maxLength) {
      const length = Math.min(maxLength, list[i + 2] - start);
      const [startLow, startHigh] = shifted(start - low, lengthBits);
      const [trackLow, trackHigh] = shifted(track, lengthBits + startBits);
      shapes[next++] = length + startLow + trackLow;
      shapes[next++] = startHigh + trackHigh;
    }
  }
  const [x, y] = tracks.direction === "horizontal" ? [rows.x, rows.y] : [rows.y, rows.x];
  const origin = { across: firstPeriod * tracks.period - y, along: low - x };
  return {
    ...{ layer, tracks, trackCount, length: high - low, origin },
    ...{ lengthBits, startBits, shapes },
  };
}

/** The low and high 32 bits of a number that is moved up by some bits. */
function shifted(value: number, bits: number): [low: number, high: number] {
  if (bits >= 32) return [0, value * 2 ** (bits - 32)];
  return [(value << bits) >>> 0, bits === 0 ? 0 : value >>> (32 - bits)];
}

/** How many bits are needed for the numbers from 0 to `max`. */
export function bitsFor(max: number): number {
  return Math.max(1, 32 - Math.clz32(max));
}

/** Extent of a wire layer in nm, as x0, y0, x1, y1. */
function extentOf(
  { tracks, trackCount, origin, length }: WireLayer,
  nmPerUnit: number,
): [number, number, number, number] {
  const { offsets, period, width } = tracks;
  const last = trackCount - 1;
  const lastCenter = Math.floor(last / offsets.length) * period + offsets[last % offsets.length];
  // The first period can have empty tracks, so this can be a little too large.
  const across = [origin.across + offsets[0] - width / 2, origin.across + lastCenter + width / 2];
  const along = [origin.along, origin.along + length];
  const [xs, ys] = tracks.direction === "horizontal" ? [along, across] : [across, along];
  return [xs[0] * nmPerUnit, ys[0] * nmPerUnit, xs[1] * nmPerUnit, ys[1] * nmPerUnit];
}

/** Takes a packed shape apart. The shader does the same. */
export function unpackShape(
  low: number,
  high: number,
  lengthBits: number,
  startBits: number,
): [track: number, start: number, length: number] {
  const value = high * 2 ** (32 - lengthBits) + Math.floor(low / 2 ** lengthBits);
  return [Math.floor(value / 2 ** startBits), value % 2 ** startBits, low % 2 ** lengthBits];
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
