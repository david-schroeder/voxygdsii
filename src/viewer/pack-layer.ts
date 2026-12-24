import type { Orientation } from "@/gds/parse";
import { RecordList } from "@/gds/record-list";
import { isRectilinear, toRects } from "@/gds/rects";
import { turn } from "@/gds/walk";
import { tracksOf, type Tracks } from "@/pdk/tech";

import { CellCover } from "./cell-cover";
import type { CellLibrary } from "./cell-library";
import { LooseLayerBuilder, type LooseLayer } from "./loose-layers";

/** Everything that a design has on one layer outside the standard cells. */
export interface LayerJob {
  library: CellLibrary;
  /** Index into `Tech.layers`. */
  layer: number;
  /** The corner of the first site, from the design's origin. */
  origin: { x: number; y: number };
  /** All standard cells, as in `Layout.cells`. */
  cells: Int32Array;
  drawings: Drawing[];
}

/** What a cell draws on the layer, and all places where it has the same orientation. */
interface Drawing {
  /** x0, y0, x1, y1 of each rectangle. */
  rects: Int32Array[];
  /** All other shapes, as in `Shapes.outlines`. */
  outlines: Int32Array[];
  isFill: boolean;
  orientation: Orientation;
  /** x, y of each place. */
  places: Int32Array[];
}

export interface PackedLayer {
  /** Null if there is nothing to see. */
  packed: LooseLayer | null;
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

/** Turns shapes into wires where they lie on the tracks of the layer, and into boxes elsewhere. */
export function packLayer(job: LayerJob): PackedLayer {
  const packer = new LayerPacker(job);
  for (const drawing of job.drawings) packer.add(drawing);
  return packer.finish();
}

class LayerPacker {
  private readonly builder: LooseLayerBuilder;
  /** In grid units. Null if the layer has none. */
  private readonly tracks: Tracks | null;
  /** Finds what standard cells hide. Null if they have nothing on this layer. */
  private readonly cover: CellCover | null;
  private readonly isVia: boolean;
  private hiddenCount = 0;
  private slantedCount = 0;

  constructor(private readonly job: LayerJob) {
    const { library, layer, cells, origin } = job;
    const { tech, nmPerUnit } = library;
    const { tracks } = tech.layers[layer];
    const inNm = tracksOf(tech, tech.layers[layer]);
    this.tracks = inNm && toUnits(inNm, nmPerUnit);
    this.isVia = tracks !== undefined && "of" in tracks;
    const inCells = [...library.cells.values()].some(({ layers }) => layers.has(layer));
    this.cover = inCells ? new CellCover(library, cells, layer, origin) : null;
    this.builder = new LooseLayerBuilder(layer, this.tracks);
  }

  /** Adds the shapes of a cell at each of its places. */
  add({ rects, outlines, isFill, orientation, places }: Drawing): void {
    const cut = new RecordList();
    const copies = places.reduce((sum, { length }) => sum + length / 2, 0);
    this.slantedCount += addRects(outlines, cut) * copies;
    // Metal that standard cells have, too, stays apart, because they can hide some of it.
    const canJoin = this.tracks !== null && !isFill && (this.isVia || !this.cover);
    let row: Row | null = null;
    for (const chunk of [...rects, ...cut.chunks()]) {
      for (let i = 0; i < chunk.length; i += 4) {
        const box = turnBox(orientation, chunk, i);
        if (!canJoin) this.addBox(box, isFill, places);
        else if (!row || !continueRow(row, box, this.tracks!)) {
          if (row) this.addRow(row, places);
          row = { first: box, count: 1, step: 0 };
        }
      }
    }
    if (row) this.addRow(row, places);
  }

  finish(): PackedLayer {
    const { builder, job, hiddenCount, slantedCount } = this;
    const packed = builder.count > 0 ? builder.finish(job.origin) : null;
    return { packed, hiddenCount, slantedCount };
  }

  /** Adds a row of boxes at each place. Where it is off the tracks, it is taken apart again. */
  private addRow({ first, count, step }: Row, places: Int32Array[]): void {
    if (count === 1) return this.addBox(first, false, places);
    const { builder } = this;
    const tracks = this.tracks!;
    const along = tracks.direction === "horizontal" ? 0 : 1;
    const length = first[along + 2] - first[along];
    const repeat = { length, step: Math.abs(step) };
    const start = first[along] + Math.min(step * (count - 1), 0);
    const center = centerAcross(tracks, first);
    for (const chunk of places) {
      for (let i = 0; i < chunk.length; i += 2) {
        const track = trackAt(tracks, center + chunk[i + 1 - along]);
        if (track !== null) {
          builder.addRun(track, start + chunk[i + along], count, repeat);
          continue;
        }
        for (let j = 0; j < count; j++) {
          const [dx, dy] = along === 0 ? [j * step, 0] : [0, j * step];
          const [x, y] = [chunk[i] + dx, chunk[i + 1] + dy];
          builder.addBox(first[0] + x, first[1] + y, first[2] + x, first[3] + y, false);
        }
      }
    }
  }

  /** Adds a box at each place, as a wire if it lies on a track, unless cells hide it there. */
  private addBox(box: Box, isFill: boolean, places: Int32Array[]): void {
    const { builder, tracks, cover } = this;
    const [x0, y0, x1, y1] = box;
    const isHorizontal = tracks?.direction === "horizontal";
    const center = tracks ? centerAcross(tracks, box) : NaN;
    for (const chunk of places) {
      for (let i = 0; i < chunk.length; i += 2) {
        const x = chunk[i];
        const y = chunk[i + 1];
        if (cover?.hides(x0 + x, y0 + y, x1 + x, y1 + y)) {
          this.hiddenCount++;
          continue;
        }
        const track = tracks && trackAt(tracks, center + (isHorizontal ? y : x));
        if (track === null) builder.addBox(x0 + x, y0 + y, x1 + x, y1 + y, isFill);
        else if (isHorizontal) builder.addWire(track, x0 + x, x1 + x, isFill);
        else builder.addWire(track, y0 + y, y1 + y, isFill);
      }
    }
  }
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
