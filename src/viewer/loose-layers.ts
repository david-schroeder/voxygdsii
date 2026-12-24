import type { Tracks } from "@/pdk/tech";

/**
 * Everything a layer has outside the cells. Shapes on the layer's tracks are stored as wires,
 * and all others as boxes. Lengths are whole grid units, and positions count from the corner of
 * the first site. The raytracer sorts both on the GPU, so they can have any order.
 *
 * A grid of square bins covers the layer. Boxes are cut along it, and a map with one bit per bin
 * tells rays where there is nothing at all.
 */
export interface LooseLayer {
  /** Index into `Tech.layers`. */
  layer: number;
  bins: Bins;
  wires: PackedWires | null;
  boxes: PackedBoxes | null;
  /**
   * Length of the walls that face along x and along y, compared to the area seen from above, in
   * 1 / grid units. It counts one of the two opposite walls, as rays only see one.
   */
  walls: [x: number, y: number];
}

export interface Bins {
  /** Bins are 2 ** bits units wide. */
  bits: number;
  /** Lower left corner of the first bin. */
  x: number;
  y: number;
  /** Extent of the shapes. The last bins can reach beyond it. */
  width: number;
  height: number;
  columns: number;
  rows: number;
}

/**
 * Shapes on tracks, as two numbers each, which make up 64 bits. From the lowest: whether it is
 * fill, whether it is a run, its length, its start along the track, and the track. Sorting them
 * sorts the shapes by track and start. Shapes may touch or overlap.
 */
export interface PackedWires {
  /** In grid units, unlike in tech files. */
  tracks: Tracks;
  trackCount: number;
  /** Extent along the tracks. */
  length: number;
  /** Where the first track's period begins, and the point that starts count from. */
  origin: { across: number; along: number };
  /** What runs repeat, if there are any. */
  repeat: Repeat | null;
  lengthBits: number;
  startBits: number;
  shapes: Uint32Array<ArrayBuffer>;
}

/**
 * Many shapes repeat along a track, like the vias of power rails. They are stored as a run: one
 * shape that reaches from the start of the first to the end of the last. All of them are equally
 * long and one step apart. Each layer has room for one such pattern, the most common one.
 */
export interface Repeat {
  length: number;
  step: number;
}

/** Boxes, cut along the bins. */
export interface PackedBoxes {
  /**
   * Two numbers per piece, which make up 64 bits. From the lowest: x0, y0, x1 - 1 and y1 - 1
   * within the bin, whether it is fill, and the column of the bin.
   */
  pieces: Uint32Array<ArrayBuffer>;
  /** Two numbers per piece to sort by. From the lowest: index of the piece, column, row. */
  keys: Uint32Array<ArrayBuffer>;
  indexBits: number;
  columnBits: number;
}

/** Shapes per bin follow from how wide bins are, compared to the narrowest wires. */
const WIRES_PER_BIN = 16;
// The upper limit leaves enough of the 64 bits per piece for the column.
const MIN_BIN_BITS = 9;
const MAX_BIN_BITS = 12;
/** The least number of bits for lengths. Longer shapes are split. */
const MIN_LENGTH_BITS = 10;
/** How many shapes to look at to find out which pattern is the most common. */
const REPEAT_SAMPLE = 0x10000;
/** How many shapes of each kind to look at to find out how much wall there is. */
const WALL_SAMPLE = 0x10000;

/** A list of whole numbers that grows. */
export class NumberList {
  private data = new Int32Array(1024);
  length = 0;

  push(value: number): void {
    if (this.length === this.data.length) {
      const larger = new Int32Array(this.length * 2);
      larger.set(this.data);
      this.data = larger;
    }
    this.data[this.length++] = value;
  }

  get values(): Int32Array {
    return this.data.subarray(0, this.length);
  }
}

/** Collects what a layer has outside the cells. Positions count from the design's origin. */
export class LooseLayerBuilder {
  /** Number of shapes, with every one of a run. */
  count = 0;
  /** Track, start, end * 2 + fill. */
  private readonly wires = new NumberList();
  /** Track, start, number of shapes, length, step. */
  private readonly runs = new NumberList();
  /** x0, y0, x1 * 2 + fill, y1. */
  private readonly boxes = new NumberList();

