import { layerKey, type GdsFile, type Orientation } from "@/gds/parse";
import { RecordList } from "@/gds/record-list";
import { isRectilinear, toRects } from "@/gds/rects";
import { placeCells, topCells, turn } from "@/gds/walk";
import { tracksOf, type GdsLayer, type Tech, type Tracks } from "@/pdk/tech";

import { CellCover } from "./cell-cover";
import { isStandardCell, packCells, type CellInfo, type CellLibrary } from "./cell-library";
import { LayoutBuilder, type Layout } from "./layout";
import type { LooseLayerBuilder } from "./loose-layers";

/** How a layer of the GDS file is drawn. */
interface DrawnLayer {
  /** Index into `Tech.layers`. */
  index: number;
  isFill: boolean;
  /** Whether other layers cut this one, which only works within standard cells so far. */
  hasRules: boolean;
  /** In grid units. */
  tracks: Tracks | null;
  /** Whether to look for rows of equal shapes. */
  hasRows: boolean;
  /** Finds what standard cells hide. Null if they have nothing on this layer. */
  cover: CellCover | null;
  target: LooseLayerBuilder;
}

type Box = [x0: number, y0: number, x1: number, y1: number];

/** Boxes of the same size, one step apart along the tracks. The step can be negative. */
interface Row {
  first: Box;
  count: number;
  step: number;
}

/** All places of a standard cell where it has the same orientation. */
interface PlacedStandardCell {
  info: CellInfo;
  flipX: boolean;
  flipY: boolean;
  /** From the cell's place to the lower left corner of its space. */
  corner: [x: number, y: number];
  places: RecordList;
}

/**
 * Turns a placed and routed design into a layout. Standard cells are recognized by their
 * outline, which has to fit a row. Everything else becomes wires where it lies on the tracks
 * of its layer, and boxes where it doesn't. What can't be drawn is counted in `skipped`.
 */
