import { layerKey, type GdsFile } from "@/gds/parse";
import { RecordList } from "@/gds/record-list";
import { placeCells, placeInside, topCells, turn, type PlacedCell } from "@/gds/walk";
import type { Tech } from "@/pdk/tech";

import { isStandardCell, packCells, type CellInfo, type CellLibrary } from "./cell-library";
import { findChangedCopies } from "./changed-copies";
import { extentOfAll, turnBox, type Drawing } from "./drawings";
import { LayoutBuilder, type Layout } from "./layout";
import {
  describeLayer,
  joinStats,
  unionOf,
  type Extent,
  type LayerGrid,
  type ShapeBatch,
  type ShapeStats,
} from "./loose-layers";
import {
  boxOfCopy,
  chooseMacros,
  COPY_NUMBERS,
  packOrientation,
  unpackOrientation,
  type Macro,
} from "./macros";
import { MaskFinder, ShapeMap } from "./masks";
import {
  chooseBinBits,
  cutJob,
  extentOf,
  gridOf,
  joinParts,
  packLayer,
  splitLayer,
  type LayerJob,
  type PackedLayer,
} from "./pack-layer";

/** All places of a standard cell where it has the same orientation. */
interface PlacedStandardCell {
  info: CellInfo;
  flipX: boolean;
  flipY: boolean;
  /** From the cell's place to the lower left corner of its space. */
  corner: [x: number, y: number];
  places: Int32Array[];
}

/** A design that is sorted by layer. */
export interface SortedDesign {
  /** What has to be packed. */
  jobs: LayerJob[];
  /** Large cells with several copies. What they have isn't in the jobs of the design. */
  macros: SortedMacro[];
  /** Makes a layout of the packed layers, which have to be in the same order as the jobs. */
  finish: (layers: PackedLayer[], inMacros: PackedLayer[][]) => Layout;
}

/** A macro that is sorted by layer. Positions in its jobs count from its corner. */
export type SortedMacro = Omit<Macro, "layers"> & { jobs: LayerJob[] };

/** What is placed in a design or in a macro. */
interface Contents {
  /** All cells but the standard cells and macros. */
  loose: PlacedCell[];
  standardCells: PlacedCell[];
}

/** A macro while it is being sorted. */
interface OpenMacro extends SortedMacro, Contents {
  /** Where its copies are. */
  placed: PlacedCell[];
}

interface Point {
  x: number;
  y: number;
}

type Batches = Map<number, ShapeBatch[]>;

/**
 * Turns a placed and routed design into a layout. Standard cells are recognized by their
 * outline, which has to fit a row. Everything else becomes wires where it lies on the tracks
 * of its layer, and boxes where it doesn't. What can't be drawn is counted in `skipped`. The
 * batches are listed by layer, for the design and for each macro.
 */
export function readDesign(
  gds: GdsFile,
  tech: Tech,
): { layout: Layout; batches: Batches; inMacros: Batches[] } {
  const { jobs, macros, finish } = sortDesign(gds, tech);
  const packAll = (jobs: LayerJob[]) => {
    const batches: Batches = new Map();
    const layers = jobs.map((job) => {
      const own: ShapeBatch[] = [];
      batches.set(job.layer, own);
      const split = splitLayer(job);
      const packed = (split?.parts ?? [undefined]).map((part) => {
        const packer = packLayer(split && part ? cutJob(split, part) : job, part);
        for (;;) {
          const { done, value } = packer.next();
          if (done) return value;
          own.push(value.batch);
        }
      });
      return joinParts(packed, split?.slantedCount);
    });
    return { batches, layers };
  };
  const inMacros = macros.map(({ jobs }) => packAll(jobs));
  const { batches, layers } = packAll(jobs);
  return {
    layout: finish(
      layers,
      inMacros.map(({ layers }) => layers),
    ),
    ...{ batches, inMacros: inMacros.map(({ batches }) => batches) },
  };
}