  constructor(
    private readonly layer: number,
    /** In grid units. Null if the layer has no tracks. */
    private readonly tracks: Tracks | null,
  ) {}

  addWire(track: number, start: number, end: number, isFill: boolean): void {
    this.count++;
    this.wires.push(track);
    this.wires.push(start);
    this.wires.push(end * 2 + (isFill ? 1 : 0));
  }

  /** Adds a number of equal shapes that are one step apart. */
  addRun(track: number, start: number, shapes: number, { length, step }: Repeat): void {
    this.count += shapes;
    for (const value of [track, start, shapes, length, step]) this.runs.push(value);
  }

  addBox(x0: number, y0: number, x1: number, y1: number, isFill: boolean): void {
    this.count++;
    this.boxes.push(x0);
    this.boxes.push(y0);
    this.boxes.push(x1 * 2 + (isFill ? 1 : 0));
    this.boxes.push(y1);
  }

  /** `origin` is the corner of the first site, from the design's origin. */
  finish(origin: { x: number; y: number }): LooseLayer {
    const { layer, tracks } = this;
    const repeat = commonRepeat(this.wires.values, this.runs.values);
    this.splitOtherRuns(repeat);
    const wires = tracks && packWires(tracks, repeat, this.wires.values, this.runs.values, origin);
    const bins = this.chooseBins(wires, origin);
    const boxes = packBoxes(this.boxes.values, bins, origin);
    return { layer, bins, wires, boxes, walls: this.measureWalls() };
  }

  private measureWalls(): [x: number, y: number] {
    let [area, sumX, sumY] = [0, 0, 0];
    const addBox = (sizeX: number, sizeY: number, shapes: number) => {
      area += sizeX * sizeY * shapes;
      sumX += sizeX * shapes;
      sumY += sizeY * shapes;
    };
    const addWire = (length: number, shapes: number) => {
      const { direction, width } = this.tracks!;
      if (direction === "horizontal") addBox(length, width, shapes);
      else addBox(width, length, shapes);
    };
    const visit = (list: Int32Array, size: number, add: (at: number, weight: number) => void) => {
      const step = Math.ceil(list.length / size / WALL_SAMPLE);
      for (let at = 0; at < list.length; at += size * step) add(at, step);
    };
    const [wires, runs, boxes] = [this.wires.values, this.runs.values, this.boxes.values];
    visit(wires, 3, (at, weight) => addWire((wires[at + 2] >> 1) - wires[at + 1], weight));
    visit(runs, 5, (at, weight) => addWire(runs[at + 3], runs[at + 2] * weight));
    visit(boxes, 4, (at, weight) =>
      addBox((boxes[at + 2] >> 1) - boxes[at], boxes[at + 3] - boxes[at + 1], weight),
    );
    return [sumY / area, sumX / area];
  }

  /** Turns runs into single wires if they don't repeat in the most common way. */
  private splitOtherRuns(repeat: Repeat | null): void {
    const runs = this.runs.values.slice();
    this.runs.length = 0;
    const { count } = this;
    for (let i = 0; i < runs.length; i += 5) {
      const [track, start, shapes, length, step] = runs.subarray(i, i + 5);
      if (length === repeat?.length && step === repeat.step) {
        this.addRun(track, start, shapes, repeat);
        continue;
      }
      for (let j = 0; j < shapes; j++) {
        this.addWire(track, start + j * step, start + j * step + length, false);
      }
    }
    this.count = count;
  }

