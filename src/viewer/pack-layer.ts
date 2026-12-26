import { tracksOf, type Tracks } from "@/pdk/tech";

import { CellCover, type CoveringRows } from "./cell-cover";
import type { CellLibrary } from "./cell-library";
import { clipJob, type Mask } from "./clip-layer";
import {
  copiesOf,
  countRects,
  drawingsIn,
  extentOfAll,
  pairsIn,
  turnBox,
  withoutOutlines,
  type Box,
  type Drawing,
} from "./drawings";
import type { OnShare } from "./load-progress";
import {
  binBitsFor,
  extentOfTiles,
  HELD_SHAPES,
  joinStats,
  LayerPacker,
  RepeatFinder,
  TileEstimate,
  tilesIn,
  tileTracks,
  type Extent,
  type LayerGrid,
  type PackedBatch,
  type Repeat,
  type ShapeSink,
  type ShapeStats,
  type TileArea,
  type TrackOrigins,
} from "./loose-layers";
import { findOrigins } from "./track-origins";

/** Everything that a design has on one layer outside the standard cells. */
export interface LayerJob {
  library: CellLibrary;
  /** Index into `Tech.layers`. */
  layer: number;
  /** The corner that everything counts from in the end, from the design's origin. */
  origin: { x: number; y: number };
  /** The standard cells in rows. Null if they have nothing on this layer. */
  cells: CoveringRows[] | null;
  /** Bins are 2 ** binBits units wide on all of a layer. */
  binBits: number;
  drawings: Drawing[];
  /** If given, only the parts inside of this exist. As in `TechLayer`. */
  keepInside?: Mask;
  /** If given, the parts inside of this are removed. */
  cutBy?: Mask;
}

export type LayerBatch = PackedBatch;

/** Some tiles of a layer that has too many shapes to pack all of it at once. */
export interface LayerPart {
  grid: LayerGrid;
  origins: TrackOrigins | null;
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
  /** Number of shapes that can't be drawn, because they have slanted edges. */
  slantedCount: number;
}

/** The same as for a part, for all of a layer. */
export type PackedLayer = PackedPart;

/** Boxes of the same size, one step apart along the tracks. The step can be negative. */
interface Row {
  first: Box;
  count: number;
  step: number;
}

/** How many boxes to look at for the width of common wires. */
const WIDTH_SAMPLE = 10_000;
/** How many shapes to look at to find out where they are. */
const SAMPLED_SHAPES = 3e5;

/**
 * About how much of the time has passed after cutting a layer with others, after going through its
 * shapes, and after merging boxes. The rest is for the batches.
 */
const PACK_ENDS = { cut: [0.9, 0.95, 0.98], whole: [0, 0.3, 0.95] };

/**
 * Turns shapes into wires where they lie on the tracks of the layer, and into boxes elsewhere. This
 * holds all of them at once. For large layers, use `splitLayer` and `cutJob` first.
 */
export function* packLayer(
  job: LayerJob,
  part?: LayerPart,
  onShare: OnShare = () => {},
): Generator<LayerBatch, PackedPart> {
  const area = part?.area ?? tilesIn(extentOf(job));
  const isCut = job.keepInside !== undefined || job.cutBy !== undefined;
  const [cut, visit, boxes] = PACK_ENDS[isCut ? "cut" : "whole"];
  const { job: clipped, slantedCount: slantedBefore } = clipJob(job, (share) =>
    onShare(cut * share),
  );
  const source = new LayerSource(clipped, { area, ...part });
  const { grid, origins } = source;
  const slantedCount = source.slantedCount + slantedBefore;
  const packer = new LayerPacker(grid, area, part?.tiles, origins);
  source.visit(packer, 1, (share) => onShare(cut + (visit - cut) * share));
  yield* packer.batches(undefined, (share) => onShare(visit + (boxes - visit) * share));
  return { grid, stats: packer.stats, slantedCount };
}

