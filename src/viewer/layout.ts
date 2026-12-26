import { rangeOf } from "@/gds/ranges";
import { turn } from "@/gds/walk";

import type { CellInfo, CellLibrary } from "./cell-library";
import { NumberList, unionOf, type Extent, type LooseLayer } from "./loose-layers";
import { boxOfCopy, COPY_NUMBERS, type Macro } from "./macros";
import {
  cornerOf,
  cornerOfGrid,
  countPlaces,
  countRows,
  PLACED_NUMBERS,
  siteOf,
  type CellGrid,
  type RowGroup,
} from "./rows";
import type { LayoutNames } from "./shape-names";

// How a placed cell fits into 32 bits. The site comes first, so sorting the numbers
// sorts the cells by x.
export const SITE_SHIFT = 14;
const CELL_SHIFT = 2;
const MAX_CELL = 2 ** (SITE_SHIFT - CELL_SHIFT) - 1;
/**
 * Rows are cut into groups of this many sites, as a power of two. There are bits for twice as many. In
 * ASAP7, this is about 7 mm.
 */
const GROUP_BITS = 31 - SITE_SHIFT;

/**
 * Standard cells in rows, and the wires and other shapes outside of them. The raytracer sorts everything
 * on the GPU, so the lists can have any order.
 */
export interface Layout {
  library: CellLibrary;
  /** The standard cells in rows, with those of all copies of macros. The same goes for boxes and rows. */
  cellCount: number;
  /** How many more there are that don't fit the rows. Their shapes are with those outside of cells. */
  flatCellCount: number;
  /** Those that aren't in macros. See `FLAT_NUMBERS`. */
  flatCells: Int32Array;
  boxCount: number;
  rowCount: number;
  /**
   * Where the corner of the design is in the file, in grid units. Everything counts from there. If the
   * design has rows outside of macros, it is the corner of the first site.
   */
  origin: [x: number, y: number];
  /** Extent in nm. */
  min: [x: number, y: number, z: number];
  max: [x: number, y: number, z: number];
  /** Extent of the cells alone, from bottom to top. */
  cellHeights: [bottom: number, top: number];
  /** The rows that the standard cells are in. */
  groups: RowGroup[];
  /** Where these are, with those in all copies of macros. See `PLACED_NUMBERS`. */
  placedGroups: Int32Array;
  /** Indices into `Tech.layers` of the layers that are used. */
  layers: Set<number>;
  /**
   * Two numbers per cell: flipX | flipY << 1 | cell << 2 | site << 14, and the row in its group. They are
   * listed group by group, and what is in macros is only listed once.
   */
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

/** Cells that were added to a group of rows. */
export interface AddedRows {
  /** The index of the group. */
  group: number;
  /** Null if the rows run along y. Otherwise, the corner of the first site, in the same place as the cells. */
  origin: { x: number; y: number } | null;
  /** As in `Layout.cells`. */
  cells: Int32Array;
}

/** Collects cells in any order. */
export class LayoutBuilder {
  /** As in `Layout`. */
  origin: Layout["origin"] = [0, 0];
  readonly skipped: Skipped = {
    ...{ shapes: new Map(), other: 0, missing: new Map(), tops: 0 },
  };
  hiddenCount = 0;
  flatCellCount = 0;
  flatCells: Int32Array = new Int32Array();
  readonly groups: RowGroup[] = [];
  /** If this isn't set, each group is placed once. */
  placedGroups: Int32Array | null = null;
  private readonly cells = new NumberList();
  /** The cell types that occur, by their index. */
  private readonly used: CellInfo[] = [];

  constructor(private readonly library: CellLibrary) {}

  /** Adds a single cell to the first group of rows, which starts at the corner of the design. */
  addCell(cell: CellInfo, row: number, site: number, flipX: boolean, flipY: boolean): void {
    this.cells.push((site << SITE_SHIFT) | bitsOf(cell, flipX, flipY));
    this.cells.push(row);
    this.use(cell);
    const extent = this.extentOf(cell, [site, row, site, row], flipX, flipY);
    const [group] = this.groups;
    if (!group) {
      this.groups.push({
        ...{ place: [0, 0, 0], firstRow: 0, rowCount: row + 1, sites: site + cell.sites },
        ...{ cellCount: 1, boxCount: cell.boxCount, extent },
      });
    } else {
      group.rowCount = Math.max(group.rowCount, row + 1);
      group.sites = Math.max(group.sites, site + cell.sites);
      group.cellCount++;
      group.boxCount += cell.boxCount;
      group.extent = unionOf(group.extent, extent);
    }
  }

