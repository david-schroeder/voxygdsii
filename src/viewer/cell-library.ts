import { loadGds } from "@/gds/load";
import { layerKey, type GdsCell, type GdsFile, type Orientation } from "@/gds/parse";
import { isRectilinear, toRects, type Rect } from "@/gds/rects";
import { placeCells, turn } from "@/gds/walk";
import type { Pdk } from "@/pdk";
import type { GdsLayer, LayerRule, Tech } from "@/pdk/tech";

/** Rectangles per group. Groups let rays skip many rectangles with one test. */
export const GROUP_SIZE = 8;

/**
 * From a distance, cells are drawn as a grid of columns instead of their shapes. There are
 * several versions, each with columns twice as wide as the one before. In the finest, this
 * many columns fit into the height of a row, and in the coarsest, one does.
 */
export const FINEST_COLUMNS = 8;
export const COLUMN_LEVELS = Math.log2(FINEST_COLUMNS) + 1;

// Sizes of the WGSL structs `Layer`, `Cell` and `Column`.
export const LAYER_BYTES = 12;
export const CELL_BYTES = 48;
export const COLUMN_BYTES = 52;

/** Cells are at most this wide and high, in grid units. The highest bit is for `CellNets.markRails`. */
const MOST_WIDTH = 0xffff;
const MOST_HEIGHT = 0x7fff;

/** Standard cells have one outline, or a few that make it up. */
const MAX_BOUNDARIES = 100;

/** What a cell draws, as closed outlines. The keys come from `layerKey`. */
type Outlines = Map<number, Int32Array[]>;

/** Where to find a cell in the library, and its extent. */
export interface CellInfo {
  index: number;
  /** Width of the space the cell takes up in its row, in sites. */
  sites: number;
  boxCount: number;
  /** Lower left corner of the cell's space in the GDS file, and its size, in grid units. */
  corner: [x: number, y: number];
  space: [width: number, height: number];
  /** Extent of the shapes in nm, from the lower left corner of the cell's space. */
  min: [x: number, y: number, z: number];
  max: [x: number, y: number, z: number];
  /** Indices into `Tech.layers` of the layers this cell uses. */
  layers: Set<number>;
}

/**
 * Every standard cell of a PDK, packed for the raytracer.
 *
 * Shapes are boxes, but only their rectangles are stored. Heights belong to the
 * layer, so a box takes 8 bytes. A cell is a list of runs, one per layer it uses,
 * sorted by height. A run is a list of rectangles.
 *
 * The matching WGSL declarations are in `raytracer.wgsl.ts`.
 */
export interface CellLibrary {
  tech: Tech;
  nmPerUnit: number;
  cells: Map<string, CellInfo>;
  /** Number of boxes in all cells. */
  boxCount: number;
  /** How far shapes reach out of their cell's space at most, in grid units. */
  overhang: { x: number; y: number };
  /** Per layer: bottom and top in grid units (f32), color. */
  layerData: ArrayBuffer;
  /**
   * Per cell: lower left corner of its shapes from the corner of its space, their size,
   * size of its space, bottom, top (all f32), first run | run count << 24, first column,
   * number of columns side by side in the finest version, unused.
   */
  cellData: ArrayBuffer;
  /** Per run: layer | rectangle count << 8, index of its first entry in `rectData`. */
  runData: Uint32Array<ArrayBuffer>;
  /**
   * Per rectangle: x0 | y0 << 16, x1 | y1 << 16, in grid units from the lower left
   * corner of the cell's shapes. A run with more than `GROUP_SIZE` rectangles starts with the bounds
   * of each group, in the same format.
   */
  rectData: Uint32Array<ArrayBuffer>;
  /**
   * Number of columns in all versions of all cells. The raytracer fills them in, by
   * averaging what it sees of the shapes.
   */
  columnCount: number;
}

const libraries = new Map<string, Promise<CellLibrary>>();

/** Loads and packs a PDK's standard cells. Each PDK is only loaded once. */
export function loadCellLibrary(pdk: Pdk): Promise<CellLibrary> {
  let library = libraries.get(pdk.id);
  if (!library) {
    library = loadGds(pdk.cells).then(
      (gds) => packCells(gds, pdk.tech),
      (error: Error) => {
        throw new Error(`Could not load the ${pdk.tech.name} cells (${error.message})`);
      },
    );
    libraries.set(pdk.id, library);
    // Let the next call try again after a failure.
    library.catch(() => libraries.delete(pdk.id));
  }
  return library;
}

