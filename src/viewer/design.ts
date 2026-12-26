import { layerKey, type GdsFile } from "@/gds/parse";
import { rangeOf } from "@/gds/ranges";
import { combine, placeCells, placeInside, topCells, turn, type PlacedCell } from "@/gds/walk";
import type { Tech } from "@/pdk/tech";

import { isStandardCell, packCells, type CellLibrary } from "./cell-library";
import { ChangeFinder, type Block, type CheckedMacro } from "./changed-copies";
import { CopyList } from "./copy-list";
import { extentOfAll, turnBox, type Drawing } from "./drawings";
import { FLAT_NUMBERS, listFlatCells, spaceIn } from "./flat-cells";
import { LayoutBuilder, type AddedRows, type Layout } from "./layout";
import type { OnShare } from "./load-progress";
import {
  describeLayer,
  joinStats,
  NumberList,
  unionOf,
  type ShapeBatch,
  type ShapeStats,
  type LooseLayer,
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
import { cornerOfGrid, countPlaces, splitByGrid, type RowGroup } from "./rows";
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
  /** Those of its standard cells that are off the rows. They are drawn like everything else. */
  flat: PlacedCell[];
}

/** The same before anything is known about the macros in it. */
type NewBlock = Omit<OpenBlock, "copies"> & { name: string; macros: PlacedCell[] };
type OpenMacro = OpenBlock & CheckedMacro & { rows: AddedRows[] };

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

/** How many places of standard cells in macros to look at together. */
const CELLS_AT_ONCE = 1e6;

