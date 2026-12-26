import { layerKey, type GdsFile } from "@/gds/parse";
import { rangeOf } from "@/gds/ranges";
import { placeCells, placeInside, topCells, turn, type PlacedCell } from "@/gds/walk";
import type { Tech } from "@/pdk/tech";

import { isStandardCell, packCells, type CellInfo, type CellLibrary } from "./cell-library";
import { ChangeFinder, type Block, type CheckedMacro } from "./changed-copies";
import { CopyList } from "./copy-list";
import { extentOfAll, turnBox, type Drawing } from "./drawings";
import { FLAT_NUMBERS, listFlatCells } from "./flat-cells";
import { chooseRows, shiftsOf, splitRows } from "./rows";
import { LayoutBuilder, type Layout } from "./layout";
import type { OnShare } from "./load-progress";
import {
  describeLayer,
  joinStats,
  unionOf,
  type Extent,
  type ShapeBatch,
  type ShapeStats,
  type LooseLayer,
} from "./loose-layers";
import { boxOfCopy, chooseMacros, COPY_NUMBERS, packOrientation, type Macro } from "./macros";
import { MaskFinder, ShapeMap } from "./masks";
import { collectNames, type LayoutNames } from "./shape-names";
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

/** How many places are enough to find the grid that cells are on. */
const SAMPLED_PLACES = 100_000;

/** All places of a standard cell where it has the same orientation. */
interface PlacedStandardCell {
  info: CellInfo;
  flipX: boolean;
  flipY: boolean;
  /** From the cell's place to the lower left corner of its space. */
  corner: [x: number, y: number];
  count: number;
  places: Int32Array[];
}

/** A design that is sorted by layer. */
export interface SortedDesign {
  /** What has to be packed. */
  jobs: LayerJob[];
  /** Large cells with several copies. What they have isn't in the jobs of the design. */
  macros: SortedMacro[];
  /** The standard cells, before anything else. There may be none. */
  start: Layout;
  /**
   * Describes a layer, with what the design has on it, if anything, and all macros. For each macro,
   * `inMacros` has to have at least this layer.
   */
  describe: (
    layer: number,
    own: PackedLayer | undefined,
    inMacros: PackedLayer[][],
  ) => LooseLayer | null;
  /** Makes a layout of the packed layers, which have to be in the same order as the jobs. */
  finish: (layers: PackedLayer[], inMacros: PackedLayer[][]) => Layout;
  /** What the file calls nets and instances. Null if it doesn't. */
  names: (() => LayoutNames) | null;
}

/** A macro that is sorted by layer. Positions in its jobs count from its corner. */
export type SortedMacro = Omit<Macro, "layers"> & { jobs: LayerJob[] };

/** The design or a macro, while it is being sorted. */
interface OpenBlock extends Block {
  /** How much of what isn't in other macros can't be placed. */
  skipped: number;
}

/** The same before anything is known about the macros in it. */
type NewBlock = Omit<OpenBlock, "copies"> & { name: string; macros: PlacedCell[] };
type OpenMacro = OpenBlock & CheckedMacro;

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
  const { jobs, macros, finish, names } = sortDesign(gds, tech);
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
  const layout = finish(
    layers,
    inMacros.map(({ layers }) => layers),
  );
  layout.names = names?.() ?? null;
  return { layout, batches, inMacros: inMacros.map(({ batches }) => batches) };
}

/** About how much of the time has passed after each step of `sortDesign`, from 0 to 1. */
const SORT_ENDS = { library: 0.15, rows: 0.25, cells: 0.95 };

