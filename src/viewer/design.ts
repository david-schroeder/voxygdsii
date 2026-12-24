import type { GdsFile, GdsPolygon } from "@/gds/parse";
import { isRectilinear, toRects, type Rect } from "@/gds/rects";
import { place, topCells, UNMOVED, walk, type Placement, type Visitor } from "@/gds/walk";
import { tracksOf, type Tech, type Tracks } from "@/pdk/tech";

import { CellCover } from "./cell-cover";
import { isStandardCell, packCells, type CellLibrary } from "./cell-library";
import { LayoutBuilder, type Layout } from "./layout";
import { NumberList } from "./loose-layers";

/** How a layer of the GDS file is drawn. */
interface DrawnLayer {
  /** GDS layer number and datatype as one number. */
  key: number;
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
  boxes: Int32Array;
  /** Rows of equal boxes as x0, y0, x1, y1, number of boxes, step. */
  runs: Int32Array;
  /** Number of shapes that can't be drawn. */
  skipped: number;
}

/** Numbers per cell in the list of placed cells: index, x, y, flips. */
const PLACED_NUMBERS = 4;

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
  const layers = drawnLayers(library);
  const placed = new NumberList();
  // Shapes that cells might hide, until all cells are known: key of the layer, x0, y0, x1, y1.
  const maybeHidden = new NumberList();
  const drawings = new Map<GdsPolygon[], Drawing[][]>();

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
    const flips = (flipX ? 1 : 0) + (flipY ? 2 : 0);
    for (const v of [cell.index, Math.min(x0, x1), Math.min(y0, y1), flips]) placed.push(v);
    return true;
  };

  const visitor: Visitor = {
    enter: (name, placement) => !placeCell(name, placement),
    polygons(polygons, placement) {
      // Vias are placed millions of times, so only sort out once what is in them.
      const turned = placement.quarterTurns % 2;
      const known = drawings.get(polygons) ?? [];
      const drawn = (known[turned] ??= drawingsOf(polygons, layers, turned === 1));
      drawings.set(polygons, known);
      for (const drawing of drawn) {
        const { layer, boxes, skipped } = drawing;
        if (skipped > 0) builder.skipShapes(layer.index, skipped);
        addRuns(builder, drawing, placement);
        for (let i = 0; i < boxes.length; i += 4) {
          const box = placeBox(placement, boxes, i);
          if (!layer.inCells) addShape(builder, layer, box);
          else for (const v of [layer.key, ...box]) maybeHidden.push(v);
        }
      }
    },
    skip: (count) => builder.skipShapes(null, count),
  };
  // The file can also be a single standard cell.
  if (!placeCell(top, UNMOVED)) walk(gds, top, visitor);

  const site = { x: tech.site.width / gds.nmPerUnit, y: tech.site.height / gds.nmPerUnit };
  const positions = placed.values;
  const origin = { x: firstLine(positions, 1, site.x), y: firstLine(positions, 2, site.y) };
  for (let i = 0; i < positions.length; i += PLACED_NUMBERS) {
    const [index, x, y, flips] = positions.subarray(i, i + PLACED_NUMBERS);
    const column = nearInteger((x - origin.x) / site.x);
    const row = nearInteger((y - origin.y) / site.y);
    if (column === null || row === null) builder.skipped.cells++;
    else builder.addCell(infos[index], row, column, (flips & 1) !== 0, (flips & 2) !== 0);
  }

  const cover = new CellCover(library, builder.placedCells);
  const waiting = maybeHidden.values;
  for (let i = 0; i < waiting.length; i += 5) {
    const [key, x0, y0, x1, y1] = waiting.subarray(i, i + 5);
    const layer = layers.get(key)!;
    const [left, right] = [x0 - origin.x, x1 - origin.x];
    const [low, high] = [y0 - origin.y, y1 - origin.y];
    if (cover.hides(layer.index, { x0: left, y0: low, x1: right, y1: high })) builder.hiddenCount++;
    else addShape(builder, layer, [x0, y0, x1, y1]);
  }
  return builder.finish(origin);
}

/**
 * Finds out which PDK a file is made with: the one that knows the layers of most polygons. If
 * it isn't clear, the first one wins. Returns null if none knows any of them.
 */
