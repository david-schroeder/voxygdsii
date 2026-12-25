import type { Orientation } from "@/gds/parse";
import { RecordList } from "@/gds/record-list";
import { isRectilinear, toRects } from "@/gds/rects";
import { turn } from "@/gds/walk";
import { tracksOf, type Tracks } from "@/pdk/tech";

import { CellCover } from "./cell-cover";
import type { CellLibrary } from "./cell-library";
import {
  binBitsFor,
  describeLayer,
  extentOfTiles,
  HELD_SHAPES,
  LayerPacker,
  RepeatFinder,
  TileEstimate,
  tilesIn,
  tileTracks,
  type Extent,
  type LayerGrid,
  type LooseLayer,
  type Repeat,
  type ShapeBatch,
  type ShapeSink,
  type ShapeStats,
  type TileArea,
} from "./loose-layers";

/** Everything that a design has on one layer outside the standard cells. */
export interface LayerJob {
  library: CellLibrary;
  /** Index into `Tech.layers`. */
  layer: number;
  /** The corner of the first site, from the design's origin. */
  origin: { x: number; y: number };
  /** All standard cells, as in `Layout.cells`, or null if they have nothing on this layer. */
  cells: Int32Array | null;
  drawings: Drawing[];
}

/** What a cell draws on the layer, and all places where it has the same orientation. */
export interface Drawing {
  /** x0, y0, x1, y1 of each rectangle. */
  rects: Int32Array[];
  /** All other shapes, as in `Shapes.outlines`. */
  outlines: Int32Array[];
  isFill: boolean;
  orientation: Orientation;
  /** x, y of each place. */
  places: Int32Array[];
}

/** Some of a layer's shapes, and how its tiles are arranged. */
export interface LayerBatch {
  grid: LayerGrid;
  batch: ShapeBatch;
}

/** Some tiles of a layer that has too many shapes to pack all of it at once. */
export interface LayerPart {
  grid: LayerGrid;
  /** All tiles of the layer. */
  area: TileArea;
  /** The tiles of this part, counted row by row within the area. */
  tiles: number[];
}

/** A layer that is packed in parts. */
export interface SplitLayer {
  /** Has all outlines cut into rectangles. */
  job: LayerJob;
  parts: LayerPart[];
  /** Number of shapes that can't be drawn, because they have slanted edges. */
  slantedCount: number;
}

/** What is known about a layer or a part of it once it has been packed. */
export interface PackedPart {
  grid: LayerGrid;
  stats: ShapeStats;
  /** As in `PackedLayer`. */
  slantedCount: number;
}

export interface PackedLayer {
  /** Null if there is nothing to see. */
  layer: LooseLayer | null;
  /** Number of shapes that can't be seen, because standard cells hide them. */
  hiddenCount: number;
  /** Number of shapes that can't be drawn, because they have slanted edges. */
  slantedCount: number;
}

type Box = [x0: number, y0: number, x1: number, y1: number];

/** Boxes of the same size, one step apart along the tracks. The step can be negative. */
interface Row {
  first: Box;
  count: number;
  step: number;
}

/** How many boxes to look at for the width of common wires. */
const WIDTH_SAMPLE = 10_000;
/** How many shapes to look at to find out where they are. */
const SAMPLED_SHAPES = 1e6;

/**
 * Turns shapes into wires where they lie on the tracks of the layer, and into boxes elsewhere. This
 * holds all of them at once. For large layers, use `splitLayer` and `cutJob` first.
 */
export function* packLayer(job: LayerJob, part?: LayerPart): Generator<LayerBatch, PackedPart> {
  const source = new LayerSource(job, part);
  const { grid, slantedCount } = source;
  const packer = new LayerPacker(grid, part?.area ?? tilesIn(extentOf(job)), part?.tiles);
  source.visit(packer);
  for (const batch of packer.batches()) yield { grid, batch };
  return { grid, stats: packer.stats, slantedCount };
}