/** The first part of `readDesign`. Packing the layers takes the most time. */
export function sortDesign(gds: GdsFile, tech: Tech, onSorted: OnShare = () => {}): SortedDesign {
  const names = [...gds.cells.keys()].filter((name) => isStandardCell(gds, tech, name));
  const library = packCells(gds, tech, names);
  onSorted(SORT_ENDS.library);
  const isClosed = (name: string) => library.cells.has(name);
  const [top, ...otherTops] = topCells(gds);
  if (top === undefined) throw new Error("The file has no cells");

  const drawnAs = layersByKey(tech);
  const finder = new ChangeFinder(gds);
  // Those inside of others come first, so everything in a block is known when it is its turn.
  const chosen = chooseMacros(gds, top, isClosed, new Set(drawnAs.keys()));
  const blocks = [...chosen, top].map((name) => openBlock(gds, name, isClosed, new Set(chosen)));
  // Standard cells are in the rows of the design, wherever they are. Those that don't fit there are
  // drawn like everything else.
  const shifts = shiftsOf(blocks, library);
  const rows = chooseRows(blocks, shifts, library);
  for (const block of blocks) {
    const { inRows, others } = splitRows(
      block.standardCells,
      shifts.get(block.name)!,
      rows,
      library,
    );
    block.standardCells = inRows;
    block.loose = block.loose.concat(
      others.flatMap((cell) => placeInside(placeCells(gds, cell.name).placed, [cell])),
    );
  }

  const macros: OpenMacro[] = [];
  // A macro can be a small SRAM or a large part of a chip. The more it has, the longer it takes.
  const sizes = blocks.map(({ loose, standardCells }) => countPlaces([...loose, ...standardCells]));
  const cellCounts = blocks.map(({ name, standardCells }) => {
    const copies = shifts.get(name)!.reduce((sum, { count }) => sum + count, 0);
    return countPlaces(standardCells) * copies;
  });
  // The design lists the cells of all copies again, but that is about five times as fast.
  sizes[sizes.length - 1] += cellCounts.reduce((sum, count) => sum + count, 0) / 5;
  const { rows: before, cells: end } = SORT_ENDS;
  const total = sizes.reduce((sum, size) => sum + size, 0);
  let sorted = 0;
  const report = (size: number) =>
    onSorted(before + ((end - before) * (sorted + size)) / Math.max(total, 1));
  report(0);
  for (const { name, ...opened } of blocks.slice(0, -1)) {
    const block = { ...opened, copies: listCopies(opened.macros, macros) };
    takeChanged(block, macros, finder);
    const cell = gds.cells.get(name)!;
    const macro = { ...block, name, cell, ...sortMacro(gds, library, drawnAs, block, macros) };
    macros.push(macro);
    finder.add(macro);
    sorted += sizes[macros.length - 1];
    report(0);
  }
  const last = blocks.at(-1)!;
  const design: OpenBlock = { ...last, copies: listCopies(last.macros, macros) };
  const builder = new LayoutBuilder(library);
  const standardCells = standardCellsIn(design, macros);
  const origin = addStandardCells(builder, library, standardCells, undefined, (share) =>
    report(sizes.at(-1)! * share),
  );
  takeChanged(design, macros, finder);
  const placed = design.copies.placesOf(macros);
  const used = macros
    .map((macro, i) => {
      const { x, y } = macro.jobs[0].origin;
      const corner: Macro["corner"] = [x, y];
      return { ...macro, corner, placed: placed[i], copies: copiesOf(placed[i], { x, y }, origin) };
    })
    .filter(({ copies }) => copies.length > 0)
    // Outer macros often hide those inside of them, so rays should search them first.
    .reverse();

  const jobs = layerJobs(gds, library, {
    ...{ origin, cells: builder.placedCells, standardCells, macros: used },
    drawings: drawingsByLayer(design.loose, drawnAs),
    loose: design.loose,
  });
  chooseBins([...jobs, ...used.flatMap(({ jobs }) => jobs)]);

  builder.origin = [origin.x, origin.y];
  const collected = collectNames(
    gds,
    [design, ...used].flatMap((block) => {
      // Those in standard cells are names of pins.
      const named = block.loose.filter(({ name, cell }) => cell?.names.length && !isClosed(name));
      return "placed" in block ? placeInside(named, block.placed) : named;
    }),
    origin,
    tech,
    (name) => isClosed(name) || used.some((macro) => macro.name === name),
  );

  const { skipped } = builder;
  skipped.tops = otherTops.length;
  const countSkipped = (block: Pick<OpenBlock, "loose" | "skipped">, copies: number) => {
    skipped.other += block.skipped * copies;
    for (const { name, cell, count } of block.loose) {
      if (!cell) skipped.missing.set(name, (skipped.missing.get(name) ?? 0) + count * copies);
    }
  };
  const flatCellsIn = ({ loose }: Pick<Block, "loose">, corner: Macro["corner"]) =>
    listFlatCells(
      loose.filter(({ name }) => isClosed(name)),
      library,
      corner,
    );
  countSkipped(design, 1);
  builder.flatCells = flatCellsIn(design, [origin.x, origin.y]);
  builder.flatCellCount = builder.flatCells.length / FLAT_NUMBERS;
  const flatInMacros = used.map((macro) => flatCellsIn(macro, macro.corner));
  for (const [i, macro] of used.entries()) {
    const copies = countPlaces(macro.placed);
    countSkipped(macro, copies);
    builder.flatCellCount += (flatInMacros[i].length / FLAT_NUMBERS) * copies;
  }
  /** Puts together what the design and the copies of all macros have on a layer. */
  const joinLayer = (layer: number, own: PackedLayer | undefined, inMacros: PackedLayer[][]) => {
    const parts = own ? [own] : [];
    let slantedCount = own?.slantedCount ?? 0;
    let grid = own?.grid;
    for (const [i, { copies }] of used.entries()) {
      const packed = inMacros[i].find(({ grid }) => grid.layer === layer);
      if (!packed) continue;
      const { binBits } = packed.grid;
      // The tracks of the design are in other places than those of the macro.
      grid ??= gridOf({ library, layer, origin, binBits, cells: null, drawings: [] });
      parts.push({ ...packed, stats: statsOfCopies(packed.stats, copies) });
      slantedCount += packed.slantedCount * (copies.length / COPY_NUMBERS);
    }
    return { grid: grid!, slantedCount, stats: joinStats(parts.map(({ stats }) => stats)) };
  };
  const describe: SortedDesign["describe"] = (layer, own, inMacros) => {
    const { grid, stats } = joinLayer(layer, own, inMacros);
    return describeLayer(grid, stats);
  };
  const describeMacros = (inMacros: PackedLayer[][]): Macro[] =>
    used.map(({ name, corner, extent, copies }, i) => {
      const own = inMacros[i].filter(({ stats }) => stats.count > 0);
      const layers = own.map(({ grid }) => grid);
      return { name, corner, extent, copies, layers, flatCells: flatInMacros[i] };
    });
  const finish: SortedDesign["finish"] = (layers, inMacros) => {
    const packed = new Map(layers.map((own) => [own.grid.layer, own]));
    const all = new Set([...layers, ...inMacros.flat()].map(({ grid }) => grid.layer));
    const described = [...all].flatMap((layer) => {
      const { grid, stats, slantedCount } = joinLayer(layer, packed.get(layer), inMacros);
      if (slantedCount > 0) builder.skipShapes(layer, slantedCount);
      builder.hiddenCount += stats.hiddenCount;
      return describeLayer(grid, stats) ?? [];
    });
    return builder.finish(described, describeMacros(inMacros));
  };
  return {
    ...{ jobs, start: builder.start(), describe, finish, names: collected },
    macros: used.map(({ name, corner, extent, copies, jobs }, i) => ({
      ...{ name, corner, extent, copies, jobs, flatCells: flatInMacros[i] },
    })),
  };
}