/** Splits the tiles of a layer if it has too many shapes to hold at once. Null if it hasn't. */
export function splitLayer(job: LayerJob, mostHeld = HELD_SHAPES): SplitLayer | null {
  if (countShapes(job) <= mostHeld) return null;
  // To know roughly how many shapes there are, it doesn't matter which of them are hidden.
  const area = tilesIn(extentOf(job));
  const source = new LayerSource(job, { area, canSkipCover: true });
  const count = source.countRows();
  const [keepInside, cutBy] = [job.keepInside, job.cutBy].map(
    (mask) => mask && { ...mask, ...withoutOutlines(mask.drawings) },
  );
  const masks = [keepInside, cutBy].flatMap((mask) => mask ?? []);
  const total = masks.reduce((sum, { drawings }) => sum + countRects(drawings), count);
  if (total <= mostHeld) return null;
  const { grid, origins, drawings } = source;
  const slantedCount = masks.reduce((sum, mask) => sum + mask.slantedCount, source.slantedCount);
  const step = Math.ceil(count / SAMPLED_SHAPES);
  const estimate = new TileEstimate(grid, area, origins);
  source.visit(estimate, step);
  // Masks are about where the shapes are, so every part has its share of them.
  const mostShapes = mostHeld * (count / total);
  const parts = estimate.planParts(mostShapes / step).map((tiles) => ({
    ...{ grid, origins, area, tiles },
  }));
  return { job: { ...job, drawings, keepInside, cutBy }, parts, slantedCount };
}

/** Copies what a part of a layer needs, and leaves out most of the rest. */
export function cutJob({ job }: SplitLayer, { area, tiles }: LayerPart): LayerJob {
  const { library, origin, cells, keepInside, cutBy } = job;
  const [left, bottom, right, top] = extentOfTiles(area, tiles);
  const window: Box = [left + origin.x, bottom + origin.y, right + origin.x, top + origin.y];
  const maskIn = (mask: Mask | undefined): Mask | undefined => {
    if (!mask) return undefined;
    const [x0, y0, x1, y1] = window;
    const wider: Box = [x0 - mask.growX, y0, x1 + mask.growX, y1];
    return { ...mask, drawings: drawingsIn(mask.drawings, wider) };
  };
  const part: LayerJob = {
    ...{ ...job, keepInside: maskIn(keepInside), cutBy: maskIn(cutBy) },
    drawings: drawingsIn(job.drawings, window),
  };
  if (!cells) return part;
  // Cells can only hide what lies within one row, but the row can reach far out of the window.
  const height = library.tech.site.height / library.nmPerUnit;
  const near = cells.map(({ origin, cells }): CoveringRows => {
    const [low, high] = [window[1], window[3]].map((y) => (y - origin.y) / height);
    return { origin, cells: pairsIn([cells], [-Infinity, low - 2, Infinity, high + 1]) };
  });
  return { ...part, cells: near.filter(({ cells }) => cells.length > 0) };
}

/** How many shapes a job has, with those of its masks. */
export function countShapes({ drawings, keepInside, cutBy }: LayerJob): number {
  return [drawings, keepInside?.drawings, cutBy?.drawings].reduce(
    (sum, list) => sum + countRects(list ?? []),
    0,
  );
}

/** Puts together what is known about all parts of a layer. */
export function joinParts(parts: PackedPart[], slantedCount = 0): PackedLayer {
  return {
    grid: parts[0].grid,
    stats: joinStats(parts.map(({ stats }) => stats)),
    slantedCount: parts.reduce((sum, part) => sum + part.slantedCount, slantedCount),
  };
}

/** How the tiles of a layer without any shapes would be arranged. */
export function gridOf(job: Omit<LayerJob, "drawings">): LayerGrid {
  const area = { x: 0, y: 0, columns: 1, rows: 1 };
  return new LayerSource({ ...job, drawings: [] }, { area, canSkipCover: true }).grid;
}

/** What can be handed over to another thread without copying it. */
export function buffersOf({ batch: { tiles, wires, boxes } }: LayerBatch): ArrayBuffer[] {
  const lists = [tiles, wires, boxes?.pieces, boxes?.keys];
  return lists.flatMap((list) => list?.buffer ?? []);
}

/** The extent of everything in a job, from the corner of the first site. Can be too large. */
export function extentOf({ drawings, origin }: LayerJob): Extent {
  const [x0, y0, x1, y1] = extentOfAll(drawings);
  return [x0 - origin.x, y0 - origin.y, x1 - origin.x, y1 - origin.y];
}

/**
 * Chooses how wide the bins of a layer are, as a power of two: by the width of its wires, or else
 * of a sample of its shapes. What cuts a layer leaves shapes that are about as narrow, so look at
 * that, too.
 */