/** Splits the tiles of a layer if it has too many shapes to hold at once. Null if it hasn't. */
export function splitLayer(job: LayerJob, mostHeld = HELD_SHAPES): SplitLayer | null {
  if (countShapes(job) <= mostHeld) return null;
  // To know roughly how many shapes there are, it doesn't matter which of them are hidden.
  const source = new LayerSource(job, { canSkipCover: true });
  const count = source.countRows();
  if (count <= mostHeld) return null;
  const { grid, drawings, slantedCount } = source;
  const area = tilesIn(extentOf(job));
  const step = Math.ceil(count / SAMPLED_SHAPES);
  const estimate = new TileEstimate(grid, area);
  source.visit(estimate, step);
  const parts = estimate.planParts(mostHeld / step).map((tiles) => ({ grid, area, tiles }));
  return { job: { ...job, drawings }, parts, slantedCount };
}

/** Copies what a part of a layer needs, and leaves out most of the rest. */
export function cutJob({ job }: SplitLayer, { area, tiles }: LayerPart): LayerJob {
  const { library, origin, cells } = job;
  const [left, bottom, right, top] = extentOfTiles(area, tiles);
  const window: Box = [left + origin.x, bottom + origin.y, right + origin.x, top + origin.y];
  const drawings = job.drawings.flatMap((drawing) => {
    const [x0, y0, x1, y1] = boundsOf(drawing);
    const range: Box = [window[0] - x1, window[1] - y1, window[2] - x0, window[3] - y0];
    const places = pairsIn(drawing.places, range);
    if (places.length === 0) return [];
    return { ...drawing, places: [places], rects: rectsIn(drawing, places, window) };
  });
  if (!cells) return { ...job, drawings };
  // Cells can only hide what lies within one row, but the row can reach far out of the window.
  const row = library.tech.site.height / library.nmPerUnit;
  const rows: Box = [-Infinity, bottom / row - 2, Infinity, top / row + 1];
  return { ...job, drawings, cells: pairsIn([cells], rows) };
}

/** The pairs of numbers from some lists that lie inside a box. */
function pairsIn(lists: Int32Array[], [x0, y0, x1, y1]: Box): Int32Array<ArrayBuffer> {
  const isInside = (x: number, y: number) => x > x0 && x < x1 && y > y0 && y < y1;
  let count = 0;
  for (const list of lists) {
    for (let i = 0; i < list.length; i += 2) if (isInside(list[i], list[i + 1])) count++;
  }
  const inside = new Int32Array(count * 2);
  let next = 0;
  for (const list of lists) {
    for (let i = 0; i < list.length; i += 2) {
      if (!isInside(list[i], list[i + 1])) continue;
      inside[next++] = list[i];
      inside[next++] = list[i + 1];
    }
  }
  return inside;
}

/** The rectangles of a drawing that reach into a window at any of the places. */
function rectsIn({ rects, orientation }: Drawing, places: Int32Array, window: Box): Int32Array[] {
  const count = rects.reduce((sum, { length }) => sum + length / 4, 0);
  // Cells with many places are small, so they are either in the window or not.
  if (places.length / 2 > count) return rects.map((chunk) => chunk.slice());
  return rects.map((chunk) => {
    const inside = new Int32Array(chunk.length);
    let next = 0;
    for (let i = 0; i < chunk.length; i += 4) {
      const [x0, y0, x1, y1] = turnBox(orientation, chunk, i);
      const [left, bottom] = [window[0] - x1, window[1] - y1];
      const [right, top] = [window[2] - x0, window[3] - y0];
      for (let k = 0; k < places.length; k += 2) {
        const [x, y] = [places[k], places[k + 1]];
        if (x <= left || x >= right || y <= bottom || y >= top) continue;
        for (let j = 0; j < 4; j++) inside[next++] = chunk[i + j];
        break;
      }
    }
    return inside.slice(0, next);
  });
}