  private chooseBins(wires: PackedWires | null, origin: { x: number; y: number }): Bins {
    const boxes = this.boxes.values;
    let [x0, y0, x1, y1] = wires ? extentOf(wires) : [Infinity, Infinity, -Infinity, -Infinity];
    const widths: number[] = [];
    for (let i = 0; i < boxes.length; i += 4) {
      const right = boxes[i + 2] >> 1;
      x0 = Math.min(x0, boxes[i] - origin.x);
      y0 = Math.min(y0, boxes[i + 1] - origin.y);
      x1 = Math.max(x1, right - origin.x);
      y1 = Math.max(y1, boxes[i + 3] - origin.y);
      if (!this.tracks && widths.length < 10_000) {
        widths.push(Math.min(right - boxes[i], boxes[i + 3] - boxes[i + 1]));
      }
    }
    const wireWidth = this.tracks?.width ?? widths.sort((a, b) => a - b)[widths.length >> 1];
    const ideal = Math.round(Math.log2(wireWidth * WIRES_PER_BIN));
    const bits = Math.min(Math.max(ideal, MIN_BIN_BITS), MAX_BIN_BITS);
    [x0, y0] = [Math.floor(x0), Math.floor(y0)];
    const [width, height] = [x1 - x0, y1 - y0];
    const [columns, rows] = [width, height].map((v) => Math.max(1, Math.ceil(v / 2 ** bits)));
    return { bits, x: x0, y: y0, width, height, columns, rows };
  }
}

/** Where the center line of a track is, from where the tracks start. */
export function centerOf({ offsets, period }: Tracks, track: number): number {
  const repeat = Math.floor(track / offsets.length);
  return repeat * period + offsets[track - repeat * offsets.length];
}

/** Extent of the wires, as x0, y0, x1, y1. It can be a little too large. */
export function extentOf({ tracks, trackCount, origin, length }: PackedWires): number[] {
  const { direction, offsets, width } = tracks;
  const low = origin.across + offsets[0] - width / 2;
  const high = origin.across + centerOf(tracks, trackCount - 1) + width / 2;
  const [start, end] = [origin.along, origin.along + length];
  return direction === "horizontal" ? [start, low, end, high] : [low, start, high, end];
}

/**
 * Finds the most common length and distance of shapes that follow each other on a track. Only
 * returns it if a quarter of all shapes are like that.
 */
function commonRepeat(wires: Int32Array, runs: Int32Array): Repeat | null {
  const counts = new Map<string, { repeat: Repeat; count: number }>();
  const add = (length: number, step: number, count: number) => {
    const key = `${length}/${step}`;
    const entry = counts.get(key);
    if (entry) entry.count += count;
    else counts.set(key, { repeat: { length, step }, count });
  };
  let total = wires.length / 3;
  for (let i = 0; i < runs.length; i += 5) {
    const [, , shapes, length, step] = runs.subarray(i, i + 5);
    total += shapes;
    add(length, step, shapes);
  }

  const sampled = Math.min(wires.length / 3, REPEAT_SAMPLE);
  const order = Array.from({ length: sampled }, (_, i) => i * 3).sort(
    (a, b) => wires[a] - wires[b] || wires[a + 1] - wires[b + 1],
  );
  const lengthOf = (at: number) => (wires[at + 2] >> 1) - wires[at + 1];
  for (let i = 1; i < order.length; i++) {
    const [last, next] = [order[i - 1], order[i]];
    const step = wires[next + 1] - wires[last + 1];
    if (wires[last] !== wires[next] || lengthOf(last) !== lengthOf(next)) continue;
    if (step > lengthOf(last)) add(lengthOf(last), step, wires.length / 3 / sampled);
  }
  const [best] = [...counts.values()].sort((a, b) => b.count - a.count);
  return best && best.count >= total / 4 ? best.repeat : null;
}