/** Turns the given cells, or all, into the packed form described at `CellLibrary`. */
export function packCells(
  gds: GdsFile,
  tech: Tech,
  names: string[] = [...gds.cells.keys()],
): CellLibrary {
  const { nmPerUnit } = gds;
  const lowestFirst = [...tech.layers.keys()].sort(
    (a, b) => tech.layers[a].bottom - tech.layers[b].bottom,
  );
  const infos: CellLibrary["cells"] = new Map();
  const cellData = new DataView(new ArrayBuffer(names.length * CELL_BYTES));
  const runData: number[] = [];
  const rectData: number[] = [];
  const overhang = { x: 0, y: 0 };
  let boxCount = 0;
  let columnCount = 0;

  for (const name of names) {
    const outlines = outlinesOf(gds, name);
    if (!outlines) {
      throw new Error(`Cell ${name} has paths or cells at an angle, which is not supported yet`);
    }
    const runs = lowestFirst
      .map((layer) => ({ layer, rects: layerRects(outlines, tech, layer, nmPerUnit) }))
      .filter(({ rects }) => rects.length > 0);
    if (runs.length === 0) continue;

    const bounds = boundsOf(runs.flatMap(({ rects }) => rects));
    const width = bounds.x1 - bounds.x0;
    const height = bounds.y1 - bounds.y0;
    if (width > MOST_WIDTH || height > MOST_HEIGHT) throw new Error(`Cell ${name} is too large`);
    const bottom = Math.min(...runs.map(({ layer }) => tech.layers[layer].bottom));
    const top = Math.max(
      ...runs.map(({ layer }) => tech.layers[layer].bottom + tech.layers[layer].thickness),
    );

    const space = cellSpace(outlines, tech, name);
    const offset = { x: bounds.x0 - space.x0, y: bounds.y0 - space.y0 };
    overhang.x = Math.max(overhang.x, -offset.x, bounds.x1 - space.x1);
    overhang.y = Math.max(overhang.y, -offset.y, bounds.y1 - space.y1);
    const sites = sitesOf(space, tech, nmPerUnit);
    if (sites === null) throw new Error(`Cell ${name} does not fit the ${tech.name} rows`);

    const index = infos.size;
    const cellFloats = [
      ...[offset.x, offset.y, width, height],
      ...[space.x1 - space.x0, space.y1 - space.y0],
      ...[bottom / nmPerUnit, top / nmPerUnit],
    ];
    const across = finestColumns(cellFloats[4], cellFloats[5]);
    const cellIntegers = [(runData.length / 2) | (runs.length << 24), columnCount, across];
    cellFloats.forEach((v, i) => cellData.setFloat32(index * CELL_BYTES + i * 4, v, true));
    cellIntegers.forEach((v, i) => cellData.setUint32(index * CELL_BYTES + 32 + i * 4, v, true));
    columnCount += columnsOf(across);
    infos.set(name, {
      index,
      sites,
      corner: [space.x0, space.y0],
      space: [space.x1 - space.x0, space.y1 - space.y0],
      boxCount: runs.reduce((sum, { rects }) => sum + rects.length, 0),
      min: [offset.x * nmPerUnit, offset.y * nmPerUnit, bottom],
      max: [(offset.x + width) * nmPerUnit, (offset.y + height) * nmPerUnit, top],
      layers: new Set(runs.map(({ layer }) => layer)),
    });

    const add = ({ x0, y0, x1, y1 }: Rect) =>
      rectData.push(pack(x0 - bounds.x0, y0 - bounds.y0), pack(x1 - bounds.x0, y1 - bounds.y0));
    for (const { layer, rects } of runs) {
      runData.push(layer | (rects.length << 8), rectData.length / 2);
      const groups = group(rects);
      if (groups.length > 1) groups.map(boundsOf).forEach(add);
      groups.flat().forEach(add);
      boxCount += rects.length;
    }
  }

  return {
    ...{ tech, nmPerUnit, cells: infos, boxCount, overhang, columnCount },
    layerData: packLayers(tech, nmPerUnit),
    cellData: cellData.buffer.slice(0, infos.size * CELL_BYTES),
    runData: new Uint32Array(runData),
    rectData: new Uint32Array(rectData),
  };
}

/** The rectangles of a cell on one layer, from the corner of the cell's space. */
export function rectsOn(library: CellLibrary, info: CellInfo, layer: number): Rect[] {
  const { cellData, rectData } = library;
  const cell = new DataView(cellData, info.index * CELL_BYTES, CELL_BYTES);
  const [left, bottom] = [cell.getFloat32(0, true), cell.getFloat32(4, true)];
  const run = runsOf(library, info).find((run) => run.layer === layer);
  if (!run) return [];
  const { first, count } = run;
  return Array.from({ length: count }, (_, i) => {
    const [low, high] = rectData.subarray((first + i) * 2, (first + i) * 2 + 2);
    return {
      x0: left + (low & 0xffff),
      y0: bottom + (low >>> 16),
      x1: left + (high & 0xffff),
      y1: bottom + (high >>> 16),
    };
  });
}