/** How many shapes a job has. */
export function countShapes({ drawings }: LayerJob): number {
  const lengthOf = (lists: Int32Array[]) => lists.reduce((sum, { length }) => sum + length, 0);
  return drawings.reduce(
    (sum, { rects, places }) => sum + ((lengthOf(rects) / 4) * lengthOf(places)) / 2,
    0,
  );
}

/** Puts together what is known about all parts of a layer. */
export function joinParts(parts: PackedPart[], slantedCount = 0): PackedLayer {
  const [{ grid }] = parts;
  return {
    layer: describeLayer(
      grid,
      parts.map(({ stats }) => stats),
    ),
    hiddenCount: parts.reduce((sum, { stats }) => sum + stats.hiddenCount, 0),
    slantedCount: parts.reduce((sum, part) => sum + part.slantedCount, slantedCount),
  };
}

/** What can be handed over to another thread without copying it. */
export function buffersOf({ batch: { tiles, wires, boxes } }: LayerBatch): ArrayBuffer[] {
  const lists = [tiles, wires, boxes?.pieces, boxes?.keys];
  return lists.flatMap((list) => list?.buffer ?? []);
}

/** The extent of everything in a job, from the corner of the first site. Can be too large. */
export function extentOf({ drawings, origin }: LayerJob): Extent {
  const all = drawings.map((drawing) => {
    const inner = boundsOf(drawing);
    const places = drawing.places.map((chunk) => rangeOf(chunk, 2));
    return [
      ...[0, 1].map((i) => inner[i] + Math.min(...places.map((place) => place[i]))),
      ...[0, 1].map((i) => inner[i + 2] + Math.max(...places.map((place) => place[i + 2]))),
    ];
  });
  const [x0, y0] = [0, 1].map((i) => Math.min(...all.map((extent) => extent[i])));
  const [x1, y1] = [2, 3].map((i) => Math.max(...all.map((extent) => extent[i])));
  return [x0 - origin.x, y0 - origin.y, x1 - origin.x, y1 - origin.y];
}

/** Bins are as wide on all of a layer. This is their width as a power of two. */
export function binBitsOf({ library: { tech, nmPerUnit }, layer, drawings }: LayerJob): number {
  const tracks = tracksOf(tech, tech.layers[layer]);
  if (tracks) return binBitsFor(toUnits(tracks, nmPerUnit).width);
  const widths: number[] = [];
  for (const chunk of drawings.flatMap(({ rects }) => rects)) {
    for (let i = 0; i < chunk.length && widths.length < WIDTH_SAMPLE; i += 4) {
      widths.push(Math.min(chunk[i + 2] - chunk[i], chunk[i + 3] - chunk[i + 1]));
    }
  }
  return binBitsFor(widths.sort((a, b) => a - b)[widths.length >> 1] ?? 1);
}

/** The extent of what a cell draws, once it is turned. It is empty if there is nothing. */
function boundsOf({ rects, outlines, orientation }: Drawing): Box {
  const parts = rects.map((chunk) => rangeOf(chunk, 4));
  for (const chunk of outlines) {
    for (let i = 0; i < chunk.length; i += 1 + chunk[i]) {
      parts.push(rangeOf(chunk.subarray(i + 1, i + 1 + chunk[i]), 2));
    }
  }
  const [x0, y0] = [0, 1].map((i) => parts.reduce((low, part) => Math.min(low, part[i]), Infinity));
  const [x1, y1] = [2, 3].map((i) =>
    parts.reduce((high, part) => Math.max(high, part[i]), -Infinity),
  );
  return turnBox(orientation, [x0, y0, x1, y1], 0);
}

/**
 * The lowest and highest x and y in a list of records, which have 2 numbers for a point or 4 for
 * a box.
 */
function rangeOf(list: Int32Array, size: 2 | 4): Box {
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (let i = 0; i < list.length; i += size) {
    const [left, bottom] = [list[i], list[i + 1]];
    const [right, top] = [list[i + size - 2], list[i + size - 1]];
    if (left < x0) x0 = left;
    if (bottom < y0) y0 = bottom;
    if (right > x1) x1 = right;
    if (top > y1) y1 = top;
  }
  return [x0, y0, x1, y1];
}

