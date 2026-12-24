import { layerKey, type GdsCell, type GdsFile } from "@/gds/parse";
import { RecordList } from "@/gds/record-list";
import { isRectilinear, toRects } from "@/gds/rects";
import { place, topCells, UNMOVED, walk, type Placement } from "@/gds/walk";
import { tracksOf, type Tech, type Tracks } from "@/pdk/tech";

import { CellCover } from "./cell-cover";
import { isStandardCell, packCells, type CellLibrary } from "./cell-library";
import { LayoutBuilder, type Layout } from "./layout";

/** How a layer of the GDS file is drawn. */
interface DrawnLayer {
  /** Index into `Tech.layers`. */
  index: number;
  isFill: boolean;
  isVia: boolean;
  /** Whether other layers cut this one, which only works within standard cells so far. */
  hasRules: boolean;
  /** Whether standard cells have shapes on this layer, too. */
  inCells: boolean;
  /** In grid units. */
  tracks: Tracks | null;
}

/** The rectangles that a cell draws on one layer, in its own coordinates. */
interface Drawing {
  layer: DrawnLayer;
  /** x0, y0, x1, y1. */
  boxes: RecordList;
  /** Rows of equal boxes as x0, y0, x1, y1, number of boxes, step. */
  runs: RecordList;
  /** Number of shapes that can't be drawn. */
  skipped: number;
}

/** Numbers per record in `Drawing.runs`. */
const RUN_NUMBERS = 6;
/** Numbers per cell in the list of placed cells: index, x, y, flips. */
const PLACED_NUMBERS = 4;
/**
 * Rows are only looked for in cells with at most this many boxes on a layer. Those are placed
 * many times. The GPU finds the rows in what is left.
 */
const MAX_JOINED = 5000;

/**
 * Turns a placed and routed design into a layout. Standard cells are recognized by their
 * outline, which has to fit a row. Everything else becomes wires where it lies on the tracks
 * of its layer, and boxes where it doesn't. What can't be drawn is counted in `skipped`.
 */