/** Where the rectangles of a cell are in `rectData`, layer by layer. They are in the order of `rectsOn`. */
export function runsOf(
  { cellData, runData }: CellLibrary,
  { index }: Pick<CellInfo, "index">,
): { layer: number; first: number; count: number }[] {
  const runs = new DataView(cellData, index * CELL_BYTES, CELL_BYTES).getUint32(32, true);
  const firstRun = runs & 0xffffff;
  return Array.from({ length: runs >>> 24 }, (_, i) => {
    const [layerAndCount, start] = runData.subarray((firstRun + i) * 2, (firstRun + i) * 2 + 2);
    const count = layerAndCount >>> 8;
    const groups = count > GROUP_SIZE ? Math.ceil(count / GROUP_SIZE) : 0;
    return { layer: layerAndCount & 0xff, first: start + groups, count };
  });
}

/** How many columns fit side by side in the finest version. They are roughly square. */
function finestColumns(width: number, height: number): number {
  return Math.max(1, Math.round((width / height) * FINEST_COLUMNS));
}

/** Number of columns in all versions of a cell. The shader's `gridOf` has the same sizes. */
export function columnsOf(across: number): number {
  let count = 0;
  for (let level = 0; level < COLUMN_LEVELS; level++) {
    const half = (1 << level) >> 1;
    count += Math.max(1, (across + half) >> level) * (FINEST_COLUMNS >> level);
  }
  return count;
}

function packLayers({ layers }: Tech, nmPerUnit: number): ArrayBuffer {
  const data = new DataView(new ArrayBuffer(layers.length * LAYER_BYTES));
  layers.forEach(({ bottom, thickness, color }, index) => {
    data.setFloat32(index * LAYER_BYTES, bottom / nmPerUnit, true);
    data.setFloat32(index * LAYER_BYTES + 4, (bottom + thickness) / nmPerUnit, true);
    data.setUint32(index * LAYER_BYTES + 8, parseInt(color.slice(1), 16), true);
  });
  return data.buffer;
}

function pack(x: number, y: number): number {
  return (x | (y << 16)) >>> 0;
}

/**
 * Whether something is a standard cell that can be packed. Its outline is one row high and some
 * sites wide, and it has no slanted edges on the layers that are drawn.
 */
export function isStandardCell(gds: GdsFile, tech: Tech, name: string): boolean {
  const key = layerKey(...tech.boundary);
  const boundary = gds.cells.get(name)!.shapes.get(key);
  // The top cell can have millions of shapes, so rule it out before collecting them. It can have
  // an outline, too, but that is taller than a row.
  if (!boundary || boundary.count > MAX_BOUNDARIES) return false;
  const own = extentOf([...eachOutline(new Map([[key, boundary]]))].map(([, points]) => points));
  if ((own.y1 - own.y0) * gds.nmPerUnit > tech.site.height * (1 + 1e-6)) return false;
  const outlines = outlinesOf(gds, name);
  if (!outlines || sitesOf(cellSpace(outlines, tech, name), tech, gds.nmPerUnit) === null) {
    return false;
  }
  const shapes = tech.layers.flatMap(({ gds, keepInside, cutBy }) =>
    [gds, keepInside?.gds, cutBy?.gds].flatMap((layer) => (layer ? on(outlines, layer) : [])),
  );
  if (shapes.length === 0 || !shapes.every(isRectilinear)) return false;
  const { x0, y0, x1, y1 } = extentOf(shapes);
  return x1 - x0 <= MOST_WIDTH && y1 - y0 <= MOST_HEIGHT;
}

/**
 * Collects everything in a cell, including the cells in it. Returns null if some of it is missing
 * or can't be placed, because of odd angles.
 */
export function outlinesOf(gds: GdsFile, name: string): Outlines | null {
  const { placed, skipped } = placeCells(gds, name);
  if (skipped > 0 || placed.some(({ cell }) => !cell)) return null;
  const outlines: Outlines = new Map();
  for (const { cell, places, ...orientation } of placed) {
    for (const [key, points] of eachOutline(cell!.shapes)) {
      const known = outlines.get(key) ?? [];
      outlines.set(key, known);
      for (const part of places) {
        for (let i = 0; i < part.length; i += 2) {
          known.push(movedOutline(points, orientation, part[i], part[i + 1]));
        }
      }
    }
  }
  return outlines;
}