/** Finds what is in the design or in a macro. */
function openBlock(
  gds: GdsFile,
  name: string,
  isStandardCell: (name: string) => boolean,
  macros: ReadonlySet<string>,
): NewBlock {
  const isMacro = (inner: string) => inner !== name && macros.has(inner);
  const { placed, skipped } = placeCells(
    gds,
    name,
    (inner) => isStandardCell(inner) || isMacro(inner),
  );
  return {
    ...{ name, skipped },
    loose: placed.filter(({ name }) => !isStandardCell(name) && !isMacro(name)),
    standardCells: placed.filter(({ name }) => isStandardCell(name)),
    macros: placed.filter(({ name }) => isMacro(name)),
  };
}

/** Lists the copies in a block at any depth. `macros` has at least those that are in it. */
function listCopies(placed: PlacedCell[], macros: OpenMacro[]): CopyList {
  const indices = new Map(macros.map(({ name }, i) => [name, i]));
  const copies = new CopyList();
  for (const cell of placed) {
    const macro = indices.get(cell.name)!;
    copies.add(macro, cell, macros[macro].copies);
  }
  return copies;
}

/** All standard cells in a block, with those in its macros. */
function standardCellsIn({ standardCells, copies }: Block, macros: OpenMacro[]): PlacedCell[] {
  const placed = copies.placesOf(macros);
  return [
    ...standardCells,
    ...macros.flatMap((macro, i) => placeInside(macro.standardCells, placed[i])),
  ];
}

function countPlaces(placed: PlacedCell[]): number {
  return placed.reduce((sum, { count }) => sum + count, 0);
}