/** The first part of `readDesign`. Packing the layers takes the most time. */
export function sortDesign(gds: GdsFile, tech: Tech): SortedDesign {
  const names = [...gds.cells.keys()].filter((name) => isStandardCell(gds, tech, name));
  const library = packCells(gds, tech, names);
  const isClosed = (name: string) => library.cells.has(name);
  const [top, ...otherTops] = topCells(gds);
  if (top === undefined) throw new Error("The file has no cells");

  const drawnAs = layersByKey(tech);
  const chosen = new Set(chooseMacros(gds, top, isClosed, new Set(drawnAs.keys())));
  const { placed, skipped } = placeCells(gds, top, (name) => isClosed(name) || chosen.has(name));
  const outside = contentsOf(
    placed.filter(({ name }) => !chosen.has(name)),
    isClosed,
  );
  const builder = new LayoutBuilder(library);
  builder.skipped.tops = otherTops.length;
  builder.skipped.other = skipped;
  const inside = [...chosen].map((name) => {
    const { placed: own, skipped } = placeCells(gds, name, isClosed);
    const copies = placed.filter((cell) => cell.name === name);
    builder.skipped.other += skipped * countPlaces(copies);
    return { name, placed: copies, ...contentsOf(own, isClosed) };
  });

  // Standard cells are in the rows of the design, wherever they are.
  const standardCells = [
    ...outside.standardCells,
    ...inside.flatMap((macro) => placeInside(macro.standardCells, macro.placed)),
  ];
  const origin = addStandardCells(builder, library, standardCells);
  const macros = inside.map((macro): OpenMacro => {
    const { jobs, extent } = sortMacro(gds, library, drawnAs, macro);
    const copies = copiesOf(macro.placed, jobs[0].origin, origin);
    return { ...macro, jobs, extent, copies };
  });
  const loose = [...outside.loose, ...takeChanged(gds, macros, outside, origin)];
  const used = macros.filter(({ copies }) => copies.length > 0);
  for (const { jobs, copies } of used) {
    // Cells that aren't in line with the rows are missing, so they don't hide anything.
    if (!areInLine(library, copies)) for (const job of jobs) job.cells = null;
  }

  const jobs = layerJobs(gds, library, {
    ...{ origin, cells: builder.placedCells, standardCells, macros: used },
    drawings: drawingsByLayer(loose, drawnAs),
    loose,
  });
  chooseBins([...jobs, ...used.flatMap(({ jobs }) => jobs)]);

  const { missing } = builder.skipped;
  const countMissing = (cells: PlacedCell[], copies: number) => {
    for (const { name, cell, count } of cells) {
      if (!cell) missing.set(name, (missing.get(name) ?? 0) + count * copies);
    }
  };
  countMissing(loose, 1);
  for (const { loose, placed } of used) countMissing(loose, countPlaces(placed));

  const finish: SortedDesign["finish"] = (layers, inMacros) => {
    const found = new Map<number, { grid: LayerGrid; stats: ShapeStats[] }>();
    const add = ({ grid, stats, slantedCount }: PackedLayer, copies: number) => {
      const { layer } = grid;
      if (slantedCount > 0) builder.skipShapes(layer, slantedCount * copies);
      if (!found.has(layer)) found.set(layer, { grid, stats: [] });
      found.get(layer)!.stats.push(stats);
    };
    layers.forEach((packed) => add(packed, 1));
    for (const [i, { copies }] of used.entries()) {
      for (const packed of inMacros[i]) {
        const { layer, binBits } = packed.grid;
        // The tracks of the design are in other places than those of the macro.
        const empty = { library, layer, origin, binBits, cells: null, drawings: [] };
        const { grid } = found.get(layer) ?? { grid: gridOf(empty) };
        const stats = statsOfCopies(packed.stats, copies);
        add({ ...packed, grid, stats }, copies.length / COPY_NUMBERS);
      }
    }
    const described = [...found.values()].flatMap(({ grid, stats }) => {
      const joined = joinStats(stats);
      builder.hiddenCount += joined.hiddenCount;
      return describeLayer(grid, joined) ?? [];
    });
    const finished = used.map(({ name, extent, copies }, i) => {
      const own = inMacros[i].filter(({ stats }) => stats.count > 0);
      return { name, extent, copies, layers: own.map(({ grid }) => grid) };
    });
    return builder.finish(described, finished);
  };
  return {
    ...{ jobs, finish },
    macros: used.map(({ name, extent, copies, jobs }) => ({ name, extent, copies, jobs })),
  };
}

function contentsOf(placed: PlacedCell[], isStandardCell: (name: string) => boolean): Contents {
  return {
    loose: placed.filter(({ name }) => !isStandardCell(name)),
    standardCells: placed.filter(({ name }) => isStandardCell(name)),
  };
}