export function readDesign(gds: GdsFile, tech: Tech): Layout {
  const names = [...gds.cells.keys()].filter((name) => isStandardCell(gds, tech, name));
  const library = packCells(gds, tech, names);
  const { cells } = library;
  const [top, ...otherTops] = topCells(gds);
  if (top === undefined) throw new Error("The file has no cells");

  const builder = new LayoutBuilder(library);
  const { skipped } = builder;
  skipped.tops = otherTops.length;
  const { placed, skipped: other } = placeCells(gds, top, (name) => cells.has(name));
  skipped.other = other;

  const standardCells: PlacedStandardCell[] = [];
  for (const { name, places, mirrored, quarterTurns } of placed) {
    const info = cells.get(name);
    if (!info) continue;
    if (quarterTurns % 2 === 1) {
      skipped.cells += places.length / 2;
      continue;
    }
    const [left, bottom] = info.corner;
    const space = [left, bottom, left + info.space[0], bottom + info.space[1]];
    const [x, y] = turnBox({ mirrored, quarterTurns }, space, 0);
    // Half a turn flips both ways, and mirroring flips once more upside down.
    const flipX = quarterTurns === 2;
    standardCells.push({ info, flipX, flipY: flipX !== mirrored, corner: [x, y], places });
  }

  const site = { x: tech.site.width / gds.nmPerUnit, y: tech.site.height / gds.nmPerUnit };
  const origin = { x: firstLine(standardCells, 0, site.x), y: firstLine(standardCells, 1, site.y) };
  for (const { info, flipX, flipY, corner, places } of standardCells) {
    const [left, bottom] = [corner[0] - origin.x, corner[1] - origin.y];
    for (const chunk of places.chunks()) {
      for (let i = 0; i < chunk.length; i += 2) {
        const column = nearInteger((chunk[i] + left) / site.x);
        const row = nearInteger((chunk[i + 1] + bottom) / site.y);
        if (column === null || row === null) skipped.cells++;
        else builder.addCell(info, row, column, flipX, flipY);
      }
    }
  }

  // Now that all cells are known, it is clear which shapes they hide.
  const layerOf = drawnLayers(builder, library, origin);
  for (const { name, cell, places, ...orientation } of placed) {
    if (cells.has(name)) continue;
    const count = places.length / 2;
    if (!cell) {
      skipped.missing.set(name, (skipped.missing.get(name) ?? 0) + count);
      continue;
    }
    const chunks = [...places.chunks()];
    for (const [key, shapes] of cell.shapes) {
      const layer = layerOf(key);
      // Labels, outlines and other drawings that aren't part of the chip.
      if (!layer) continue;
      if (layer.hasRules) {
        builder.skipShapes(layer.index, shapes.count * count);
        continue;
      }
      const cut = new RecordList();
      const slanted = addRects(shapes.outlines, cut);
      if (slanted > 0) builder.skipShapes(layer.index, slanted * count);
      for (const boxes of [shapes.rects, cut]) {
        builder.hiddenCount += addBoxes(layer, boxes, orientation, chunks);
      }
    }
  }
  return builder.finish(origin);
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

/** Returns a function that finds the layer with a key in the GDS file. Null if it isn't drawn. */
function drawnLayers(
  builder: LayoutBuilder,
  library: CellLibrary,
  origin: { x: number; y: number },
): (key: number) => DrawnLayer | null {
  const { tech, nmPerUnit, cells } = library;
  const inCells = new Set([...cells.values()].flatMap(({ layers }) => [...layers]));
  const create = (key: number): DrawnLayer | null => {
    const isLayer = (gds?: GdsLayer) => gds !== undefined && layerKey(...gds) === key;
    const index = tech.layers.findLastIndex(({ gds, fill }) => isLayer(gds) || isLayer(fill));
    if (index < 0) return null;
    const layer = tech.layers[index];
    const isFill = !isLayer(layer.gds);
    const isVia = layer.tracks !== undefined && "of" in layer.tracks;
    const inNm = tracksOf(tech, layer);
    const tracks = inNm && toUnits(inNm, nmPerUnit);
    // Metal that standard cells have, too, stays apart, because they can hide some of it.
    const hasRows = tracks !== null && !isFill && (isVia || !inCells.has(index));
    const hasRules = layer.keepInside !== undefined || layer.cutBy !== undefined;
    const cover =
      inCells.has(index) && !hasRules
        ? new CellCover(library, builder.placedCells, index, origin)
        : null;
    const target = builder.looseLayer(index, tracks);
    return { index, isFill, hasRules, tracks, hasRows, cover, target };
  };
  const known = new Map<number, DrawnLayer | null>();
  return (key) => {
    let layer = known.get(key);
    if (layer === undefined) known.set(key, (layer = create(key)));
    return layer;
  };
}

/** Splits outlines into rectangles. Returns how many have slanted edges and are left out. */
function addRects(outlines: RecordList, boxes: RecordList): number {
  let skipped = 0;
  for (const chunk of outlines.chunks()) {
    for (let i = 0; i < chunk.length; i += 1 + chunk[i]) {
      const points = chunk.subarray(i + 1, i + 1 + chunk[i]);
      if (!isRectilinear(points)) {
        skipped++;
        continue;
      }
      for (const { x0, y0, x1, y1 } of toRects({ shapes: [points] })) {
        boxes.append([x0, y0, x1, y1]);
      }
    }
  }
  return skipped;
}

/**
 * Adds the boxes of a cell to a layer, at each of the places where the cell has the same
 * orientation. Returns how many of them can't be seen, because standard cells hide them.
 */
function addBoxes(
  layer: DrawnLayer,
  boxes: RecordList,
  orientation: Orientation,
  places: Int32Array[],
): number {
  let hidden = 0;
  let row: Row | null = null;
  for (const chunk of boxes.chunks()) {
    for (let i = 0; i < chunk.length; i += 4) {
      const box = turnBox(orientation, chunk, i);
      if (!layer.hasRows) {
        hidden += addBox(layer, box, places);
        continue;
      }
      if (row && continueRow(row, box, layer.tracks!)) continue;
      if (row) hidden += addRow(layer, row, places);
      row = { first: box, count: 1, step: 0 };
    }
  }
  return row ? hidden + addRow(layer, row, places) : hidden;
}

/**
 * Makes a row longer if a box is the next one in it. Files mostly have them in this order, even if
 * it takes several rows. The GPU joins those.
 */
function continueRow(row: Row, box: Box, { direction }: Tracks): boolean {
  const { first, count } = row;
  const [along, across] = direction === "horizontal" ? [0, 1] : [1, 0];
  const distance = box[along] - first[along];
  const step = count === 1 ? distance : row.step;
  const isNext =
    distance === step * count &&
    box[along + 2] - first[along + 2] === distance &&
    box[across] === first[across] &&
    box[across + 2] === first[across + 2] &&
    // Those that touch are not a row.
    Math.abs(step) > first[along + 2] - first[along];
  if (isNext) [row.count, row.step] = [count + 1, step];
  return isNext;
}

/** Adds a row of boxes at each place. Where it is off the tracks, it is taken apart again. */
function addRow(layer: DrawnLayer, { first, count, step }: Row, places: Int32Array[]): number {
  if (count === 1) return addBox(layer, first, places);
  const tracks = layer.tracks!;
  const { target } = layer;
  const along = tracks.direction === "horizontal" ? 0 : 1;
  const length = first[along + 2] - first[along];
  const repeat = { length, step: Math.abs(step) };
  const start = first[along] + Math.min(step * (count - 1), 0);
  const center = centerAcross(tracks, first);
  for (const chunk of places) {
    for (let i = 0; i < chunk.length; i += 2) {
      const track = trackAt(tracks, center + chunk[i + 1 - along]);
      if (track !== null) {
        target.addRun(track, start + chunk[i + along], count, repeat);
        continue;
      }
      for (let j = 0; j < count; j++) {
        const [dx, dy] = along === 0 ? [j * step, 0] : [0, j * step];
        const [x, y] = [chunk[i] + dx, chunk[i + 1] + dy];
        target.addBox(first[0] + x, first[1] + y, first[2] + x, first[3] + y, false);
      }
    }
  }
  return 0;
}

/** Adds a box at each place, as a wire if it lies on a track. Returns how many are hidden. */
function addBox(
  { target, tracks, cover, isFill }: DrawnLayer,
  box: Box,
  places: Int32Array[],
): number {
  const [x0, y0, x1, y1] = box;
  const isHorizontal = tracks?.direction === "horizontal";
  const center = tracks ? centerAcross(tracks, box) : NaN;
  let hidden = 0;
  for (const chunk of places) {
    for (let i = 0; i < chunk.length; i += 2) {
      const x = chunk[i];
      const y = chunk[i + 1];
      if (cover?.hides(x0 + x, y0 + y, x1 + x, y1 + y)) {
        hidden++;
        continue;
      }
      const track = tracks && trackAt(tracks, center + (isHorizontal ? y : x));
      if (track === null) target.addBox(x0 + x, y0 + y, x1 + x, y1 + y, isFill);
      else if (isHorizontal) target.addWire(track, x0 + x, x1 + x, isFill);
      else target.addWire(track, y0 + y, y1 + y, isFill);
    }
  }
  return hidden;
}

/** The center line of a box, across the tracks. NaN if it isn't as wide as a wire. */
function centerAcross({ direction, width }: Tracks, [x0, y0, x1, y1]: Box): number {
  const [low, high] = direction === "horizontal" ? [y0, y1] : [x0, x1];
  return high - low === width ? (low + high) / 2 : NaN;
}

/** The number of the track with this center line, or null if there is none. */
function trackAt({ period, offsets }: Tracks, center: number): number | null {
  const repeat = Math.floor(center / period);
  const offset = center - repeat * period;
  for (let i = 0; i < offsets.length; i++) {
    if (offsets[i] === offset) return repeat * offsets.length + i;
  }
  return null;
}

/** Mirrors and turns the box at a place in a list. */
function turnBox(orientation: Orientation, boxes: ArrayLike<number>, at: number): Box {
  const [ax, ay] = turn(orientation, boxes[at], boxes[at + 1]);
  const [bx, by] = turn(orientation, boxes[at + 2], boxes[at + 3]);
  return [Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx), Math.max(ay, by)];
}

/** Lengths in a tech file are in nm, and those in a design in grid units. */
function toUnits(tracks: Tracks, nmPerUnit: number): Tracks {
  // Rounds off what is left of numbers like 0.25000000000000006.
  const convert = (nm: number) => Math.round((nm / nmPerUnit) * 1e6) / 1e6;
  return {
    direction: tracks.direction,
    width: convert(tracks.width),
    period: convert(tracks.period),
    offsets: tracks.offsets.map(convert),
  };
}

/**
 * Finds the grid that most cells are on, and the first line of it that has a cell. Without any
 * cells, that is 0.
 */
function firstLine(placed: PlacedStandardCell[], axis: 0 | 1, step: number): number {
  const counts = new Map<number, { count: number; first: number }>();
  for (const { corner, places } of placed) {
    for (const chunk of places.chunks()) {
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