export function techOf(gds: GdsFile, techs: Tech[]): Tech | null {
  const counts = new Map<number, number>();
  for (const { polygons } of gds.cells.values()) {
    for (const { layer, datatype } of polygons) {
      const key = keyOf(layer, datatype);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  let best: { tech: Tech | null; count: number } = { tech: null, count: 0 };
  for (const tech of techs) {
    const known = [tech.boundary, ...tech.layers.flatMap(({ gds, fill }) => [gds, fill ?? gds])];
    const keys = new Set(known.map((layer) => keyOf(...layer)));
    const count = [...keys].reduce((sum, key) => sum + (counts.get(key) ?? 0), 0);
    if (count > best.count) best = { tech, count };
  }
  return best.tech;
}

function drawnLayers({ tech, nmPerUnit, cells }: CellLibrary): Map<number, DrawnLayer> {
  const inCells = new Set([...cells.values()].flatMap(({ layers }) => [...layers]));
  const layers = new Map<number, DrawnLayer>();
  for (const [index, layer] of tech.layers.entries()) {
    const tracks = tracksOf(tech, layer);
    const drawn = {
      key: keyOf(...layer.gds),
      index,
      isFill: false,
      isVia: layer.tracks !== undefined && "of" in layer.tracks,
      hasRules: layer.keepInside !== undefined || layer.cutBy !== undefined,
      inCells: inCells.has(index),
      tracks: tracks && toUnits(tracks, nmPerUnit),
    };
    layers.set(drawn.key, drawn);
    if (!layer.fill) continue;
    const key = keyOf(...layer.fill);
    layers.set(key, { ...drawn, key, isFill: true });
  }
  return layers;
}

/** Splits the polygons of a cell into boxes, and finds evenly spaced rows among them. */
function drawingsOf(
  polygons: GdsPolygon[],
  layers: Map<number, DrawnLayer>,
  turned: boolean,
): Drawing[] {
  const byLayer = new Map<DrawnLayer, { boxes: NumberList; skipped: number }>();
  for (const { layer, datatype, points } of polygons) {
    const drawn = layers.get(keyOf(layer, datatype));
    // Labels, outlines and other drawings that aren't part of the chip.
    if (!drawn) continue;
    let entry = byLayer.get(drawn);
    if (!entry) byLayer.set(drawn, (entry = { boxes: new NumberList(), skipped: 0 }));
    const rects = drawn.hasRules ? null : rectsOf(points);
    if (!rects) entry.skipped++;
    else
      for (const { x0, y0, x1, y1 } of rects) [x0, y0, x1, y1].forEach((v) => entry.boxes.push(v));
  }
  return [...byLayer].map(([layer, { boxes, skipped }]) => {
    // Metal that standard cells have, too, stays apart until it is clear what they hide.
    const canJoin = layer.tracks && !layer.isFill && (layer.isVia || !layer.inCells);
    if (!layer.tracks || !canJoin) {
      return { layer, boxes: boxes.values.slice(), runs: new Int32Array(0), skipped };
    }
    const alongX = (layer.tracks.direction === "horizontal") !== turned;
    return { layer, ...joinBoxes(boxes.values, alongX), skipped };
  });
}

/** Joins boxes of the same size that follow each other at even distances. */
function joinBoxes(boxes: Int32Array, alongX: boolean): Pick<Drawing, "boxes" | "runs"> {
  // Where the numbers across and along the row are.
  const [across, along] = alongX ? [1, 0] : [0, 1];
  const order = Array.from({ length: boxes.length / 4 }, (_, i) => i * 4).sort(
    (a, b) => boxes[a + across] - boxes[b + across] || boxes[a + along] - boxes[b + along],
  );
  const single = new NumberList();
  const runs = new NumberList();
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
    const corners = [
      ...boxes.subarray(at, at + 2),
      ...boxes.subarray(order[last] + 2, order[last] + 4),
    ];
    if (count === 1) corners.forEach((v) => single.push(v));
    else [...corners, count, step].forEach((v) => runs.push(v));
    first = last + 1;
  }
  return { boxes: single.values.slice(), runs: runs.values.slice() };
}

/** Adds a cell's rows of boxes. Those that are off the tracks are taken apart again. */
function addRuns(builder: LayoutBuilder, { layer, runs }: Drawing, placement: Placement): void {
  for (let i = 0; i < runs.length; i += 6) {
    const box = placeBox(placement, runs, i);
    const [count, step] = runs.subarray(i + 4, i + 6);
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

/** The rectangles that make up a polygon, or null if it has slanted edges. */
function rectsOf(points: Int32Array): Rect[] | null {
  if (points.length === 8) {
    const [ax, ay, bx, by, cx, cy, dx, dy] = points;
    const isRectangle =
      (ay === by && bx === cx && cy === dy && dx === ax) ||
      (ax === bx && by === cy && cx === dx && dy === ay);
    if (isRectangle && ax !== cx && ay !== cy) {
      const [x0, x1] = ax < cx ? [ax, cx] : [cx, ax];
      const [y0, y1] = ay < cy ? [ay, cy] : [cy, ay];
      return [{ x0, y0, x1, y1 }];
    }
  }
  return isRectilinear(points) ? toRects({ shapes: [points] }) : null;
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
function firstLine(placed: Int32Array, axis: number, step: number): number {
  if (placed.length === 0) return 0;
  const counts = new Map<number, number>();
  const phaseOf = (position: number) => {
    const phase = position - Math.floor(position / step + 1e-6) * step;
    return Math.round(phase * 1e3) / 1e3;
  };
  for (let i = axis; i < placed.length; i += PLACED_NUMBERS) {
    const phase = phaseOf(placed[i]);
    counts.set(phase, (counts.get(phase) ?? 0) + 1);
  }
  const [usual] = [...counts].sort((a, b) => b[1] - a[1])[0];
  let first = Infinity;
  for (let i = axis; i < placed.length; i += PLACED_NUMBERS) {
    if (phaseOf(placed[i]) === usual) first = Math.min(first, placed[i]);
  }
  return first;
}

function nearInteger(value: number): number | null {
  const nearest = Math.round(value);
  return nearest >= 0 && Math.abs(value - nearest) < 1e-6 ? nearest : null;
}

function keyOf(layer: number, datatype: number): number {
  return layer * 0x10000 + datatype;
}