function countPlaces(placed: PlacedCell[]): number {
  return placed.reduce((sum, { count }) => sum + count, 0);
}

/** Sorts what is in a macro. Its corner is on its own rows, to the lower left of everything. */
function sortMacro(
  gds: GdsFile,
  library: CellLibrary,
  drawnAs: LayersByKey,
  { loose, standardCells }: Contents,
): { jobs: LayerJob[]; extent: Extent } {
  const drawings = drawingsByLayer(loose, drawnAs);
  const [x, y] = extentOfAll([...drawings.values()].flat());
  const builder = new LayoutBuilder(library);
  const origin = addStandardCells(builder, library, standardCells, { x, y });
  const jobs = layerJobs(gds, library, {
    ...{ origin, cells: builder.placedCells, loose, standardCells, drawings, macros: [] },
  });
  return { jobs, extent: jobs.map(extentOf).reduce(unionOf) };
}

/** Lists the copies of a macro as in `Macro.copies`, given its corner and that of the first site. */
function copiesOf(placed: PlacedCell[], corner: Point, origin: Point): Int32Array {
  const copies = new Int32Array(countPlaces(placed) * COPY_NUMBERS);
  let next = 0;
  for (const cell of placed) {
    const [x, y] = turn(cell, corner.x, corner.y);
    for (const list of cell.places) {
      for (let i = 0; i < list.length; i += 2) {
        copies[next++] = list[i] + x - origin.x;
        copies[next++] = list[i + 1] + y - origin.y;
        copies[next++] = packOrientation(cell);
      }
    }
  }
  return copies;
}

/**
 * Removes the copies from macros that differ from the others because of what is around them. Returns
 * the cells in these copies, which have to be drawn on their own.
 */
function takeChanged(
  gds: GdsFile,
  macros: OpenMacro[],
  outside: Contents,
  origin: Point,
): PlacedCell[] {
  const changed = findChangedCopies(gds, macros, outside.loose, outside.standardCells, origin);
  if (changed.size === 0) return [];
  let next = 0;
  return macros.flatMap((macro) => {
    const first = next;
    next += macro.copies.length / COPY_NUMBERS;
    macro.copies = macro.copies.filter(
      (_, i) => !changed.has(first + Math.floor(i / COPY_NUMBERS)),
    );
    let copy = first;
    const [same, others] = [new Array<PlacedCell>(), new Array<PlacedCell>()];
    for (const cell of macro.placed) {
      const lists = [new RecordList(), new RecordList()];
      for (const list of cell.places) {
        for (let i = 0; i < list.length; i += 2) {
          lists[changed.has(copy++) ? 1 : 0].append([list[i], list[i + 1]]);
        }
      }
      for (const [i, list] of lists.entries()) {
        const places = [...list.chunks()];
        const count = places.reduce((sum, { length }) => sum + length / 2, 0);
        if (count > 0) [same, others][i].push({ ...cell, count, places });
      }
    }
    macro.placed = same;
    return placeInside(macro.loose, others);
  });
}

/** Whether the rows of all copies of a macro are in line with those of the design. */
function areInLine({ tech, nmPerUnit }: CellLibrary, copies: Int32Array): boolean {
  const [site, row] = [tech.site.width / nmPerUnit, tech.site.height / nmPerUnit];
  for (let at = 0; at < copies.length; at += COPY_NUMBERS) {
    if (copies[at] % site !== 0 || copies[at + 1] % row !== 0) return false;
    if (unpackOrientation(copies[at + 2]).quarterTurns % 2 === 1) return false;
  }
  return true;
}

/** What is known about the shapes of a macro, for all of its copies together. */
function statsOfCopies(
  { count, hiddenCount, extent, sums: [area, x, y] }: ShapeStats,
  copies: Int32Array,
): ShapeStats {
  const total = copies.length / COPY_NUMBERS;
  const boxes = Array.from({ length: total }, (_, i) =>
    boxOfCopy(extent, copies, i * COPY_NUMBERS),
  );
  // Lengths along x become lengths along y in copies that are turned by 90 degrees.
  const isTurned = (i: number) => copies[i * COPY_NUMBERS + 2] % 2 === 1;
  const turned = boxes.filter((_, i) => isTurned(i)).length;
  const straight = total - turned;
  return {
    ...{ count: count * total, hiddenCount: hiddenCount * total },
    extent: count > 0 ? boxes.reduce(unionOf) : extent,
    sums: [area * total, x * straight + y * turned, y * straight + x * turned],
  };
}

