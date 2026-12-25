import { layerKey, type GdsFile } from "@/gds/parse";
import { placeCells, topCells, type PlacedCell } from "@/gds/walk";
import type { Tech } from "@/pdk/tech";

import { isStandardCell, packCells, type CellInfo, type CellLibrary } from "./cell-library";
import { turnBox, type Drawing } from "./drawings";
import { LayoutBuilder, type Layout } from "./layout";
import type { ShapeBatch } from "./loose-layers";
import { MaskFinder, ShapeMap } from "./masks";
import {
  chooseBinBits,
  cutJob,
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
interface SortedDesign {
  /** What has to be packed. */
  jobs: LayerJob[];
  /** Makes a layout of the packed layers, which have to be in the same order. */
  finish: (layers: PackedLayer[]) => Layout;
}

/**
 * Turns a placed and routed design into a layout. Standard cells are recognized by their
 * outline, which has to fit a row. Everything else becomes wires where it lies on the tracks
 * of its layer, and boxes where it doesn't. What can't be drawn is counted in `skipped`. The
 * batches are listed by layer.
 */
export function readDesign(
  gds: GdsFile,
  tech: Tech,
): { layout: Layout; batches: Map<number, ShapeBatch[]> } {
  const { jobs, finish } = sortDesign(gds, tech);
  const batches = new Map<number, ShapeBatch[]>();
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
  return { layout: finish(layers), batches };
}

/** The first part of `readDesign`. Packing the layers takes the most time. */
export function sortDesign(gds: GdsFile, tech: Tech): SortedDesign {
  const names = [...gds.cells.keys()].filter((name) => isStandardCell(gds, tech, name));
  const library = packCells(gds, tech, names);
  const { cells } = library;
  const [top, ...otherTops] = topCells(gds);
  if (top === undefined) throw new Error("The file has no cells");

  const builder = new LayoutBuilder(library);
  const { placed, skipped } = placeCells(gds, top, (name) => cells.has(name));
  builder.skipped.tops = otherTops.length;
  builder.skipped.other = skipped;
  const origin = addStandardCells(builder, library, placed);
  const jobs = layerJobs(gds, builder, library, origin, placed);
  const finish = (layers: PackedLayer[]) => {
    for (const [i, { hiddenCount, slantedCount }] of layers.entries()) {
      if (slantedCount > 0) builder.skipShapes(jobs[i].layer, slantedCount);
      builder.hiddenCount += hiddenCount;
    }
    return builder.finish(layers.flatMap(({ layer }) => layer ?? []));
  };
  return { jobs, finish };
}

/** Adds the standard cells in rows. Returns the corner of the first site. */
function addStandardCells(
  builder: LayoutBuilder,
  { tech, nmPerUnit, cells }: CellLibrary,
  placed: PlacedCell[],
): { x: number; y: number } {
  const { skipped } = builder;
  const inLine: PlacedStandardCell[] = [];
  for (const { name, count, places, mirrored, quarterTurns } of placed) {
    const info = cells.get(name);
    if (!info) continue;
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
  const origin = { x: firstLine(inLine, 0, site.x), y: firstLine(inLine, 1, site.y) };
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

/** Sorts what lies outside the standard cells by layer. They have to be in the layout already. */
function layerJobs(
  gds: GdsFile,
  builder: LayoutBuilder,
  library: CellLibrary,
  origin: { x: number; y: number },
  placed: PlacedCell[],
): LayerJob[] {
  const { layers } = library.tech;
  // Several layers can come from the same one in the file, like both kinds of S/D epi.
  const drawnAs = new Map<number, { layer: number; isFill: boolean }[]>();
  const addKey = (key: number, layer: number, isFill: boolean) =>
    drawnAs.set(key, [...(drawnAs.get(key) ?? []), { layer, isFill }]);
  for (const [layer, { gds, fill }] of layers.entries()) {
    addKey(layerKey(...gds), layer, false);
    if (fill) addKey(layerKey(...fill), layer, true);
  }

  const { missing } = builder.skipped;
  const loose = placed.filter(({ name }) => !library.cells.has(name));
  const drawings = new Map<number, Drawing[]>();
  for (const { name, cell, count, places, ...orientation } of loose) {
    if (!cell) missing.set(name, (missing.get(name) ?? 0) + count);
    for (const [key, shapes] of cell?.shapes ?? []) {
      // Labels, outlines and other drawings that aren't part of the chip are on none.
      for (const { layer, isFill } of drawnAs.get(key) ?? []) {
        const [rects, outlines] = [shapes.rects, shapes.outlines].map((list) => [...list.chunks()]);
        const known = drawings.get(layer) ?? [];
        drawings.set(layer, known);
        known.push({ rects, outlines, isFill, orientation, places });
      }
    }
  }

  // Most designs have such layers only in standard cells, and then there is nothing to do.
  const masked = [...drawings.keys()].filter((i) => layers[i].keepInside || layers[i].cutBy);
  const near = new ShapeMap(masked.flatMap((layer) => drawings.get(layer)!));
  const standardCells = placed.filter(({ name }) => library.cells.has(name));
  const masks = new MaskFinder(gds, loose, standardCells, near);
  const inCells = new Set([...library.cells.values()].flatMap(({ layers }) => [...layers]));
  return [...drawings].map(([layer, own]) => {
    const { keepInside, cutBy } = layers[layer];
    const cut = cutBy && masks.find(cutBy);
    return {
      ...{ library, layer, origin, drawings: own },
      // Only cells that have the layer can hide something on it.
      cells: inCells.has(layer) ? builder.placedCells : null,
      binBits: chooseBinBits(library, layer, cut ? [own, cut.drawings] : [own]),
      ...{ keepInside: keepInside && masks.find(keepInside), cutBy: cut },
    };
  });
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