/** The shapes of a layer. */
class LayerSource {
  readonly grid: LayerGrid;
  readonly slantedCount: number;
  /** In grid units. Null if the layer has none. */
  private readonly tracks: Tracks | null;
  /** Finds what standard cells hide. */
  private readonly cover: CellCover | null;
  private readonly isVia: boolean;
  /** With all outlines cut into rectangles. */
  readonly drawings: Drawing[];

  /**
   * Finds out how the tiles are arranged, unless that is known. It can skip the search for hidden
   * shapes, and then hands them out, too.
   */
  constructor(
    private readonly job: LayerJob,
    { grid, canSkipCover = false }: { grid?: LayerGrid; canSkipCover?: boolean } = {},
  ) {
    const { library, layer, cells, origin } = job;
    const { tech, nmPerUnit } = library;
    const { tracks } = tech.layers[layer];
    const inNm = tracksOf(tech, tech.layers[layer]);
    this.tracks = inNm && toUnits(inNm, nmPerUnit);
    this.isVia = tracks !== undefined && "of" in tracks;
    this.cover = cells && !canSkipCover ? new CellCover(library, cells, layer, origin) : null;
    let slantedCount = 0;
    this.drawings = job.drawings.map((drawing) => {
      const cut = new RecordList();
      slantedCount += addRects(drawing.outlines, cut) * copiesOf(drawing);
      return { ...drawing, rects: [...drawing.rects, ...cut.chunks()], outlines: [] };
    });
    this.slantedCount = slantedCount;
    this.grid = grid ?? {
      ...{ layer, binBits: binBitsOf(job) },
      tracks: this.tracks && tileTracks(this.tracks, origin, this.findRepeat(this.tracks)),
    };
  }

  /** How many shapes `visit` hands out at most, if rows of them count as one. */
  countRows(): number {
    let count = 0;
    for (const drawing of this.drawings) {
      let rows = 0;
      this.eachRow(drawing, () => rows++);
      count += rows * copiesOf(drawing);
    }
    return count;
  }

  /** Hands out all shapes. With a step, it only hands out about one in so many. */
  visit(sink: ShapeSink, step = 1): void {
    let skip = 0;
    // Copies of a block often follow each other in a regular order. Equal steps could miss some of
    // them all the time, so take random ones. They are the same every time.
    let random = 1;
    const nextStep = () => {
      random = (random * 48271) % 0x7fffffff;
      return 1 + (random % (2 * step - 1));
    };
    for (const drawing of this.drawings) {
      this.eachRow(drawing, (row) => {
        const center = this.tracks ? centerAcross(this.tracks, row.first) : NaN;
        for (const chunk of drawing.places) {
          let next = skip;
          for (; next * 2 < chunk.length; next += step === 1 ? 1 : nextStep()) {
            const [x, y] = [chunk[next * 2], chunk[next * 2 + 1]];
            if (row.count > 1) this.addRow(sink, row, center, x, y);
            else this.addBox(sink, row.first, center, drawing.isFill, x, y);
          }
          skip = next - chunk.length / 2;
        }
      });
    }
  }

  /** Visits the boxes that a cell draws, and joins those that follow each other on a track. */
  private eachRow({ rects, isFill, orientation }: Drawing, visit: (row: Row) => void): void {
    // Metal that standard cells have, too, stays apart, because they can hide some of it.
    const canJoin = this.tracks !== null && !isFill && (this.isVia || !this.job.cells);
    let row: Row | null = null;
    for (const chunk of rects) {
      for (let i = 0; i < chunk.length; i += 4) {
        const box = turnBox(orientation, chunk, i);
        if (row && canJoin && continueRow(row, box, this.tracks!)) continue;
        if (row) visit(row);
        row = { first: box, count: 1, step: 0 };
      }
    }
    if (row) visit(row);
  }