/**
 * Adds the standard cells in rows. Returns the corner of the first site. If `low` is given, the
 * corner is at the last site and row before it.
 */
function addStandardCells(
  builder: LayoutBuilder,
  { tech, nmPerUnit, cells }: CellLibrary,
  placed: PlacedCell[],
  low?: Point,
): Point {
  const { skipped } = builder;
  const inLine: PlacedStandardCell[] = [];
  for (const { name, count, places, mirrored, quarterTurns } of placed) {
    const info = cells.get(name)!;
    if (quarterTurns % 2 === 1) {
      skipped.cells += count;
      continue;
    }
    const [left, bottom] = info.corner;
    const space = [left, bottom, left + info.space[0], bottom + info.space[1]];
    const [x, y] = turnBox({ mirrored, quarterTurns }, space, 0);
    // Half a turn flips both ways, and mirroring flips once more upside down.
    const flipX = quarterTurns === 2;
    inLine.push({ info, flipX, flipY: flipX !== mirrored, corner: [x, y], places });
  }

  const site = { x: tech.site.width / nmPerUnit, y: tech.site.height / nmPerUnit };
  const start = (axis: "x" | "y") => {
    const first = firstLine(inLine, axis === "x" ? 0 : 1, site[axis]);
    if (!low) return first;
    const before = first + Math.floor((low[axis] - first) / site[axis]) * site[axis];
    return inLine.length > 0 ? Math.min(first, before) : before;
  };
  const origin = { x: start("x"), y: start("y") };
  for (const { info, flipX, flipY, corner, places } of inLine) {
    const [left, bottom] = [corner[0] - origin.x, corner[1] - origin.y];
    for (const chunk of places) {
      for (let i = 0; i < chunk.length; i += 2) {
        const column = nearInteger((chunk[i] + left) / site.x);
        const row = nearInteger((chunk[i + 1] + bottom) / site.y);
        if (column === null || row === null) skipped.cells++;
        else builder.addCell(info, row, column, flipX, flipY);
      }
    }
  }
  return origin;
}

/** By the key of a layer in the file: the layers that are drawn on it. */
type LayersByKey = Map<number, { layer: number; isFill: boolean }[]>;

/** Several layers can come from the same one in the file, like both kinds of S/D epi. */
function layersByKey({ layers }: Tech): LayersByKey {
  const drawnAs: LayersByKey = new Map();
  const add = (key: number, layer: number, isFill: boolean) =>
    drawnAs.set(key, [...(drawnAs.get(key) ?? []), { layer, isFill }]);
  for (const [layer, { gds, fill }] of layers.entries()) {
    add(layerKey(...gds), layer, false);
    if (fill) add(layerKey(...fill), layer, true);
  }
  return drawnAs;
}

/** Sorts what cells draw by layer. */
function drawingsByLayer(cells: PlacedCell[], drawnAs: LayersByKey): Map<number, Drawing[]> {
  const drawings = new Map<number, Drawing[]>();
  for (const { cell, places, mirrored, quarterTurns } of cells) {
    for (const [key, shapes] of cell?.shapes ?? []) {
      // Labels, outlines and other drawings that aren't part of the chip are on none.
      for (const { layer, isFill } of drawnAs.get(key) ?? []) {
        const [rects, outlines] = [shapes.rects, shapes.outlines].map((list) => [...list.chunks()]);
        const known = drawings.get(layer) ?? [];
        drawings.set(layer, known);
        known.push({ rects, outlines, isFill, orientation: { mirrored, quarterTurns }, places });
      }
    }
  }
  return drawings;
}

interface JobSource extends Contents {
  drawings: Map<number, Drawing[]>;
  origin: Point;
  /** The standard cells, as in `Layout.cells`. */
  cells: Int32Array;
  macros: OpenMacro[];
}

