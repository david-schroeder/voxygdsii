import { RecordList } from "@/gds/record-list";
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
  /** Number of shapes, with every one of a run. */
  count: number;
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

/** Numbers per record in the lists of `LooseLayerBuilder`. */
const WIRE_NUMBERS = 3;
const RUN_NUMBERS = 5;
const BOX_NUMBERS = 4;

// The first number of a wire: whether it is fill, whether it is a run, and its track.
const FILL = 1;
const RUN = 2;
const TRACK_SHIFT = 2;

/** Collects what a layer has outside the cells. Positions count from the design's origin. */
export class LooseLayerBuilder {
  /** Number of shapes, with every one of a run. */
  count = 0;
  /** Track and flags, start, end. */
  private readonly wires = new RecordList();
  /** Track, start, number of shapes, length, step. */
  private readonly runs = new RecordList();
  /** x0, y0, x1 * 2 + fill, y1. */
  private readonly boxes = new RecordList();

  constructor(
    private readonly layer: number,
    /** In grid units. Null if the layer has no tracks. */
    private readonly tracks: Tracks | null,
  ) {}

  addWire(track: number, start: number, end: number, isFill: boolean): void {
    this.count++;
    this.pushWire((track << TRACK_SHIFT) | (isFill ? FILL : 0), start, end);
  }

  private pushWire(trackAndFlags: number, start: number, end: number): void {
    const at = this.wires.reserve(WIRE_NUMBERS);
    const { current } = this.wires;
    current[at] = trackAndFlags;
    current[at + 1] = start;
    current[at + 2] = end;
  }

  /** Adds a number of equal shapes that are one step apart. */
  addRun(track: number, start: number, shapes: number, { length, step }: Repeat): void {
    this.count += shapes;
    this.runs.append([track, start, shapes, length, step]);
  }

  addBox(x0: number, y0: number, x1: number, y1: number, isFill: boolean): void {
    this.count++;
    const at = this.boxes.reserve(BOX_NUMBERS);
    const { current } = this.boxes;
    current[at] = x0;
    current[at + 1] = y0;
    current[at + 2] = x1 * 2 + (isFill ? 1 : 0);
    current[at + 3] = y1;
  }

  /** `origin` is the corner of the first site, from the design's origin. */
  finish(origin: { x: number; y: number }): LooseLayer {
    const { layer, count, tracks } = this;
    const walls = this.measureWalls();
    const repeat = commonRepeat(this.wires, this.runs);
    this.joinRuns(repeat);
    const wires = tracks && packWires(tracks, repeat, this.wires, origin);
    const bins = this.chooseBins(wires, origin);
    const boxes = packBoxes(this.boxes, bins, origin);
    return { layer, count, bins, wires, boxes, walls };
  }