/** About how much of the time has passed after each step of `sortDesign`, from 0 to 1. */
const SORT_ENDS = { library: 0.15, blocks: 0.95 };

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
  const macros: OpenMacro[] = [];
  const builder = new LayoutBuilder(library);
  builder.reserve(blocks.reduce((sum, { standardCells }) => sum + countPlaces(standardCells), 0));
  // A macro can be a small SRAM or a large part of a chip. The more it has, the longer it takes.
  const sizes = blocks.map(({ loose, standardCells }) => countPlaces([...loose, ...standardCells]));
  const { library: before, blocks: end } = SORT_ENDS;
  const total = sizes.reduce((sum, size) => sum + size, 0);
  let sorted = 0;
  const report = (size: number) => {
    sorted += size;
    onSorted(before + ((end - before) * sorted) / Math.max(total, 1));
  };
  report(0);
  for (const [i, { name, ...opened }] of blocks.slice(0, -1).entries()) {
    const block = { ...opened, copies: listCopies(opened.macros, macros) };
    takeChanged(block, macros, finder);
    const cell = gds.cells.get(name)!;
    const macro = {
      ...block,
      name,
      cell,
      ...sortMacro(gds, builder, library, drawnAs, block, macros),
    };
    macros.push(macro);
    finder.add(macro);
    report(sizes[i]);
  }
  const last = blocks.at(-1)!;
  const design: OpenBlock = { ...last, copies: listCopies(last.macros, macros) };
  takeChanged(design, macros, finder);
  const { grids, others } = splitByGrid(design.standardCells, library);
  design.flat = others;
  const origin = { x: 0, y: 0 };
  if (grids.length > 0) {
    const [first] = grids;
    [origin.x, origin.y] = turn(
      { mirrored: false, quarterTurns: first.quarterTurns },
      ...cornerOfGrid(first, library),
    );
  }
  const designRows = grids.flatMap((grid) => builder.addGrid(grid, origin));
  report(sizes.at(-1)!);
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
  builder.placedGroups = placeGroups(builder.groups, designRows, used);

  const jobs = layerJobs(gds, library, {
    ...{ origin, rows: designRows, macros: used },
    drawings: drawingsByLayer(drawnIn(gds, design), drawnAs),
    ...{ loose: design.loose, standardCells: design.standardCells },
  });
  chooseBins([...jobs, ...used.flatMap(({ jobs }) => jobs)]);

  builder.origin = [origin.x, origin.y];
  const collected = collectNames(
    gds,
    [design, ...used].flatMap((block) => {
      const named = block.loose.filter(({ cell }) => cell?.names.length);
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
  countSkipped(design, 1);
  builder.flatCells = listFlatCells(design.flat, library, [origin.x, origin.y]);
  builder.flatCellCount = builder.flatCells.length / FLAT_NUMBERS;
  const flatInMacros = used.map(({ flat, corner }) => listFlatCells(flat, library, corner));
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
    ...{ name, skipped, flat: [] },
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

/** Everything that a block draws outside of rows. */
function drawnIn(gds: GdsFile, { loose, flat }: Pick<OpenBlock, "loose" | "flat">): PlacedCell[] {
  const inFlat = flat.flatMap((cell) => placeInside(placeCells(gds, cell.name).placed, [cell]));
  return [...loose, ...inFlat];
}

/** Sorts what is in a macro. Its corner is to the lower left of everything outside of rows. */
function sortMacro(
  gds: GdsFile,
  builder: LayoutBuilder,
  library: CellLibrary,
  drawnAs: LayersByKey,
  block: OpenBlock,
  macros: OpenMacro[],
): Pick<OpenMacro, "jobs" | "extent" | "rows" | "flat"> {
  const { loose, standardCells, copies } = block;
  const { grids, others: flat } = splitByGrid(standardCells, library);
  const drawings = drawingsByLayer(drawnIn(gds, { loose, flat }), drawnAs);
  const [x, y] = extentOfAll([...drawings.values()].flat());
  const origin = { x, y };
  const rows = grids.flatMap((grid) => builder.addGrid(grid, origin));
  const placed = copies.placesOf(macros);
  const jobs = layerJobs(gds, library, {
    ...{ origin, rows, loose, standardCells, drawings },
    macros: macros.map((macro, i) => ({ ...macro, placed: placed[i] })),
  });
  return { jobs, extent: jobs.map(extentOf).reduce(unionOf), rows, flat };
}

/**
 * Lists where the groups of rows are, as in `Layout.placedGroups`: those of the design, and those of each
 * macro in all of its copies.
 */
function placeGroups(
  groups: RowGroup[],
  inDesign: AddedRows[],
  macros: { rows: AddedRows[]; copies: Int32Array }[],
): Int32Array {
  const placed = new NumberList();
  for (const { group } of inDesign) {
    for (const number of [...groups[group].place, group, -1]) placed.push(number);
  }
  let copy = 0;
  for (const { rows, copies } of macros) {
    for (let at = 0; at < copies.length; at += COPY_NUMBERS) {
      const outer = unpackOrientation(copies[at + 2]);
      for (const { group } of rows) {
        const [x, y, inner] = groups[group].place;
        const [right, up] = turn(outer, x, y);
        const orientation = packOrientation(combine(outer, unpackOrientation(inner)));
        const place = [copies[at] + right, copies[at + 1] + up, orientation];
        for (const number of [...place, group, copy]) placed.push(number);
      }
      copy++;
    }
  }
  return placed.values.slice();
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
type PlacedMacro = Pick<OpenMacro, "loose" | "standardCells" | "extent" | "jobs"> & {
  placed: PlacedCell[];
};

interface JobSource extends Pick<Block, "loose" | "standardCells"> {
  drawings: Map<number, Drawing[]>;
  origin: Point;
  /** The rows of the block itself. What its macros hide is still drawn. */
  rows: AddedRows[];
  macros: PlacedMacro[];
}

/** Makes a job for each layer. How wide its bins are isn't known yet. */
function layerJobs(
  gds: GdsFile,
  library: CellLibrary,
  { drawings, origin, rows, loose, standardCells, macros }: JobSource,
): LayerJob[] {
  const { layers } = library.tech;
  // Most designs have such layers only in standard cells, and then there is nothing to do.
  const masked = [...drawings.keys()].filter((i) => layers[i].keepInside || layers[i].cutBy);
  const near = new ShapeMap(masked.flatMap((layer) => drawings.get(layer)!));
  const around = masked.length > 0 ? macros.map((macro) => cellsNear(gds, macro, near)) : [];
  const masks = new MaskFinder(
    gds,
    [...loose, ...around.flatMap((own) => own.loose)],
    [...standardCells, ...around.flatMap((own) => own.standardCells)],
    near,
  );
  const inCells = new Set([...library.cells.values()].flatMap(({ layers }) => [...layers]));
  const cells = rows.flatMap(({ origin, cells }) => (origin ? [{ origin, cells }] : []));
  return [...drawings].map(([layer, own]) => {
    const { keepInside, cutBy } = layers[layer];
    return {
      ...{ library, layer, origin, drawings: own, binBits: 0 },
      // Only cells that have the layer can hide something on it.
      cells: inCells.has(layer) && cells.length > 0 ? cells : null,
      keepInside: keepInside && masks.find(keepInside),
      cutBy: cutBy && masks.find(cutBy),
    };
  });
}

/** The cells in those copies of a macro that are close to some shapes. Not all of them have to be. */
function cellsNear(
  gds: GdsFile,
  { loose, standardCells, placed, extent, jobs: [{ origin, library }] }: PlacedMacro,
  near: ShapeMap,
): Pick<Block, "loose" | "standardCells"> {
  const rules = library.tech.layers.flatMap(({ keepInside, cutBy }) => [keepInside, cutBy]);
  const reach = Math.max(...rules.map((rule) => (rule?.growX ?? 0) / gds.nmPerUnit));
  const placesNear = (cells: PlacedCell[], [x0, y0, x1, y1]: number[]) =>
    cells.flatMap((cell) => {
      const places = near.placesNear(
        cell.places,
        turnBox(cell, [x0 - reach, y0 - reach, x1 + reach, y1 + reach], 0),
      );
      const count = places.reduce((sum, { length }) => sum + length / 2, 0);
      return count > 0 ? [{ ...cell, places, count }] : [];
    });
  const box = [
    ...[extent[0] + origin.x, extent[1] + origin.y],
    ...[extent[2] + origin.x, extent[3] + origin.y],
  ];
  const { overhang } = library;
  const inRows = standardCells.flatMap((own) => {
    const [x0, y0, x1, y1] = spaceIn(library.cells.get(own.name)!);
    const space = [x0 - overhang.x, y0 - overhang.y, x1 + overhang.x, y1 + overhang.y];
    const inCell = turnBox(own, space, 0);
    const [low, high] = [0, 2].map((i) =>
      own.places
        .map((list) => rangeOf(list, 2))
        .map((range) => [inCell[i] + range[i], inCell[i + 1] + range[i + 1]]),
    );
    const all = [
      ...[Math.min(...low.map(([x]) => x)), Math.min(...low.map(([, y]) => y))],
      ...[Math.max(...high.map(([x]) => x)), Math.max(...high.map(([, y]) => y))],
    ];
    // Macros can have millions of standard cells, so this only looks at those of some copies at once.
    const most = Math.max(Math.floor(CELLS_AT_ONCE / own.count), 1) * 2;
    return placesNear(placed, all).flatMap((copies) => {
      const parts = copies.places.flatMap((list) =>
        Array.from({ length: Math.ceil(list.length / most) }, (_, i) => {
          const some = { ...copies, places: [list.subarray(i * most, (i + 1) * most)] };
          return placesNear(placeInside([own], [some]), space);
        }).flat(),
      );
      if (parts.length === 0) return [];
      const places = parts.flatMap((part) => part.places);
      return [{ ...parts[0], count: countPlaces(parts), places }];
    });
  });
  return { loose: placeInside(loose, placesNear(placed, box)), standardCells: inRows };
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