  /** Makes room for this many more cells. */
  reserve(count: number): void {
    this.cells.reserve(count * 2);
  }

  /**
   * Adds cells that are in line. `corner` is that of the design or macro that has them. Long rows are cut
   * into several groups.
   */
  addGrid(grid: CellGrid, corner: { x: number; y: number }): AddedRows[] {
    const { library, cells: list } = this;
    const [width, height] = siteOf(library);
    const start = cornerOfGrid(grid, library);
    const kinds = grid.cells.map((cell) => {
      const info = library.cells.get(cell.name)!;
      const [x, y] = cornerOf(cell, library);
      // Half a turn flips both ways, and mirroring flips once more upside down.
      const flipX = cell.quarterTurns === 2;
      const flipY = flipX !== cell.mirrored;
      let range = [Infinity, Infinity, -Infinity, -Infinity];
      for (const chunk of cell.places) {
        const [x0, y0, x1, y1] = rangeOf(chunk, 2);
        range = unionOf(range as Extent, [x0, y0, x1, y1]);
      }
      const [left, bottom] = [x - start[0], y - start[1]];
      const [firstSite, firstRow, lastSite, lastRow] = [
        ...[(range[0] + left) / width, (range[1] + bottom) / height],
        ...[(range[2] + left) / width, (range[3] + bottom) / height],
      ].map(Math.round);
      this.use(info);
      const extent = this.extentOf(info, [firstSite, firstRow, lastSite, lastRow], flipX, flipY);
      return { ...{ info, cell, flipX, flipY, left, bottom, lastSite, lastRow, extent } };
    });
    const rowCount = Math.max(...kinds.map(({ lastRow }) => lastRow)) + 1;
    const sites = Math.max(...kinds.map(({ info, lastSite }) => lastSite + info.sites));
    const groupCount = (Math.max(...kinds.map(({ lastSite }) => lastSite)) >> GROUP_BITS) + 1;
    const extent = kinds.map((kind) => kind.extent).reduce(unionOf);

    const before = list.length;
    const cellCounts = new Float64Array(groupCount);
    const boxCounts = new Float64Array(groupCount);
    const total = countPlaces(grid.cells);
    const groupSites = 2 ** GROUP_BITS;
    // Cells of the same group stay together, if there are several.
    const nexts = new Float64Array(groupCount).fill(before);
    if (groupCount > 1) {
      for (const { cell, left } of kinds) {
        for (const chunk of cell.places) {
          for (let i = 0; i < chunk.length; i += 2) {
            const site = ((chunk[i] + left) / width + 0.5) | 0;
            cellCounts[site >> GROUP_BITS]++;
          }
        }
      }
      for (let k = 1; k < groupCount; k++) nexts[k] = nexts[k - 1] + cellCounts[k - 1] * 2;
      cellCounts.fill(0);
    }
    const starts = nexts.slice();
    const data = list.open(total * 2);
    for (const { info, cell, flipX, flipY, left, bottom } of kinds) {
      const bits = bitsOf(info, flipX, flipY);
      // Designs can have many millions of places, so this doesn't call anything for each.
      for (const chunk of cell.places) {
        for (let i = 0; i < chunk.length; i += 2) {
          // Adding a half and cutting off the rest is much faster than Math.round.
          const site = ((chunk[i] + left) / width + 0.5) | 0;
          const row = ((chunk[i + 1] + bottom) / height + 0.5) | 0;
          const group = site >> GROUP_BITS;
          const next = nexts[group];
          data[next] = ((site & (groupSites - 1)) << SITE_SHIFT) | bits;
          data[next + 1] = row;
          nexts[group] = next + 2;
          cellCounts[group]++;
          boxCounts[group] += info.boxCount;
        }
      }
    }
    list.length = before + total * 2;

    const orientation = { mirrored: false, quarterTurns: grid.quarterTurns };
    const { overhang } = library;
    const widest = Math.max(...kinds.map(({ info }) => info.sites));
    const added: AddedRows[] = [];
    for (let k = 0; k < groupCount; k++) {
      if (cellCounts[k] === 0) continue;
      const [x, y] = [start[0] + k * groupSites * width, start[1]];
      const turned = turn(orientation, x, y);
      const own = Math.min(sites - k * groupSites, groupSites + widest);
      const shift = k * groupSites * width;
      const firstRow = countRows(this.groups);
      added.push({
        group: this.groups.length,
        origin: grid.quarterTurns === 0 ? { x, y } : null,
        cells: data.subarray(starts[k], nexts[k]),
      });
      this.groups.push({
        place: [turned[0] - corner.x, turned[1] - corner.y, grid.quarterTurns],
        ...{ firstRow, rowCount, sites: own, cellCount: cellCounts[k], boxCount: boxCounts[k] },
        extent: [
          Math.max(extent[0] - shift, -overhang.x),
          extent[1],
          Math.min(extent[2] - shift, own * width + overhang.x),
          extent[3],
        ],
      });
    }
    return added;
  }