  /** This has to come before runs join the wires, because then their gaps would count, too. */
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
    const visit = (
      list: RecordList,
      size: number,
      add: (chunk: Int32Array, at: number, weight: number) => void,
    ) => {
      const step = Math.ceil(list.length / size / WALL_SAMPLE);
      for (const chunk of list.chunks()) {
        for (let at = 0; at < chunk.length; at += size * step) add(chunk, at, step);
      }
    };
    visit(this.wires, WIRE_NUMBERS, (chunk, at, weight) =>
      addWire(chunk[at + 2] - chunk[at + 1], weight),
    );
    visit(this.runs, RUN_NUMBERS, (chunk, at, weight) =>
      addWire(chunk[at + 3], chunk[at + 2] * weight),
    );
    visit(this.boxes, BOX_NUMBERS, (chunk, at, weight) =>
      addBox((chunk[at + 2] >> 1) - chunk[at], chunk[at + 3] - chunk[at + 1], weight),
    );
    return [sumY / area, sumX / area];
  }

  /** Adds runs to the wires, as one if they repeat in the most common way, or else as many. */
  private joinRuns(repeat: Repeat | null): void {
    for (const chunk of this.runs.chunks()) {
      for (let i = 0; i < chunk.length; i += RUN_NUMBERS) {
        const [track, start, shapes, length, step] = chunk.subarray(i, i + RUN_NUMBERS);
        const bits = track << TRACK_SHIFT;
        const isCommon = length === repeat?.length && step === repeat.step;
        const [pieces, reach] = isCommon ? [1, (shapes - 1) * step + length] : [shapes, length];
        for (let j = 0; j < pieces; j++) {
          const from = start + j * step;
          this.pushWire(isCommon ? bits | RUN : bits, from, from + reach);
        }
      }
    }
  }

  private chooseBins(wires: PackedWires | null, origin: { x: number; y: number }): Bins {
    let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
    const widths: number[] = [];
    for (const chunk of this.boxes.chunks()) {
      for (let i = 0; i < chunk.length; i += BOX_NUMBERS) {
        const right = chunk[i + 2] >> 1;
        x0 = Math.min(x0, chunk[i]);
        y0 = Math.min(y0, chunk[i + 1]);
        x1 = Math.max(x1, right);
        y1 = Math.max(y1, chunk[i + 3]);
        if (!this.tracks && widths.length < 10_000) {
          widths.push(Math.min(right - chunk[i], chunk[i + 3] - chunk[i + 1]));
        }
      }
    }
    const extents = [[x0 - origin.x, y0 - origin.y, x1 - origin.x, y1 - origin.y]];
    if (wires) extents.push(extentOf(wires));
    [x0, y0] = [0, 1].map((side) => Math.floor(Math.min(...extents.map((e) => e[side]))));
    [x1, y1] = [2, 3].map((side) => Math.max(...extents.map((e) => e[side])));
    const wireWidth = this.tracks?.width ?? widths.sort((a, b) => a - b)[widths.length >> 1];
    const ideal = Math.round(Math.log2(wireWidth * WIRES_PER_BIN));
    const bits = Math.min(Math.max(ideal, MIN_BIN_BITS), MAX_BIN_BITS);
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
function commonRepeat(wires: RecordList, runs: RecordList): Repeat | null {
  const counts = new Map<string, { repeat: Repeat; count: number }>();
  const add = (length: number, step: number, count: number) => {
    const key = `${length}/${step}`;
    const entry = counts.get(key);
    if (entry) entry.count += count;
    else counts.set(key, { repeat: { length, step }, count });
  };
  const wireCount = wires.length / WIRE_NUMBERS;
  let total = wireCount;
  for (const chunk of runs.chunks()) {
    for (let i = 0; i < chunk.length; i += RUN_NUMBERS) {
      const [, , shapes, length, step] = chunk.subarray(i, i + RUN_NUMBERS);
      total += shapes;
      add(length, step, shapes);
    }
  }

  // The first chunk of the list has some 16,000 wires, which is enough.
  const [sample = new Int32Array(0)] = wires.chunks();
  const sampled = sample.length / WIRE_NUMBERS;
  const order = Array.from({ length: sampled }, (_, i) => i * WIRE_NUMBERS).sort(
    (a, b) => sample[a] - sample[b] || sample[a + 1] - sample[b + 1],
  );
  const lengthOf = (at: number) => sample[at + 2] - sample[at + 1];
  for (let i = 1; i < order.length; i++) {
    const [last, next] = [order[i - 1], order[i]];
    const step = sample[next + 1] - sample[last + 1];
    if (sample[last] !== sample[next] || lengthOf(last) !== lengthOf(next)) continue;
    if (step > lengthOf(last)) add(lengthOf(last), step, wireCount / sampled);
  }
  const [best] = [...counts.values()].sort((a, b) => b.count - a.count);
  return best && best.count >= total / 4 ? best.repeat : null;
}

/** Packs wires and runs, given as track and flags, start, end. */
function packWires(
  tracks: Tracks,
  repeat: Repeat | null,
  wires: RecordList,
  corner: { x: number; y: number },
): PackedWires | null {
  if (wires.length === 0) return null;
  let [firstTrack, lastTrack] = [Infinity, -Infinity];
  let [low, high, longest] = [Infinity, -Infinity, 1];
  for (const chunk of wires.chunks()) {
    for (let i = 0; i < chunk.length; i += WIRE_NUMBERS) {
      const [track, start, end] = [chunk[i] >> TRACK_SHIFT, chunk[i + 1], chunk[i + 2]];
      firstTrack = Math.min(firstTrack, track);
      lastTrack = Math.max(lastTrack, track);
      low = Math.min(low, start);
      high = Math.max(high, end);
      longest = Math.max(longest, end - start);
    }
  }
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
  let count = 0;
  for (const chunk of wires.chunks()) {
    for (let i = 0; i < chunk.length; i += WIRE_NUMBERS) {
      const isRun = (chunk[i] & RUN) !== 0;
      const rest = chunk[i + 2] - chunk[i + 1] - (isRun ? longestRun : longestWire);
      count += rest <= 0 ? 1 : 1 + Math.ceil(rest / (isRun ? runStep : longestWire));
    }
  }

  const packer = new WirePacker(count, lengthBits, startBits);
  for (const chunk of wires.chunks()) {
    for (let i = 0; i < chunk.length; i += WIRE_NUMBERS) {
      const track = (chunk[i] >> TRACK_SHIFT) - firstTrack;
      const isFill = (chunk[i] & FILL) !== 0;
      const start = chunk[i + 1];
      const end = chunk[i + 2];
      // Single shapes can become part of a run. Fill can't, to keep it apart from the rest.
      const isRun = (chunk[i] & RUN) !== 0 || (!isFill && end - start === repeat?.length);
      const longestPiece = isRun ? longestRun : longestWire;
      let from = start;
      for (; end - from > longestPiece; from += isRun ? runStep : longestWire) {
        packer.add(track, from - low, longestPiece, isFill, isRun);
      }
      packer.add(track, from - low, end - from, isFill, isRun);
    }
  }
  const { x, y } = corner;
  const [along, across] = tracks.direction === "horizontal" ? [x, y] : [y, x];
  const origin = { across: firstPeriod * tracks.period - across, along: low - along };
  return {
    ...{ tracks, trackCount, length: high - low, origin, repeat },
    ...{ lengthBits, startBits, shapes: packer.shapes },
  };
}

/**
 * Turns runs into single wires on some tracks, given as one bit per track. This is needed where
 * a run overlaps something that isn't part of it, because wires on a track must not overlap.
 */
export function splitRuns(packed: PackedWires, tracks: Uint32Array): PackedWires {
  const { repeat, shapes, lengthBits, startBits } = packed;
  if (!repeat) return packed;
  const isAffected = ({ track, isRun }: Wire) =>
    isRun && ((tracks[track >>> 5] >>> (track & 31)) & 1) === 1;
  let count = 0;
  for (let i = 0; i < shapes.length; i += 2) {
    const wire = unpackWire(shapes[i], shapes[i + 1], lengthBits, startBits);
    count += isAffected(wire) ? Math.ceil(wire.length / repeat.step) : 1;
  }
  const packer = new WirePacker(count, lengthBits, startBits);
  for (let i = 0; i < shapes.length; i += 2) {
    const wire = unpackWire(shapes[i], shapes[i + 1], lengthBits, startBits);
    const { track, start, length, isFill, isRun } = wire;
    if (!isAffected(wire)) {
      packer.add(track, start, length, isFill, isRun);
      continue;
    }
    for (let from = 0; from < length; from += repeat.step) {
      packer.add(track, start + from, repeat.length, isFill, false);
    }
  }
  return { ...packed, shapes: packer.shapes };
}

function packBoxes(
  boxes: RecordList,
  bins: Bins,
  origin: { x: number; y: number },
): PackedBoxes | null {
  if (boxes.length === 0) return null;
  const { bits } = bins;
  const [left, bottom] = [origin.x + bins.x, origin.y + bins.y];
  let count = 0;
  for (const chunk of boxes.chunks()) {
    for (let i = 0; i < chunk.length; i += BOX_NUMBERS) {
      const columns = (((chunk[i + 2] >> 1) - left - 1) >> bits) - ((chunk[i] - left) >> bits) + 1;
      const rows = ((chunk[i + 3] - bottom - 1) >> bits) - ((chunk[i + 1] - bottom) >> bits) + 1;
      count += columns * rows;
    }
  }

  const indexBits = bitsFor(count - 1);
  const columnBits = bitsFor(bins.columns - 1);
  if (columnBits > 63 - 4 * bits || indexBits + columnBits + bitsFor(bins.rows - 1) > 64) {
    throw new Error("The layout is too large");
  }
  const pieces = new Uint32Array(count * 2);
  const keys = new Uint32Array(count * 2);
  const size = 2 ** bits;
  const [indexSize, columnSize] = [2 ** indexBits, 2 ** columnBits];
  let index = 0;
  for (const chunk of boxes.chunks()) {
    for (let i = 0; i < chunk.length; i += BOX_NUMBERS) {
      const [x0, y0] = [chunk[i] - left, chunk[i + 1] - bottom];
      const [x1, y1] = [(chunk[i + 2] >> 1) - left, chunk[i + 3] - bottom];
      const fill = chunk[i + 2] & 1;
      for (let row = y0 >> bits; row * size < y1; row++) {
        for (let column = x0 >> bits; column * size < x1; column++) {
          const [pieceLeft, low] = [column * size, row * size];
          const [right, top] = [Math.min(x1 - pieceLeft, size), Math.min(y1 - low, size)];
          const corner = Math.max(x0 - pieceLeft, 0) + Math.max(y0 - low, 0) * size;
          const end = right - 1 + (top - 1) * size;
          pack64(pieces, index * 2, corner, size * size, end + (fill + column * 2) * size * size);
          pack64(keys, index * 2, index, indexSize, column + row * columnSize);
          index++;
        }
      }
    }
  }
  return { pieces, keys, indexBits, columnBits };
}

/**
 * Packs two numbers into 64 bits: one that is less than `size`, and one that takes the bits
 * above. The size is a power of two up to 2 ** 32, and the upper number has up to 53 bits.
 */
function pack64(target: Uint32Array, at: number, low: number, size: number, up: number): void {
  // Floating point numbers hold these exactly, and unlike integers can shift them past 32 bits.
  const shifted = up * size;
  const high = Math.floor(shifted / 2 ** 32);
  target[at] = low + (shifted - high * 2 ** 32);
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

/** Fills a list of wires. `PackedWires` describes the format. */
class WirePacker {
  readonly shapes: Uint32Array<ArrayBuffer>;
  private next = 0;
  private readonly lengthSize: number;
  private readonly startSize: number;

  constructor(count: number, lengthBits: number, startBits: number) {
    this.shapes = new Uint32Array(count * 2);
    this.lengthSize = 2 ** (2 + lengthBits);
    this.startSize = 2 ** startBits;
  }

  add(track: number, start: number, length: number, isFill: boolean, isRun: boolean): void {
    const low = (isFill ? 1 : 0) + (isRun ? 2 : 0) + length * 4;
    pack64(this.shapes, this.next, low, this.lengthSize, start + track * this.startSize);
    this.next += 2;
  }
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