export function readDesign(gds: GdsFile, tech: Tech): Layout {
  const names = [...gds.cells.keys()].filter((name) => isStandardCell(gds, tech, name));
  const library = packCells(gds, tech, names);
  const { cells } = library;
  const infos = [...cells.values()];
  const [top, ...otherTops] = topCells(gds);
  if (top === undefined) throw new Error("The file has no cells");

  const builder = new LayoutBuilder(library);
  builder.skipped.tops = otherTops.length;

  const placed = new RecordList();
  /** Notes where a standard cell is placed. Returns false if it isn't one. */
  const placeCell = (name: string, placement: Placement): boolean => {
    const cell = cells.get(name);
    if (!cell) return false;
    const { mirrored, quarterTurns } = placement;
    if (quarterTurns % 2 === 1) {
      builder.skipped.cells++;
      return true;
    }
    const [left, bottom] = cell.corner;
    const [x0, y0] = place(placement, left, bottom);
    const [x1, y1] = place(placement, left + cell.space[0], bottom + cell.space[1]);
    // Half a turn flips both ways, and mirroring flips once more upside down.
    const flipX = quarterTurns === 2;
    const flipY = flipX !== mirrored;
    const at = placed.reserve(PLACED_NUMBERS);
    placed.current[at] = cell.index;
    placed.current[at + 1] = Math.min(x0, x1);
    placed.current[at + 2] = Math.min(y0, y1);
    placed.current[at + 3] = (flipX ? 1 : 0) + (flipY ? 2 : 0);
    return true;
  };
  // The file can also be a single standard cell.
  if (!placeCell(top, UNMOVED)) {
    walk(gds, top, { enter: (name, placement) => !placeCell(name, placement) });
  }

  const site = { x: tech.site.width / gds.nmPerUnit, y: tech.site.height / gds.nmPerUnit };
  const origin = { x: firstLine(placed, 1, site.x), y: firstLine(placed, 2, site.y) };
  for (const chunk of placed.chunks()) {
    for (let i = 0; i < chunk.length; i += PLACED_NUMBERS) {
      const flips = chunk[i + 3];
      const column = nearInteger((chunk[i + 1] - origin.x) / site.x);
      const row = nearInteger((chunk[i + 2] - origin.y) / site.y);
      if (column === null || row === null) builder.skipped.cells++;
      else builder.addCell(infos[chunk[i]], row, column, (flips & 1) !== 0, (flips & 2) !== 0);
    }
  }
  if (cells.has(top)) return builder.finish(origin);

  // Now that all cells are known, it is clear which shapes they hide.
  const cover = new CellCover(library, builder.placedCells);
  const isHidden = ({ index, inCells }: DrawnLayer, [x0, y0, x1, y1]: Box) => {
    if (!inCells) return false;
    const [left, right] = [x0 - origin.x, x1 - origin.x];
    return cover.hides(index, { x0: left, y0: y0 - origin.y, x1: right, y1: y1 - origin.y });
  };
  const layers = drawnLayers(library);
  // Vias are placed millions of times, so only sort out once what is in them.
  const drawings = new Map<GdsCell, Drawing[][]>();
  walk(gds, top, {
    enter: (name) => !cells.has(name),
    draw(cell, placement) {
      const turned = placement.quarterTurns % 2;
      const known = drawings.get(cell) ?? [];
      const drawn = (known[turned] ??= drawingsOf(cell, layers, turned === 1));
      drawings.set(cell, known);
      for (const drawing of drawn) {
        const { layer, skipped } = drawing;
        if (skipped > 0) builder.skipShapes(layer.index, skipped);
        addRuns(builder, drawing, placement);
        for (const chunk of drawing.boxes.chunks()) {
          for (let i = 0; i < chunk.length; i += 4) {
            const box = placeBox(placement, chunk, i);
            if (isHidden(layer, box)) builder.hiddenCount++;
            else addShape(builder, layer, box);
          }
        }
      }
    },
    skip: (count) => builder.skipShapes(null, count),
    miss(name) {
      const { missing } = builder.skipped;
      missing.set(name, (missing.get(name) ?? 0) + 1);
    },
  });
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

/** The layers that are drawn, by their key in the GDS file. */
function drawnLayers({ tech, nmPerUnit, cells }: CellLibrary): Map<number, DrawnLayer> {
  const inCells = new Set([...cells.values()].flatMap(({ layers }) => [...layers]));
  const layers = new Map<number, DrawnLayer>();
  for (const [index, layer] of tech.layers.entries()) {
    const tracks = tracksOf(tech, layer);
    const drawn = {
      index,
      isFill: false,
      isVia: layer.tracks !== undefined && "of" in layer.tracks,
      hasRules: layer.keepInside !== undefined || layer.cutBy !== undefined,
      inCells: inCells.has(index),
      tracks: tracks && toUnits(tracks, nmPerUnit),
    };
    layers.set(layerKey(...layer.gds), drawn);
    if (layer.fill) layers.set(layerKey(...layer.fill), { ...drawn, isFill: true });
  }
  return layers;
}

/** Splits what a cell draws into boxes, and finds evenly spaced rows among them. */
function drawingsOf(
  { shapes }: GdsCell,
  layers: Map<number, DrawnLayer>,
  turned: boolean,
): Drawing[] {
  const none = new RecordList();
  return [...shapes].flatMap(([key, { count, rects, outlines }]) => {
    const layer = layers.get(key);
    // Labels, outlines and other drawings that aren't part of the chip.
    if (!layer) return [];
    if (layer.hasRules) return { layer, boxes: none, runs: none, skipped: count };
    let boxes = rects;
    let skipped = 0;
    if (outlines.length > 0) {
      boxes = new RecordList();
      for (const chunk of rects.chunks()) boxes.append(chunk);
      skipped = addRects(outlines, boxes);
    }
    // Metal that standard cells have, too, stays apart, because they can hide some of it.
    const canJoin = layer.tracks && !layer.isFill && (layer.isVia || !layer.inCells);
    if (!layer.tracks || !canJoin || boxes.length > MAX_JOINED * 4) {
      return { layer, boxes, runs: none, skipped };
    }
    const alongX = (layer.tracks.direction === "horizontal") !== turned;
    return { layer, ...joinBoxes(boxes, alongX), skipped };
  });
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

/** Joins boxes of the same size that follow each other at even distances. */
function joinBoxes(list: RecordList, alongX: boolean): Pick<Drawing, "boxes" | "runs"> {
  const boxes = [...list.chunks()].flatMap((chunk) => [...chunk]);
  // Where the numbers across and along the row are.
  const [across, along] = alongX ? [1, 0] : [0, 1];
  const order = Array.from({ length: boxes.length / 4 }, (_, i) => i * 4).sort(
    (a, b) => boxes[a + across] - boxes[b + across] || boxes[a + along] - boxes[b + along],
  );
  const single = new RecordList();
  const runs = new RecordList();
  const isAlike = (a: number, b: number) =>
    boxes[a + across] === boxes[b + across] &&
    boxes[a + across + 2] === boxes[b + across + 2] &&
    boxes[a + along + 2] - boxes[a + along] === boxes[b + along + 2] - boxes[b + along];
  for (let first = 0; first < order.length;) {
    const at = order[first];
    let last = first;
    let step = 0;
    while (last + 1 < order.length && isAlike(at, order[last + 1])) {
      const next = boxes[order[last + 1] + along] - boxes[order[last] + along];
      if (last > first && next !== step) break;
      // Those that touch are not a row.
      if (next <= boxes[at + along + 2] - boxes[at + along]) break;
      step = next;
      last++;
    }
    const count = last - first + 1;
    const corners = [...boxes.slice(at, at + 2), ...boxes.slice(order[last] + 2, order[last] + 4)];
    if (count === 1) single.append(corners);
    else runs.append([...corners, count, step]);
    first = last + 1;
  }
  return { boxes: single, runs };
}

/** Adds a cell's rows of boxes. Those that are off the tracks are taken apart again. */
function addRuns(builder: LayoutBuilder, { layer, runs }: Drawing, placement: Placement): void {
  for (const chunk of runs.chunks()) {
    for (let i = 0; i < chunk.length; i += RUN_NUMBERS) {
      const box = placeBox(placement, chunk, i);
      const [count, step] = [chunk[i + 4], chunk[i + 5]];
      const tracks = layer.tracks!;
      const along = tracks.direction === "horizontal" ? 0 : 1;
      const length = box[along + 2] - box[along] - (count - 1) * step;
      const track = trackOf(tracks, box);
      if (track !== null) {
        builder.addRun(layer.index, tracks, track, box[along], count, { length, step });
        continue;
      }
      for (let j = 0; j < count; j++) {
        const single: Box = [...box];
        single[along] += j * step;
        single[along + 2] = single[along] + length;
        builder.addBox(layer.index, tracks, single);
      }
    }
  }
}

/** Adds a box as a wire if it lies on a track. */
function addShape(builder: LayoutBuilder, { index, tracks, isFill }: DrawnLayer, box: Box): void {
  const track = tracks && trackOf(tracks, box);
  if (!tracks || track === null) return builder.addBox(index, tracks, box, isFill);
  const along = tracks.direction === "horizontal" ? 0 : 1;
  builder.addWire(index, tracks, track, box[along], box[along + 2], isFill);
}

/** The number of the track that a box fills from side to side, or null if there is none. */
function trackOf({ direction, width, period, offsets }: Tracks, box: Box): number | null {
  const across = direction === "horizontal" ? 1 : 0;
  if (box[across + 2] - box[across] !== width) return null;
  const center = (box[across] + box[across + 2]) / 2;
  const repeat = Math.floor(center / period);
  const track = offsets.indexOf(center - repeat * period);
  return track < 0 ? null : repeat * offsets.length + track;
}

type Box = [x0: number, y0: number, x1: number, y1: number];

/** Moves the box at a place in a list to where its cell is placed. */
function placeBox(placement: Placement, boxes: Int32Array, at: number): Box {
  const [ax, ay] = place(placement, boxes[at], boxes[at + 1]);
  const [bx, by] = place(placement, boxes[at + 2], boxes[at + 3]);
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
function firstLine(placed: RecordList, axis: number, step: number): number {
  if (placed.length === 0) return 0;
  const counts = new Map<number, { count: number; first: number }>();
  for (const chunk of placed.chunks()) {
    for (let i = axis; i < chunk.length; i += PLACED_NUMBERS) {
      const position = chunk[i];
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
  return [...counts.values()].sort((a, b) => b.count - a.count)[0].first;
}

function nearInteger(value: number): number | null {
  const nearest = Math.round(value);
  return nearest >= 0 && Math.abs(value - nearest) < 1e-6 ? nearest : null;
}