/** Sorts what is in a macro. Its corner is on its own rows, to the lower left of everything. */
function sortMacro(
  gds: GdsFile,
  library: CellLibrary,
  drawnAs: LayersByKey,
  block: OpenBlock,
  macros: OpenMacro[],
): { jobs: LayerJob[]; extent: Extent } {
  const { loose, copies } = block;
  const drawings = drawingsByLayer(loose, drawnAs);
  const [x, y] = extentOfAll([...drawings.values()].flat());
  const builder = new LayoutBuilder(library);
  const standardCells = standardCellsIn(block, macros);
  const origin = addStandardCells(builder, library, standardCells, { x, y });
  const placed = copies.placesOf(macros);
  const jobs = layerJobs(gds, library, {
    ...{ origin, cells: builder.placedCells, loose, standardCells, drawings },
    macros: macros.map((macro, i) => ({ ...macro, placed: placed[i] })),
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
 * Turns copies of macros into a part of the block that they are in, if something else in the block
 * changes them. If the block is a macro as well, that is still stored only once for all its copies.
 */
function takeChanged(block: OpenBlock, macros: OpenMacro[], finder: ChangeFinder): void {
  const changed = finder.find(block);
  if (changed.size === 0) return;
  const { chosen, others } = block.copies.split(changed);
  for (const [i, placed] of chosen.placesOf(macros).entries()) {
    const { loose, standardCells, skipped } = macros[i];
    block.loose = block.loose.concat(placeInside(loose, placed));
    block.standardCells = block.standardCells.concat(placeInside(standardCells, placed));
    block.skipped += skipped * countPlaces(placed);
  }
  block.copies = others;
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
  onAdded: OnShare = () => {},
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
    inLine.push({ info, flipX, flipY: flipX !== mirrored, corner: [x, y], count, places });
  }

  const site = { x: tech.site.width / nmPerUnit, y: tech.site.height / nmPerUnit };
  const start = (axis: "x" | "y") => {
    const first = firstLine(inLine, axis === "x" ? 0 : 1, site[axis]);
    if (!low) return first;
    const before = first + Math.floor((low[axis] - first) / site[axis]) * site[axis];
    return inLine.length > 0 ? Math.min(first, before) : before;
  };
  const origin = { x: start("x"), y: start("y") };
  const total = placed.reduce((sum, { count }) => sum + count, 0);
  builder.reserve(total);
  let added = 0;
  for (const { info, flipX, flipY, corner, count, places } of inLine) {
    builder.addCells(info, places, [corner[0] - origin.x, corner[1] - origin.y], flipX, flipY);
    added += count;
    onAdded(added / total);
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

/** A macro, and where it is placed in a block. */
type PlacedMacro = Pick<OpenMacro, "loose" | "extent" | "jobs"> & { placed: PlacedCell[] };

interface JobSource extends Pick<Block, "loose"> {
  /** All in the block, with those in its macros. */
  standardCells: PlacedCell[];
  drawings: Map<number, Drawing[]>;
  origin: Point;
  /** The standard cells, as in `Layout.cells`. */
  cells: Int32Array;
  macros: PlacedMacro[];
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
  { loose, placed, extent, jobs: [{ origin, library }] }: PlacedMacro,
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
 * cells, that is 0. For the grid, it only looks at a sample.
 */
function firstLine(placed: PlacedStandardCell[], axis: 0 | 1, step: number): number {
  // A whole number, so that rounding doesn't matter.
  const phaseOf = (position: number) =>
    Math.round((position - Math.floor(position / step + 1e-6) * step) * 1e3);

  const total = placed.reduce((sum, { count }) => sum + count, 0);
  const stride = Math.ceil(total / SAMPLED_PLACES) * 2;
  const counts = new Map<number, number>();
  let next = axis as number;
  for (const { corner, places } of placed) {
    for (const chunk of places) {
      for (; next < chunk.length; next += stride) {
        const phase = phaseOf(chunk[next] + corner[axis]);
        counts.set(phase, (counts.get(phase) ?? 0) + 1);
      }
      next -= chunk.length;
    }
  }
  const [best] = [...counts].sort(([, a], [, b]) => b - a);
  if (!best) return 0;

  let first = Infinity;
  for (const { corner, places } of placed) {
    for (const chunk of places) {
      const low = rangeOf(chunk, 2)[axis] + corner[axis];
      if (low >= first) continue;
      if (phaseOf(low) === best[0]) {
        first = low;
        continue;
      }
      for (let i = axis as number; i < chunk.length; i += 2) {
        const position = chunk[i] + corner[axis];
        if (position < first && phaseOf(position) === best[0]) first = position;
      }
    }
  }
  return first;
}