/** Makes a job for each layer. How wide its bins are isn't known yet. */
function layerJobs(
  gds: GdsFile,
  library: CellLibrary,
  { drawings, origin, cells, loose, standardCells, macros }: JobSource,
): LayerJob[] {
  const { layers } = library.tech;
  // Most designs have such layers only in standard cells, and then there is nothing to do.
  const masked = [...drawings.keys()].filter((i) => layers[i].keepInside || layers[i].cutBy);
  const near = new ShapeMap(masked.flatMap((layer) => drawings.get(layer)!));
  const around = masked.length > 0 ? macros.flatMap((macro) => cellsNear(gds, macro, near)) : [];
  const masks = new MaskFinder(gds, [...loose, ...around], standardCells, near);
  const inCells = new Set([...library.cells.values()].flatMap(({ layers }) => [...layers]));
  return [...drawings].map(([layer, own]) => {
    const { keepInside, cutBy } = layers[layer];
    return {
      ...{ library, layer, origin, drawings: own, binBits: 0 },
      // Only cells that have the layer can hide something on it.
      cells: inCells.has(layer) ? cells : null,
      keepInside: keepInside && masks.find(keepInside),
      cutBy: cutBy && masks.find(cutBy),
    };
  });
}

/** The cells in those copies of a macro that are close to some shapes. */
function cellsNear(
  gds: GdsFile,
  { loose, placed, extent, jobs: [{ origin, library }] }: OpenMacro,
  near: ShapeMap,
): PlacedCell[] {
  const rules = library.tech.layers.flatMap(({ keepInside, cutBy }) => [keepInside, cutBy]);
  const reach = Math.max(...rules.map((rule) => (rule?.growX ?? 0) / gds.nmPerUnit));
  const box = [
    ...[extent[0] + origin.x - reach, extent[1] + origin.y - reach],
    ...[extent[2] + origin.x + reach, extent[3] + origin.y + reach],
  ];
  const closest = placed.map((cell) => {
    const places = near.placesNear(cell.places, turnBox(cell, box, 0));
    return { ...cell, places };
  });
  return placeInside(loose, closest);
}

/** Chooses how wide the bins of each layer are. It is the same everywhere, also in macros. */
function chooseBins(jobs: LayerJob[]): void {
  for (const own of Map.groupBy(jobs, ({ layer }) => layer).values()) {
    const [{ library, layer }] = own;
    const lists = own.flatMap(({ drawings, cutBy }) =>
      cutBy ? [drawings, cutBy.drawings] : [drawings],
    );
    const binBits = chooseBinBits(library, layer, lists);
    for (const job of own) job.binBits = binBits;
  }
}

/**
 * Finds out which PDK a file is made with: the one that knows the layers of most polygons. If
 * it isn't clear, the first one wins. Returns null if none knows any of them.
 */
export function techOf(gds: GdsFile, techs: Tech[]): Tech | null {
  const counts = new Map<number, number>();
  for (const { shapes } of gds.cells.values()) {
    for (const [key, { count }] of shapes) counts.set(key, (counts.get(key) ?? 0) + count);
  }
  let best: { tech: Tech | null; count: number } = { tech: null, count: 0 };
  for (const tech of techs) {
    const known = [tech.boundary, ...tech.layers.flatMap(({ gds, fill }) => [gds, fill ?? gds])];
    const keys = new Set(known.map((layer) => layerKey(...layer)));
    const count = [...keys].reduce((sum, key) => sum + (counts.get(key) ?? 0), 0);
    if (count > best.count) best = { tech, count };
  }
  return best.tech;
}

/**
 * Finds the grid that most cells are on, and the first line of it that has a cell. Without any
 * cells, that is 0.
 */
function firstLine(placed: PlacedStandardCell[], axis: 0 | 1, step: number): number {
  const counts = new Map<number, { count: number; first: number }>();
  for (const { corner, places } of placed) {
    for (const chunk of places) {
      for (let i = axis; i < chunk.length; i += 2) {
        const position = chunk[i] + corner[axis];
        const phase = position - Math.floor(position / step + 1e-6) * step;
        const key = Math.round(phase * 1e3);
        const known = counts.get(key);
        if (!known) counts.set(key, { count: 1, first: position });
        else {
          known.count++;
          known.first = Math.min(known.first, position);
        }
      }
    }
  }
  const [best] = [...counts.values()].sort((a, b) => b.count - a.count);
  return best?.first ?? 0;
}

function nearInteger(value: number): number | null {
  const nearest = Math.round(value);
  return nearest >= 0 && Math.abs(value - nearest) < 1e-6 ? nearest : null;
}