  private findRepeat(tracks: Tracks): Repeat | null {
    const finder = new RepeatFinder();
    const along = tracks.direction === "horizontal" ? 0 : 1;
    for (const drawing of this.drawings) {
      const copies = copiesOf(drawing);
      this.eachRow(drawing, ({ first, count, step }) => {
        const center = centerAcross(tracks, first);
        const length = first[along + 2] - first[along];
        if (count > 1) {
          if (trackAt(tracks, center + drawing.places[0][1 - along]) !== null) {
            finder.addRun(count * copies, { length, step: Math.abs(step) });
          }
          return;
        }
        if (Number.isNaN(center)) return;
        finder.countWires(copies);
        for (const chunk of drawing.places) {
          for (let i = 0; i < chunk.length && !finder.isFull; i += 2) {
            const [x, y] = [chunk[i], chunk[i + 1]];
            const track = trackAt(tracks, center + chunk[i + 1 - along]);
            if (track === null) continue;
            if (this.cover?.hides(first[0] + x, first[1] + y, first[2] + x, first[3] + y)) continue;
            const start = first[along] + chunk[i + along];
            finder.addWire(track, start, start + length);
          }
        }
      });
    }
    return finder.finish();
  }

  /**
   * Adds a row of boxes at a place. If it is off the tracks, it is taken apart again. `center` is
   * the center line of the boxes, or NaN if they aren't as wide as a wire.
   */
  private addRow(
    sink: ShapeSink,
    { first, count, step }: Row,
    center: number,
    placeX: number,
    placeY: number,
  ): void {
    const tracks = this.tracks!;
    const x = placeX - this.job.origin.x;
    const y = placeY - this.job.origin.y;
    const isHorizontal = tracks.direction === "horizontal";
    const along = isHorizontal ? 0 : 1;
    const track = trackAt(tracks, center + (isHorizontal ? placeY : placeX));
    if (track !== null) {
      const start = first[along] + Math.min(step * (count - 1), 0) + (isHorizontal ? x : y);
      const repeat = { length: first[along + 2] - first[along], step: Math.abs(step) };
      sink.addRun(track, start, count, repeat);
      return;
    }
    for (let i = 0; i < count; i++) {
      const [left, bottom] = isHorizontal ? [x + i * step, y] : [x, y + i * step];
      sink.addBox(first[0] + left, first[1] + bottom, first[2] + left, first[3] + bottom, false);
    }
  }

  /** Adds a box at a place, as a wire if it lies on a track, unless cells hide it there. */
  private addBox(
    sink: ShapeSink,
    box: Box,
    center: number,
    isFill: boolean,
    placeX: number,
    placeY: number,
  ): void {
    const { tracks, cover } = this;
    const x = placeX - this.job.origin.x;
    const y = placeY - this.job.origin.y;
    const [x0, y0, x1, y1] = box;
    if (cover?.hides(x0 + placeX, y0 + placeY, x1 + placeX, y1 + placeY)) {
      sink.addHidden(x0 + x, y0 + y);
      return;
    }
    const isHorizontal = tracks?.direction === "horizontal";
    const track = tracks && trackAt(tracks, center + (isHorizontal ? placeY : placeX));
    if (track === null) sink.addBox(x0 + x, y0 + y, x1 + x, y1 + y, isFill);
    else if (isHorizontal) sink.addWire(track, x0 + x, x1 + x, isFill);
    else sink.addWire(track, y0 + y, y1 + y, isFill);
  }
}

/** How many places a cell has. */
function copiesOf({ places }: Drawing): number {
  return places.reduce((sum, { length }) => sum + length / 2, 0);
}

/** Splits outlines into rectangles. Returns how many have slanted edges and are left out. */
function addRects(outlines: Int32Array[], boxes: RecordList): number {
  let skipped = 0;
  for (const chunk of outlines) {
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
export function turnBox(orientation: Orientation, boxes: ArrayLike<number>, at: number): Box {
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