/** Packs shapes given as track, start, end * 2 + fill, and runs. */
function packWires(
  tracks: Tracks,
  repeat: Repeat | null,
  wires: Int32Array,
  runs: Int32Array,
  corner: { x: number; y: number },
): PackedWires | null {
  if (wires.length + runs.length === 0) return null;
  const visit = (
    add: (track: number, start: number, end: number, isFill: boolean, isRun: boolean) => void,
  ) => {
    for (let i = 0; i < wires.length; i += 3) {
      const [track, start, end] = [wires[i], wires[i + 1], wires[i + 2] >> 1];
      const isFill = (wires[i + 2] & 1) === 1;
      // These can become part of a run. Fill can't, to keep it apart from the rest.
      add(track, start, end, isFill, !isFill && end - start === repeat?.length);
    }
    for (let i = 0; i < runs.length; i += 5) {
      const last = runs[i + 1] + (runs[i + 2] - 1) * runs[i + 4];
      add(runs[i], runs[i + 1], last + runs[i + 3], false, true);
    }
  };

  let [firstTrack, lastTrack] = [Infinity, -Infinity];
  let [low, high, longest] = [Infinity, -Infinity, 1];
  visit((track, start, end) => {
    firstTrack = Math.min(firstTrack, track);
    lastTrack = Math.max(lastTrack, track);
    low = Math.min(low, start);
    high = Math.max(high, end);
    longest = Math.max(longest, end - start);
  });
  // Start with a whole period, so that the shader can divide.
  const firstPeriod = Math.floor(firstTrack / tracks.offsets.length);
  firstTrack = firstPeriod * tracks.offsets.length;
  const trackCount = lastTrack - firstTrack + 1;

  const startBits = bitsFor(high - low);
  const spare = 62 - startBits - bitsFor(trackCount - 1);
  const lengthBits = Math.min(bitsFor(longest), spare, 30);
  if (spare < MIN_LENGTH_BITS || startBits > 31) throw new Error("The layout is too large");
  // Shapes that are too long for their bits are split, and runs between two of their shapes.
  // They get merged again when sorted.
  const longestWire = 2 ** lengthBits - 1;
  let [longestRun, runStep] = [longestWire, longestWire];
  if (repeat && repeat.length <= longestWire) {
    const steps = Math.floor((longestWire - repeat.length) / repeat.step);
    [longestRun, runStep] = [steps * repeat.step + repeat.length, (steps + 1) * repeat.step];
  }
  const split = (length: number, isRun: boolean) => {
    const [longestPiece, step] = isRun ? [longestRun, runStep] : [longestWire, longestWire];
    const pieces = length <= longestPiece ? 1 : 1 + Math.ceil((length - longestPiece) / step);
    return { pieces, longestPiece, step };
  };
  let count = 0;
  visit((_, start, end, isFill, isRun) => (count += split(end - start, isRun).pieces));

  const shapes = new Uint32Array(count * 2);
  let next = 0;
  visit((track, start, end, isFill, isRun) => {
    const { pieces, longestPiece, step } = split(end - start, isRun);
    for (let i = 0; i < pieces; i++) {
      const from = start + i * step;
      const wire = { track: track - firstTrack, start: from - low, isFill, isRun };
      const length = Math.min(longestPiece, end - from);
      packWire(shapes, next++, { ...wire, length }, lengthBits, startBits);
    }
  });
  const { x, y } = corner;
  const [along, across] = tracks.direction === "horizontal" ? [x, y] : [y, x];
  const origin = { across: firstPeriod * tracks.period - across, along: low - along };
  return {
    ...{ tracks, trackCount, length: high - low, origin, repeat },
    ...{ lengthBits, startBits, shapes },
  };
}

/**
 * Turns runs into single wires on some tracks, given as one bit per track. This is needed where
 * a run overlaps something that isn't part of it, because wires on a track must not overlap.
 */
export function splitRuns(packed: PackedWires, tracks: Uint32Array): PackedWires {
  const { repeat, shapes, lengthBits, startBits } = packed;
  if (!repeat) return packed;
  const visit = (add: (wire: Wire) => void) => {
    for (let i = 0; i < shapes.length; i += 2) {
      const wire = unpackWire(shapes[i], shapes[i + 1], lengthBits, startBits);
      const isAffected = ((tracks[wire.track >>> 5] >>> (wire.track & 31)) & 1) === 1;
      if (!wire.isRun || !isAffected) {
        add(wire);
        continue;
      }
      for (let start = 0; start < wire.length; start += repeat.step) {
        add({ ...wire, start: wire.start + start, length: repeat.length, isRun: false });
      }
    }
  };
  let count = 0;
  visit(() => count++);
  const split = new Uint32Array(count * 2);
  let next = 0;
  visit((wire) => packWire(split, next++, wire, lengthBits, startBits));
  return { ...packed, shapes: split };
}