  private use(cell: CellInfo): void {
    if (cell.index > MAX_CELL) throw new Error("The design has too many different standard cells");
    this.used[cell.index] = cell;
  }

  /** What cells of a kind cover, given their first and last sites and rows. */
  private extentOf(
    { sites, min, max }: CellInfo,
    [firstSite, firstRow, lastSite, lastRow]: [number, number, number, number],
    flipX: boolean,
    flipY: boolean,
  ): Extent {
    const { nmPerUnit } = this.library;
    const { width, height } = this.library.tech.site;
    return [
      firstSite * width + (flipX ? sites * width - max[0] : min[0]),
      firstRow * height + (flipY ? height - max[1] : min[1]),
      lastSite * width + (flipX ? sites * width - min[0] : max[0]),
      lastRow * height + (flipY ? height - min[1] : max[1]),
    ].map((nm) => nm / nmPerUnit) as Extent;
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
    return this.build([], [], this.cells.values.slice());
  }

  private build(looseLayers: LooseLayer[], macros: Macro[], cells = this.cells.values): Layout {
    const { library, groups } = this;
    const { layers } = library.tech;
    const loose = looseLayers.toSorted((a, b) => layers[a.layer].bottom - layers[b.layer].bottom);
    const placedGroups =
      this.placedGroups ?? Int32Array.from(groups.flatMap(({ place }, i) => [...place, i, -1]));
    const counts = { cells: 0, boxes: 0, rows: 0 };
    let extent: Extent = [Infinity, Infinity, -Infinity, -Infinity];
    for (const layer of loose) extent = unionOf(extent, layer.extent);
    for (let at = 0; at < placedGroups.length; at += PLACED_NUMBERS) {
      const group = groups[placedGroups[at + COPY_NUMBERS]];
      counts.cells += group.cellCount;
      counts.boxes += group.boxCount;
      counts.rows += group.rowCount;
      extent = unionOf(extent, boxOfCopy(group.extent, placedGroups, at));
    }
    const [x0, y0, x1, y1] = extent.map((v) => v * library.nmPerUnit);

    const used = this.used.filter(Boolean);
    const bottom = Math.min(...used.map(({ min }) => min[2]));
    const top = Math.max(...used.map(({ max }) => max[2]));
    const above = loose.map(({ layer }) => layers[layer]);
    return {
      ...{ library, origin: this.origin, names: null },
      ...{ cellCount: counts.cells, boxCount: counts.boxes, rowCount: counts.rows },
      ...{ flatCellCount: this.flatCellCount, flatCells: this.flatCells },
      min: [x0, y0, Math.min(bottom, ...above.map((layer) => layer.bottom))],
      max: [x1, y1, Math.max(top, ...above.map((layer) => layer.bottom + layer.thickness))],
      cellHeights: used.length > 0 ? [bottom, top] : [0, 0],
      ...{ groups, placedGroups },
      layers: new Set([
        ...used.flatMap((cell) => [...cell.layers]),
        ...loose.map(({ layer }) => layer),
      ]),
      cells: new Uint32Array(cells.buffer as ArrayBuffer, cells.byteOffset, cells.length),
      ...{ loose, macros },
      looseCount: loose.reduce((sum, { count }) => sum + count, 0),
      hiddenCount: this.hiddenCount,
      skipped: this.skipped,
    };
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