export function chooseBinBits(
  { tech, nmPerUnit }: CellLibrary,
  layer: number,
  lists: Drawing[][],
): number {
  const tracks = tracksOf(tech, tech.layers[layer]);
  if (tracks) return binBitsFor(toUnits(tracks, nmPerUnit).width);
  const typical = lists.flatMap((drawings) => {
    const widths: number[] = [];
    for (const chunk of drawings.flatMap(({ rects }) => rects)) {
      for (let i = 0; i < chunk.length && widths.length < WIDTH_SAMPLE; i += 4) {
        widths.push(Math.min(chunk[i + 2] - chunk[i], chunk[i + 3] - chunk[i + 1]));
      }
    }
    return widths.sort((a, b) => a - b)[widths.length >> 1] ?? [];
  });
  return binBitsFor(typical.length > 0 ? Math.min(...typical) : 1);
}

interface SourceOptions {
  area: TileArea;
  /** How the tiles are arranged, if that is known already. */
  grid?: LayerGrid;
  origins?: TrackOrigins | null;
  /** Whether to skip the search for hidden shapes, and to hand them out, too. */
  canSkipCover?: boolean;
}

/** The shapes of a layer. */
class LayerSource {
  readonly grid: LayerGrid;
  /** Where the tracks begin in each tile. Null if the layer has none. */
  readonly origins: TrackOrigins | null;
  readonly slantedCount: number;
  /** In grid units. Null if the layer has none. */
  private readonly tracks: Tracks | null;
  /** Finds what standard cells hide. */
  private readonly covers: CellCover[];
  private readonly isVia: boolean;
  /** With all outlines cut into rectangles. */
  readonly drawings: Drawing[];