function packBoxes(
  boxes: Int32Array,
  bins: Bins,
  origin: { x: number; y: number },
): PackedBoxes | null {
  if (boxes.length === 0) return null;
  const size = 2 ** bins.bits;
  const visit = (add: (box: number[], fill: number, column: number, row: number) => void) => {
    for (let i = 0; i < boxes.length; i += 4) {
      const x0 = boxes[i] - origin.x - bins.x;
      const y0 = boxes[i + 1] - origin.y - bins.y;
      const x1 = (boxes[i + 2] >> 1) - origin.x - bins.x;
      const y1 = boxes[i + 3] - origin.y - bins.y;
      for (let row = Math.floor(y0 / size); row * size < y1; row++) {
        for (let column = Math.floor(x0 / size); column * size < x1; column++) {
          const [left, low] = [column * size, row * size];
          add(
            [
              ...[Math.max(x0 - left, 0), Math.max(y0 - low, 0)],
              ...[Math.min(x1 - left, size), Math.min(y1 - low, size)],
            ],
            boxes[i + 2] & 1,
            column,
            row,
          );
        }
      }
    }
  };
  let count = 0;
  visit(() => count++);

  const indexBits = bitsFor(count - 1);
  const columnBits = bitsFor(bins.columns - 1);
  const { bits } = bins;
  if (columnBits > 63 - 4 * bits || indexBits + columnBits + bitsFor(bins.rows - 1) > 64) {
    throw new Error("The layout is too large");
  }
  const pieces = new Uint32Array(count * 2);
  const keys = new Uint32Array(count * 2);
  let index = 0;
  visit(([x0, y0, x1, y1], fill, column, row) => {
    const corners = [x0, bits, y0, bits, x1 - 1, bits, y1 - 1, bits];
    pack64(pieces, index * 2, [...corners, fill, 1, column, 32]);
    pack64(keys, index * 2, [index, indexBits, column, columnBits, row, 32]);
    index++;
  });
  return { pieces, keys, indexBits, columnBits };
}

/** Packs fields into 64 bits, from the lowest. They are given as value and number of bits. */
function pack64(target: Uint32Array, at: number, fields: number[]): void {
  let [low, high, shift] = [0, 0, 0];
  for (let i = 0; i < fields.length; i += 2) {
    const value = fields[i];
    if (shift >= 32) {
      high += value * 2 ** (shift - 32);
    } else {
      low += (value << shift) >>> 0;
      if (shift > 0) high += value >>> (32 - shift);
    }
    shift += fields[i + 1];
  }
  target[at] = low;
  target[at + 1] = high;
}

/** Reads bits of a 64-bit number. The shaders do the same. */
export function bitsOf(low: number, high: number, first: number, count: number): number {
  let bits = low;
  if (first >= 32) bits = high >>> (first - 32);
  else if (first > 0) bits = (low >>> first) | (high << (32 - first));
  return (bits >>> 0) % 2 ** count;
}

interface Wire {
  track: number;
  start: number;
  length: number;
  isFill: boolean;
  isRun: boolean;
}

/** Writes a wire to a place in a list. `PackedWires` describes the format. */
function packWire(
  target: Uint32Array,
  index: number,
  { track, start, length, isFill, isRun }: Wire,
  lengthBits: number,
  startBits: number,
): void {
  pack64(target, index * 2, [
    ...[isFill ? 1 : 0, 1, isRun ? 1 : 0, 1],
    ...[length, lengthBits, start, startBits, track, 32],
  ]);
}

/** Takes a packed wire apart. */
export function unpackWire(low: number, high: number, lengthBits: number, startBits: number): Wire {
  const first = 2 + lengthBits;
  return {
    isFill: (low & 1) === 1,
    isRun: (low & 2) === 2,
    length: bitsOf(low, high, 2, lengthBits),
    start: bitsOf(low, high, first, startBits),
    track: bitsOf(low, high, first + startBits, 64 - first - startBits),
  };
}

/** How many bits are needed for the numbers from 0 to `max`. */
export function bitsFor(max: number): number {
  return Math.max(1, 32 - Math.clz32(max));
}