function movedOutline(
  points: ArrayLike<number>,
  orientation: Orientation,
  left: number,
  bottom: number,
): Int32Array {
  const moved = new Int32Array(points.length);
  for (let i = 0; i < points.length; i += 2) {
    const [x, y] = turn(orientation, points[i], points[i + 1]);
    [moved[i], moved[i + 1]] = [left + x, bottom + y];
  }
  return moved;
}

/** All shapes that a cell draws itself, with the key of their layer. */
function* eachOutline(
  shapes: GdsCell["shapes"],
): Generator<[key: number, points: ArrayLike<number>]> {
  for (const [key, { rects, outlines }] of shapes) {
    for (const chunk of rects.chunks()) {
      for (let i = 0; i < chunk.length; i += 4) {
        const [x0, y0, x1, y1] = chunk.subarray(i, i + 4);
        yield [key, [x0, y0, x1, y0, x1, y1, x0, y1]];
      }
    }
    for (const chunk of outlines.chunks()) {
      for (let i = 0; i < chunk.length; i += 1 + chunk[i]) {
        yield [key, chunk.subarray(i + 1, i + 1 + chunk[i])];
      }
    }
  }
}

function on(outlines: Outlines, layer: GdsLayer): Int32Array[] {
  return outlines.get(layerKey(...layer)) ?? [];
}

/** The space that a cell takes up in its row. */
function cellSpace(outlines: Outlines, tech: Tech, name: string): Rect {
  const boundary = on(outlines, tech.boundary);
  if (boundary.length === 0) throw new Error(`Cell ${name} has no boundary`);
  return extentOf(boundary);
}

function extentOf(outlines: ArrayLike<number>[]): Rect {
  const extent = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
  for (const points of outlines) {
    for (let i = 0; i < points.length; i += 2) {
      extent.x0 = Math.min(extent.x0, points[i]);
      extent.y0 = Math.min(extent.y0, points[i + 1]);
      extent.x1 = Math.max(extent.x1, points[i]);
      extent.y1 = Math.max(extent.y1, points[i + 1]);
    }
  }
  return extent;
}

/** The width of a space in sites, or null if it does not fit a row. */
function sitesOf({ x0, y0, x1, y1 }: Rect, { site }: Tech, nmPerUnit: number): number | null {
  const sites = (x1 - x0) / (site.width / nmPerUnit);
  const rows = (y1 - y0) / (site.height / nmPerUnit);
  const fits = Math.abs(sites - Math.round(sites)) < 1e-6 && Math.abs(rows - 1) < 1e-6;
  return fits ? Math.round(sites) : null;
}

/** The rectangles of one layer, after applying the tech file's rules for it. */
function layerRects(outlines: Outlines, tech: Tech, layer: number, nmPerUnit: number): Rect[] {
  const { gds, keepInside, cutBy } = tech.layers[layer];
  const shapes = on(outlines, gds);
  if (shapes.length === 0) return [];
  return toRects({
    shapes,
    keep: keepInside && grown(outlines, keepInside, nmPerUnit),
    cut: cutBy && grown(outlines, cutBy, nmPerUnit),
  });
}

function grown(outlines: Outlines, { gds, growX = 0 }: LayerRule, nmPerUnit: number) {
  const shapes = on(outlines, gds);
  const grow = Math.round(growX / nmPerUnit);
  if (grow === 0) return shapes;
  return toRects({ shapes }).map(({ x0, y0, x1, y1 }) => {
    const [left, right] = [x0 - grow, x1 + grow];
    return [left, y0, right, y0, right, y1, left, y1];
  });
}

/** Splits rectangles into compact groups. Every group but the last one is full. */
function group(rects: Rect[]): Rect[][] {
  if (rects.length <= GROUP_SIZE) return [rects];
  const bounds = boundsOf(rects);
  const wide = bounds.x1 - bounds.x0 > bounds.y1 - bounds.y0;
  const sorted = rects.toSorted((a, b) =>
    wide ? a.x0 + a.x1 - b.x0 - b.x1 : a.y0 + a.y1 - b.y0 - b.y1,
  );
  const groups = Math.ceil(rects.length / GROUP_SIZE);
  const half = Math.floor(groups / 2) * GROUP_SIZE;
  return [...group(sorted.slice(0, half)), ...group(sorted.slice(half))];
}

function boundsOf(rects: Rect[]): Rect {
  const bounds = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
  for (const { x0, y0, x1, y1 } of rects) {
    bounds.x0 = Math.min(bounds.x0, x0);
    bounds.y0 = Math.min(bounds.y0, y0);
    bounds.x1 = Math.max(bounds.x1, x1);
    bounds.y1 = Math.max(bounds.y1, y1);
  }
  return bounds;
}