  constructor(
    private readonly job: LayerJob,
    { area, grid, origins, canSkipCover = false }: SourceOptions,
  ) {
    const { library, layer, cells, origin } = job;
    const { tech, nmPerUnit } = library;
    const { tracks } = tech.layers[layer];
    const inNm = tracksOf(tech, tech.layers[layer]);
    this.tracks = inNm && toUnits(inNm, nmPerUnit);
    this.isVia = tracks !== undefined && "of" in tracks;
    this.covers = canSkipCover
      ? []
      : (cells ?? []).map((rows) => new CellCover(library, rows, layer));
    ({ drawings: this.drawings, slantedCount: this.slantedCount } = withoutOutlines(job.drawings));
    if (grid) {
      [this.grid, this.origins] = [grid, origins ?? null];
      return;
    }
    const inTiles = this.tracks && tileTracks(this.tracks, origin, null);
    this.origins = inTiles && findOrigins(inTiles, this.drawings, origin, area);
    const repeat = this.tracks && this.findRepeat(this.tracks);
    this.grid = { layer, binBits: job.binBits, tracks: inTiles && { ...inTiles, repeat } };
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
  visit(sink: ShapeSink, step = 1, onShare: OnShare = () => {}): void {
    const total = countRects(this.drawings);
    let done = 0;
    let nextReport = 0;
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
        const edge = this.tracks && edgeAcross(this.tracks, row.first);
        for (const chunk of drawing.places) {
          let next = skip;
          for (; next * 2 < chunk.length; next += step === 1 ? 1 : nextStep()) {
            const [x, y] = [chunk[next * 2], chunk[next * 2 + 1]];
            if (row.count > 1) this.addRow(sink, row, edge, x, y);
            else this.addBox(sink, row.first, edge, drawing.isFill, x, y);
          }
          skip = next - chunk.length / 2;
          done += (row.count * chunk.length) / 2;
        }
        // There can be many millions of rows, and most of them have few shapes.
        if (done < nextReport) return;
        onShare(done / total);
        nextReport = done + total / 100;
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
        const edge = edgeAcross(tracks, first);
        if (edge === null) return;
        const length = first[along + 2] - first[along];
        if (count > 1) {
          finder.addRun(count * copies, { length, step: Math.abs(step) });
          return;
        }
        finder.countWires(copies);
        for (const chunk of drawing.places) {
          for (let i = 0; i < chunk.length && !finder.isFull; i += 2) {
            const [x, y] = [chunk[i], chunk[i + 1]];
            if (this.isHidden(first[0] + x, first[1] + y, first[2] + x, first[3] + y)) continue;
            const start = first[along] + chunk[i + along];
            finder.addWire(edge + chunk[i + 1 - along], start, start + length);
          }
        }
      });
    }
    return finder.finish();
  }

  private isHidden(x0: number, y0: number, x1: number, y1: number): boolean {
    for (const cover of this.covers) if (cover.hides(x0, y0, x1, y1)) return true;
    return false;
  }

  /**
   * Adds a row of boxes at a place. `edge` is their lower edge across the tracks, or null if they aren't as
   * wide as a wire. Then they are taken apart again.
   */
  private addRow(
    sink: ShapeSink,
    { first, count, step }: Row,
    edge: number | null,
    placeX: number,
    placeY: number,
  ): void {
    const tracks = this.tracks!;
    const x = placeX - this.job.origin.x;
    const y = placeY - this.job.origin.y;
    const isHorizontal = tracks.direction === "horizontal";
    const along = isHorizontal ? 0 : 1;
    if (edge !== null) {
      const start = first[along] + Math.min(step * (count - 1), 0) + (isHorizontal ? x : y);
      const repeat = { length: first[along + 2] - first[along], step: Math.abs(step) };
      sink.addRun(edge + (isHorizontal ? y : x), start, count, repeat);
      return;
    }
    for (let i = 0; i < count; i++) {
      const [left, bottom] = isHorizontal ? [x + i * step, y] : [x, y + i * step];
      sink.addBox(first[0] + left, first[1] + bottom, first[2] + left, first[3] + bottom, false);
    }
  }

  /** Adds a box at a place, as a wire if it is as wide as one, unless cells hide it there. */
  private addBox(
    sink: ShapeSink,
    box: Box,
    edge: number | null,
    isFill: boolean,
    placeX: number,
    placeY: number,
  ): void {
    const { tracks } = this;
    const x = placeX - this.job.origin.x;
    const y = placeY - this.job.origin.y;
    const [x0, y0, x1, y1] = box;
    if (this.isHidden(x0 + placeX, y0 + placeY, x1 + placeX, y1 + placeY)) {
      sink.addHidden(x0 + x, y0 + y);
      return;
    }
    const isHorizontal = tracks?.direction === "horizontal";
    if (edge === null) this.addWithoutHidden(sink, box, isFill, placeX, placeY);
    else if (isHorizontal) sink.addWire(edge + y, x0 + x, x1 + x, isFill);
    else sink.addWire(edge + x, y0 + y, y1 + y, isFill);
  }

  /** Adds a box, without what cells hide of it. Long rails are often only visible in gaps between cells. */
  private addWithoutHidden(
    sink: ShapeSink,
    [x0, y0, x1, y1]: Box,
    isFill: boolean,
    placeX: number,
    placeY: number,
  ): void {
    const x = placeX - this.job.origin.x;
    const y = placeY - this.job.origin.y;
    const least = 2 ** this.grid.binBits;
    // Shorter ones don't get any smaller by that.
    if (this.covers.length === 0 || x1 - x0 <= least) {
      sink.addBox(x0 + x, y0 + y, x1 + x, y1 + y, isFill);
      return;
    }
    let visible: [start: number, end: number][] = [[x0 + placeX, x1 + placeX]];
    for (const cover of this.covers) {
      visible = visible.flatMap(([start, end]) =>
        cover.visibleIn([start, y0 + placeY, end, y1 + placeY], least),
      );
    }
    if (visible.length === 0) {
      sink.addHidden(x0 + x, y0 + y);
      return;
    }
    const { origin } = this.job;
    const parts = visible.map(([start, end]): [number, number] => [
      start - origin.x,
      end - origin.x,
    ]);
    sink.addVisible([x0 + x, y0 + y, x1 + x, y1 + y], parts, isFill);
  }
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

/**
 * The lower edge of a box, across the tracks. Null if it isn't as wide as a wire. The center would be
 * a fraction, and passing those around takes much longer than whole numbers.
 */
function edgeAcross({ direction, width }: Tracks, box: Box): number | null {
  const axis = direction === "horizontal" ? 1 : 0;
  return box[axis + 2] - box[axis] === width ? box[axis] : null;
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
