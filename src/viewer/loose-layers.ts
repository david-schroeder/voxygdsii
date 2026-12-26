import { clipRects } from "@/gds/clip";
import { RecordList } from "@/gds/record-list";
import type { Tracks } from "@/pdk/tech";

import type { OnShare } from "./load-progress";

/**
 * Layers are cut into square tiles that are this many grid units wide, as a power of two. The
 * first one starts at the corner of the first site. Tiles are sorted on the GPU and then kept in
 * the page's memory, so that only those near the camera have to be in GPU memory.
 */
export const TILE_BITS = 18;
export const TILE_SIZE = 2 ** TILE_BITS;

/** How the shapes of a layer are arranged in every tile. */
export interface LayerGrid {
  /** Index into `Tech.layers`. */
  layer: number;
  /**
   * Tiles have a grid of square bins that are 2 ** binBits units wide. Boxes are cut along it,
   * and maps with one bit per bin tell rays where there is nothing at all.
   */
  binBits: number;
  /** Null if the layer has no tracks. */
  tracks: TileTracks | null;
}

export interface TileTracks {
  /** In grid units, unlike in tech files. */
  tracks: Tracks;
  /** Where the period of track 0 begins, from the corner of the first site. */
  origin: number;
  /** Every tile has this many tracks. The first and last few can be outside of it. */
  perTile: number;
  /** What runs repeat, if there are any. */
  repeat: Repeat | null;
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

/** Everything a layer has outside the cells, apart from the shapes themselves. */
export interface LooseLayer extends LayerGrid {
  /** Number of shapes, with every one of a run. */
  count: number;
  /** Extent of the shapes, from the corner of the first site. */
  extent: Extent;
  /**
   * Length of the walls that face along x and along y, compared to the area seen from above, in
   * 1 / grid units. It counts one of the two opposite walls, as rays only see one.
   */
  walls: [x: number, y: number];
}

export type Extent = [x0: number, y0: number, x1: number, y1: number];

/** What `LooseLayer` tells about some or all shapes of a layer. */
export interface ShapeStats {
  count: number;
  /** How many shapes can't be seen, because standard cells hide them. */
  hiddenCount: number;
  extent: Extent;
  /** The area of the shapes, and the sum of how long they are along x and along y. */
  sums: [area: number, x: number, y: number];
}

/** A rectangle of tiles, counted from the one that starts at the corner of the first site. */
export interface TileArea {
  x: number;
  y: number;
  columns: number;
  rows: number;
}

/** What a layer has in some tiles. The GPU sorts it, so it can have any order. */
export interface ShapeBatch {
  /** Where the tiles are, as x and y of each. */
  tiles: Int32Array<ArrayBuffer>;
  /**
   * Shapes on tracks, as two numbers each, which make up 64 bits. From the lowest: whether it is
   * fill, whether it is a run, its length, its start along the track, and the track. Tracks count
   * on from tile to tile. Sorting the numbers sorts the shapes by tile, track and start. Shapes
   * may touch or overlap.
   */
  wires: Uint32Array<ArrayBuffer> | null;
  boxes: PackedBoxes | null;
}

/** Boxes, cut along the bins. */
export interface PackedBoxes {
  /**
   * Two numbers per piece, which make up 64 bits. From the lowest: x0, y0, x1 - 1 and y1 - 1
   * within the bin, whether it is fill, and the column of the bin.
   */
  pieces: Uint32Array<ArrayBuffer>;
  /**
   * Two numbers per piece to sort by. From the lowest: index of the piece, column, and row. Rows
   * count on from tile to tile.
   */
  keys: Uint32Array<ArrayBuffer>;
  indexBits: number;
}

// How wires are packed. A wire can be as long as a tile.
export const LENGTH_BITS = TILE_BITS + 1;
export const START_BITS = TILE_BITS;
const FIRST_START_BIT = 2 + LENGTH_BITS;
const FIRST_TRACK_BIT = FIRST_START_BIT + START_BITS;
const TRACK_BITS = 64 - FIRST_TRACK_BIT;
const FILL = 1;
const RUN = 2;
/** Marks tracks that lie on the edge between two tiles. */
const IN_BOTH = 1 << 31;

/** Shapes per bin follow from how wide bins are, compared to the narrowest wires. */
const WIRES_PER_BIN = 16;
// The upper limit leaves enough of the 64 bits per piece for the column.
const MIN_BIN_BITS = 9;
const MAX_BIN_BITS = 12;
/**
 * The most shapes in a batch, unless a single tile has more. Sorting takes some 40 bytes of GPU
 * memory for each.
 */
const BATCH_SHAPES = 8e6;
/**
 * About the most shapes to hold while a layer is being packed. Layers with more are split into
 * parts. Every shape takes 8 or 16 bytes.
 */
export const HELD_SHAPES = 16e6;
/** Batches are made of squares of this many tiles, so that they don't reach across the chip. */
const TILES_TOGETHER = 8;

/** A list of whole numbers that grows. */
export class NumberList {
  private data = new Int32Array(1024);
  length = 0;

  push(value: number): void {
    if (this.length === this.data.length) this.reserve(this.length);
    this.data[this.length++] = value;
  }

  /** Makes room for this many more numbers. Without it, long lists are copied again and again. */
  reserve(count: number): void {
    if (this.length + count <= this.data.length) return;
    const larger = new Int32Array(this.length + count);
    larger.set(this.values);
    this.data = larger;
  }
  /**
   * Makes room for this many more numbers and returns where they go. Afterwards, `length` has to be
   * set to where they really end. For long lists, that is much faster than `push`.
   */
  open(count: number): Int32Array {
    this.reserve(count);
    return this.data;
  }

  get values(): Int32Array {
    return this.data.subarray(0, this.length);
  }
}

/** Chooses how wide bins are, as a power of two, from the width of common wires. */
export function binBitsFor(wireWidth: number): number {
  const ideal = Math.round(Math.log2(wireWidth * WIRES_PER_BIN));
  return Math.min(Math.max(ideal, MIN_BIN_BITS), MAX_BIN_BITS);
}

/** Arranges tracks in tiles. `origin` is the corner of the first site, from the design's origin. */
export function tileTracks(
  tracks: Tracks,
  origin: { x: number; y: number },
  repeat: Repeat | null,
): TileTracks {
  // The first period of a tile begins before it, and the last one ends behind it.
  const periods = Math.ceil(TILE_SIZE / tracks.period) + 3;
  return {
    ...{ tracks, repeat, perTile: periods * tracks.offsets.length },
    origin: tracks.direction === "horizontal" ? -origin.y : -origin.x,
  };
}

/** The first period that a tile has, given how many tiles there are before it across the tracks. */
export function firstPeriodOf({ tracks, origin }: TileTracks, tile: number): number {
  // The last tracks of the period before the tile can reach into it.
  return Math.floor((tile * TILE_SIZE - origin) / tracks.period) - 1;
}

/** Where the center line of a track is, from where the tracks start. */
export function centerOf({ offsets, period }: Tracks, track: number): number {
  const repeat = Math.floor(track / offsets.length);
  return repeat * period + offsets[track - repeat * offsets.length];
}

/** The tiles that an extent reaches into. */
export function tilesIn([x0, y0, x1, y1]: Extent): TileArea {
  const [x, y] = [x0, y0].map((v) => Math.floor(v / TILE_SIZE));
  const [columns, rows] = [x1 - x * TILE_SIZE, y1 - y * TILE_SIZE].map((v) =>
    Math.max(Math.ceil(v / TILE_SIZE), 1),
  );
  return { x, y, columns, rows };
}

/** Takes shapes in any order. Positions count from the corner of the first site. */
export interface ShapeSink {
  addWire(track: number, start: number, end: number, isFill: boolean): void;
  /** Adds a number of equal shapes that are one step apart. */
  addRun(track: number, start: number, shapes: number, repeat: Repeat): void;
  addBox(x0: number, y0: number, x1: number, y1: number, isFill: boolean): void;
  /** Counts a box that can't be seen, given its lower left corner. */
  addHidden(x0: number, y0: number): void;
}

/** Cuts shapes along the edges of tiles, and boxes along those of bins, too. */
abstract class TileCutter implements ShapeSink {
  private readonly isHorizontal: boolean;
  private readonly repeat: Repeat | null;
  /** The number of the first track in the tables below. */
  private readonly firstTrack: number = 0;
  /**
   * By track: the first tile across the tracks that it reaches into, and its number there. The
   * highest bit of the number is set if it reaches into the next tile, too.
   */
  private readonly tileOf: Int32Array = new Int32Array();
  private readonly numberIn: Int32Array = new Int32Array();

  constructor(
    protected readonly grid: LayerGrid,
    /** Has to have all shapes in it. */
    protected readonly area: TileArea,
  ) {
    this.isHorizontal = grid.tracks?.tracks.direction === "horizontal";
    this.repeat = grid.tracks?.repeat ?? null;
    if (!grid.tracks) return;
    const { tracks, origin, perTile } = grid.tracks;
    const [first, count] = this.isHorizontal ? [area.y, area.rows] : [area.x, area.columns];
    const { length } = tracks.offsets;
    this.firstTrack = firstPeriodOf(grid.tracks, first) * length;
    const end = firstPeriodOf(grid.tracks, first + count - 1) * length + perTile;
    this.tileOf = new Int32Array(end - this.firstTrack);
    this.numberIn = new Int32Array(end - this.firstTrack);
    for (let i = 0; i < this.tileOf.length; i++) {
      const track = this.firstTrack + i;
      const low = origin + centerOf(tracks, track) - tracks.width / 2;
      const tile = Math.floor(low / TILE_SIZE);
      this.tileOf[i] = tile;
      this.numberIn[i] = track - firstPeriodOf(grid.tracks, tile) * length;
      if (low + tracks.width > (tile + 1) * TILE_SIZE) this.numberIn[i] |= IN_BOTH;
    }
  }

  abstract addHidden(x0: number, y0: number): void;

  /** Tiles count row by row within the area. Everything else is as in `ShapeBatch`. */
  protected abstract putWire(
    tile: number,
    track: number,
    start: number,
    length: number,
    flags: number,
  ): void;

  /** `corner` has x0 and y0, and `end` has x1 - 1 and y1 - 1, both as x + y * width of a bin. */
  protected abstract putPiece(
    tile: number,
    column: number,
    row: number,
    corner: number,
    end: number,
    fill: number,
  ): void;

  addWire(track: number, start: number, end: number, isFill: boolean): void {
    // A single shape can become part of a run. Fill can't, to keep it apart from the rest.
    if (!isFill && end - start === this.repeat?.length) this.cutRun(track, start, 1);
    else this.cutWire(track, start, end, isFill ? FILL : 0);
  }

  addRun(track: number, start: number, shapes: number, { length, step }: Repeat): void {
    const { repeat } = this;
    if (length === repeat?.length && step === repeat.step) this.cutRun(track, start, shapes);
    else {
      for (let i = 0; i < shapes; i++) {
        this.addWire(track, start + i * step, start + i * step + length, false);
      }
    }
  }

  addBox(x0: number, y0: number, x1: number, y1: number, isFill: boolean): void {
    const { area } = this;
    const { binBits } = this.grid;
    const size = 2 ** binBits;
    const shift = TILE_BITS - binBits;
    const mask = 2 ** shift - 1;
    const fill = isFill ? 1 : 0;
    for (let row = y0 >> binBits; row * size < y1; row++) {
      const low = row * size;
      const [bottom, top] = [Math.max(y0 - low, 0), Math.min(y1 - low, size) - 1];
      const firstTile = ((row >> shift) - area.y) * area.columns - area.x;
      for (let column = x0 >> binBits; column * size < x1; column++) {
        const left = column * size;
        const corner = Math.max(x0 - left, 0) + bottom * size;
        const end = Math.min(x1 - left, size) - 1 + top * size;
        this.putPiece(firstTile + (column >> shift), column & mask, row & mask, corner, end, fill);
      }
    }
  }

  private cutWire(track: number, start: number, end: number, flags: number): void {
    const i = track - this.firstTrack;
    const tile = this.tileOf[i];
    const local = this.numberIn[i];
    this.cutAlong(tile, local & ~IN_BOTH, start, end, flags);
    if (local < 0) this.cutAlong(tile + 1, this.numberInNext(tile, local), start, end, flags);
  }

  private cutAlong(across: number, track: number, start: number, end: number, flags: number): void {
    for (let along = start >> TILE_BITS; along * TILE_SIZE < end; along++) {
      const from = Math.max(start - along * TILE_SIZE, 0);
      const to = Math.min(end - along * TILE_SIZE, TILE_SIZE);
      this.putWire(this.tileAt(along, across), track, from, to - from, flags);
    }
  }

  private cutRun(track: number, start: number, shapes: number): void {
    const i = track - this.firstTrack;
    const tile = this.tileOf[i];
    const local = this.numberIn[i];
    this.cutRunAlong(tile, local & ~IN_BOTH, start, shapes);
    if (local < 0) this.cutRunAlong(tile + 1, this.numberInNext(tile, local), start, shapes);
  }

  /** Cuts a run between its shapes. A shape on the edge of a tile is cut as a wire. */
  private cutRunAlong(across: number, track: number, start: number, shapes: number): void {
    const { length, step } = this.repeat!;
    let next = 0;
    while (next < shapes) {
      const from = start + next * step;
      const along = from >> TILE_BITS;
      const left = (along + 1) * TILE_SIZE - from;
      const whole = Math.min(Math.floor((left - length) / step) + 1, shapes - next);
      if (whole > 0) {
        const reach = (whole - 1) * step + length;
        this.putWire(this.tileAt(along, across), track, TILE_SIZE - left, reach, RUN);
        next += whole;
      } else {
        this.cutAlong(across, track, from, from + length, 0);
        next++;
      }
    }
  }

  /** The number of a track in the tile after the first one that it reaches into. */
  private numberInNext(tile: number, local: number): number {
    const tracks = this.grid.tracks!;
    const periods = firstPeriodOf(tracks, tile + 1) - firstPeriodOf(tracks, tile);
    return (local & ~IN_BOTH) - periods * tracks.tracks.offsets.length;
  }

  /** The tile where a wire starts. If it is on the edge of two, it is the first one. */
  protected tileOfWire(track: number, start: number): number {
    return this.tileAt(start >> TILE_BITS, this.tileOf[track - this.firstTrack]);
  }

  /** The tile that a point is in. */
  protected tileOfPoint(x: number, y: number): number {
    const { area } = this;
    return ((y >> TILE_BITS) - area.y) * area.columns + (x >> TILE_BITS) - area.x;
  }

  private tileAt(along: number, across: number): number {
    const { x, y, columns } = this.area;
    return this.isHorizontal
      ? (across - y) * columns + along - x
      : (along - y) * columns + across - x;
  }
}

/** A list of whole numbers from 0 to 2 ** 32 - 1 that grows without being copied. */
class Bucket {
  private readonly full: Uint32Array[] = [];
  private current = new Uint32Array(SMALLEST_CHUNK);
  private used = 0;
  length = 0;

  /** Adds two numbers. */
  push(a: number, b: number): void {
    if (this.used === this.current.length) {
      this.full.push(this.current);
      this.current = new Uint32Array(Math.min(this.used * 2, LARGEST_CHUNK));
      this.used = 0;
    }
    this.current[this.used++] = a;
    this.current[this.used++] = b;
    this.length += 2;
  }

  /** Copies all numbers to a place in a list. */
  copyTo(target: Uint32Array, at: number): void {
    let next = at;
    for (const chunk of this.full) {
      target.set(chunk, next);
      next += chunk.length;
    }
    target.set(this.current.subarray(0, this.used), next);
  }
}
/** In numbers. */
const SMALLEST_CHUNK = 128;
const LARGEST_CHUNK = 0x4000;

/** Holds packed shapes by tile. All positions count from the tile. */
class TileBuckets {
  private wires: (Bucket | undefined)[] = [];
  private pieces: (Bucket | undefined)[] = [];
  /** The column and row of each piece. */
  private bins: (Bucket | undefined)[] = [];

  constructor(
    private readonly grid: LayerGrid,
    private readonly area: TileArea,
  ) {}

  putWire(tile: number, track: number, start: number, length: number, flags: number): void {
    const low = flags | (length << 2) | (start << FIRST_START_BIT);
    const high = (start >>> (32 - FIRST_START_BIT)) | (track << (FIRST_TRACK_BIT - 32));
    (this.wires[tile] ??= new Bucket()).push(low, high);
  }

  putPiece(
    tile: number,
    column: number,
    row: number,
    corner: number,
    end: number,
    fill: number,
  ): void {
    const square = 4 ** this.grid.binBits;
    // Floating point numbers hold these exactly, and unlike integers can shift them past 32 bits.
    const shifted = (end + (fill + column * 2) * square) * square;
    const high = Math.floor(shifted / 2 ** 32);
    (this.pieces[tile] ??= new Bucket()).push(corner + (shifted - high * 2 ** 32), high);
    (this.bins[tile] ??= new Bucket()).push(column, row);
  }

  /** Puts what is in some tiles together, and forgets it. */
  take(tiles: number[], wireCount: number, pieceCount: number): ShapeBatch {
    const { grid, area } = this;
    const corners = new Int32Array(tiles.length * 2);
    const wires = new Uint32Array(wireCount * 2);
    const pieces = new Uint32Array(pieceCount * 2);
    const keys = new Uint32Array(pieceCount * 2);
    const indexBits = bitsFor(pieceCount - 1);
    const perTile = grid.tracks?.perTile ?? 0;
    const columns = 2 ** (TILE_BITS - grid.binBits);
    let [nextWire, nextPiece] = [0, 0];
    for (const [place, tile] of tiles.entries()) {
      corners[place * 2] = area.x + (tile % area.columns);
      corners[place * 2 + 1] = area.y + Math.floor(tile / area.columns);
      const own = this.wires[tile];
      if (own) {
        own.copyTo(wires, nextWire);
        // Tracks count on from tile to tile.
        const first = (place * perTile) << (FIRST_TRACK_BIT - 32);
        const end = nextWire + own.length;
        for (let i = nextWire + 1; i < end; i += 2) wires[i] += first;
        nextWire = end;
      }
      const ownPieces = this.pieces[tile];
      if (ownPieces) {
        ownPieces.copyTo(pieces, nextPiece);
        this.bins[tile]!.copyTo(keys, nextPiece);
        const end = nextPiece + ownPieces.length;
        for (let i = nextPiece; i < end; i += 2) {
          const key = keys[i] + (place * columns + keys[i + 1]) * columns;
          pack64(keys, i, i / 2, 2 ** indexBits, key);
        }
        nextPiece = end;
      }
      this.wires[tile] = this.pieces[tile] = this.bins[tile] = undefined;
    }
    if (nextWire !== wires.length || nextPiece !== pieces.length) {
      throw new Error("The shapes of a batch have changed");
    }
    return {
      tiles: corners,
      wires: wireCount > 0 ? wires : null,
      boxes: pieceCount > 0 ? { pieces, keys, indexBits } : null,
    };
  }
}

/**
 * Estimates how many shapes each tile gets, from only some of them. This is enough to split layers
 * that have too many shapes to hold at once.
 */
export class TileEstimate extends TileCutter {
  private readonly counts: Uint32Array;

  constructor(grid: LayerGrid, area: TileArea) {
    super(grid, area);
    this.counts = new Uint32Array(area.columns * area.rows);
  }

  override addHidden(): void {}

  protected override putWire(tile: number): void {
    this.counts[tile]++;
  }

  protected override putPiece(tile: number): void {
    this.counts[tile]++;
  }

  /** Splits all tiles into parts with up to about as many of these shapes as given. */
  planParts(mostShapes: number): number[][] {
    const sizeOf = (tile: number) => this.counts[tile];
    return groupTiles(nearbyTiles(this.area), sizeOf, mostShapes, Infinity);
  }
}

/**
 * Packs the shapes of a layer, or of some of its tiles. These need all shapes that reach into them,
 * and it leaves out what is in other tiles.
 */
export class LayerPacker extends TileCutter {
  /** By tile: whether it is one of those to pack. */
  private readonly isWanted: Uint8Array;
  private readonly held: TileBuckets;
  /** All boxes, and those that are metal fill. */
  private boxes = [new RecordList(), new RecordList()];
  private readonly wireCounts: Uint32Array;
  private readonly pieceCounts: Uint32Array;
  private count = 0;
  private hiddenCount = 0;
  // The extent of the boxes, that of the wires along their tracks, and the first and last track.
  private readonly boxExtent: Extent = [Infinity, Infinity, -Infinity, -Infinity];
  private along = [Infinity, -Infinity];
  private across = [Infinity, -Infinity];
  private readonly sums: ShapeStats["sums"] = [0, 0, 0];

  /** Tiles count row by row within the area. Packs all if there is no list. */
  constructor(grid: LayerGrid, area: TileArea, tiles?: number[]) {
    super(grid, area);
    const count = area.columns * area.rows;
    this.isWanted = new Uint8Array(count).fill(tiles ? 0 : 1);
    for (const tile of tiles ?? []) this.isWanted[tile] = 1;
    this.held = new TileBuckets(grid, area);
    this.wireCounts = new Uint32Array(count);
    this.pieceCounts = new Uint32Array(count);
  }

  // Shapes can reach into several parts, but only one of them has the tile where they start. The
  // statistics count them there.

  override addWire(track: number, start: number, end: number, isFill: boolean): void {
    if (this.isWanted[this.tileOfWire(track, start)] === 1) this.countWires(track, start, end, 1);
    super.addWire(track, start, end, isFill);
  }

  override addRun(track: number, start: number, shapes: number, repeat: Repeat): void {
    const { length, step } = repeat;
    const ownRepeat = this.grid.tracks!.repeat;
    // Others are taken apart, and then count as single wires.
    const isRun = length === ownRepeat?.length && step === ownRepeat.step;
    for (let next = 0; isRun && next < shapes;) {
      // The shapes that start in the same tile.
      const from = start + next * step;
      const left = TILE_SIZE - (from & (TILE_SIZE - 1));
      const count = Math.min(Math.ceil(left / step), shapes - next);
      if (this.isWanted[this.tileOfWire(track, from)] === 1) {
        this.countWires(track, from, from + (count - 1) * step + length, count, length);
      }
      next += count;
    }
    super.addRun(track, start, shapes, repeat);
  }

  override addBox(x0: number, y0: number, x1: number, y1: number, isFill: boolean): void {
    if (this.isWanted[this.tileOfPoint(x0, y0)] === 1) {
      const { boxExtent, sums } = this;
      if (x0 < boxExtent[0]) boxExtent[0] = x0;
      if (y0 < boxExtent[1]) boxExtent[1] = y0;
      if (x1 > boxExtent[2]) boxExtent[2] = x1;
      if (y1 > boxExtent[3]) boxExtent[3] = y1;
      this.count++;
      sums[0] += (x1 - x0) * (y1 - y0);
      sums[1] += x1 - x0;
      sums[2] += y1 - y0;
    }
    this.boxes[isFill ? 1 : 0].append([x0, y0, x1, y1]);
  }

  override addHidden(x0: number, y0: number): void {
    if (this.isWanted[this.tileOfPoint(x0, y0)] === 1) this.hiddenCount++;
  }

  protected override putWire(
    tile: number,
    track: number,
    start: number,
    length: number,
    flags: number,
  ): void {
    if (this.isWanted[tile] === 0) return;
    this.wireCounts[tile]++;
    this.held.putWire(tile, track, start, length, flags);
  }

  protected override putPiece(
    tile: number,
    column: number,
    row: number,
    corner: number,
    end: number,
    fill: number,
  ): void {
    if (this.isWanted[tile] === 0) return;
    this.pieceCounts[tile]++;
    this.held.putPiece(tile, column, row, corner, end, fill);
  }

  /** Counts equal wires that lie between two places on a track. */
  private countWires(
    track: number,
    start: number,
    end: number,
    count: number,
    length = end - start,
  ): void {
    const { along, across, sums } = this;
    if (start < along[0]) along[0] = start;
    if (end > along[1]) along[1] = end;
    if (track < across[0]) across[0] = track;
    if (track > across[1]) across[1] = track;
    const { direction, width } = this.grid.tracks!.tracks;
    const isHorizontal = direction === "horizontal";
    this.count += count;
    sums[0] += length * width * count;
    sums[1] += (isHorizontal ? length : width) * count;
    sums[2] += (isHorizontal ? width : length) * count;
  }

  /** Hands out the shapes, in batches for the GPU. Boxes that overlap are merged. */
  *batches(mostShapes: number = BATCH_SHAPES, onBoxes: OnShare = () => {}): Generator<ShapeBatch> {
    this.placeBoxes(onBoxes);
    const { area, isWanted, wireCounts, pieceCounts, grid } = this;
    const sizeOf = (tile: number) => wireCounts[tile] + pieceCounts[tile];
    const used = nearbyTiles(area).filter((tile) => isWanted[tile] === 1 && sizeOf(tile) > 0);
    const mostTiles = Math.floor(2 ** TRACK_BITS / (grid.tracks?.perTile ?? 1));
    for (const tiles of groupTiles(used, sizeOf, mostShapes, mostTiles)) {
      const sum = (counts: Uint32Array) => tiles.reduce((sum, tile) => sum + counts[tile], 0);
      yield this.held.take(tiles, sum(wireCounts), sum(pieceCounts));
    }
  }

  /**
   * Splits what the boxes cover into some that don't overlap. Cells next to each other often draw the
   * same boxes. That saves memory and work for rays, and areas of boxes can simply be added up.
   */
  private placeBoxes(onShare: OnShare): void {
    const total = this.boxes.reduce((sum, { length }) => sum + length, 0);
    let done = 0;
    for (const [fill, boxes] of this.boxes.entries()) {
      const all = new Int32Array(boxes.length);
      let next = 0;
      for (const chunk of boxes.chunks()) {
        all.set(chunk, next);
        next += chunk.length;
      }
      this.boxes[fill] = new RecordList();
      const report = (share: number) => onShare((done + all.length * share) / total);
      const merged = clipRects(all, null, null, report);
      done += all.length;
      for (const chunk of merged.chunks()) {
        for (let i = 0; i < chunk.length; i += 4) {
          super.addBox(chunk[i], chunk[i + 1], chunk[i + 2], chunk[i + 3], fill === 1);
        }
      }
    }
  }

  /** Describes the shapes. If only some tiles are packed, only those that start in them count. */
  get stats(): ShapeStats {
    const { count, hiddenCount, sums } = this;
    return { count, hiddenCount, extent: this.extent(), sums };
  }

  private extent(): Extent {
    const { boxExtent, along, across } = this;
    if (along[0] > along[1]) return boxExtent;
    const { tracks, origin } = this.grid.tracks!;
    const [low, high] = across.map((track) => origin + centerOf(tracks, track));
    const [first, last] = [low - tracks.width / 2, high + tracks.width / 2];
    const wires =
      tracks.direction === "horizontal"
        ? [along[0], first, along[1], last]
        : [first, along[0], last, along[1]];
    return unionOf(boxExtent, wires as Extent);
  }
}

/** The smallest extent with two others in it. */
export function unionOf(a: Extent, b: Extent): Extent {
  return [
    ...[Math.min(a[0], b[0]), Math.min(a[1], b[1])],
    ...[Math.max(a[2], b[2]), Math.max(a[3], b[3])],
  ] as Extent;
}

/** Puts together what is known about some shapes of a layer and others. */
export function joinStats(parts: ShapeStats[]): ShapeStats {
  const total = (numberOf: (part: ShapeStats) => number) =>
    parts.reduce((sum, part) => sum + numberOf(part), 0);
  return {
    count: total(({ count }) => count),
    hiddenCount: total(({ hiddenCount }) => hiddenCount),
    extent: parts.map(({ extent }) => extent).reduce(unionOf),
    sums: [
      total(({ sums }) => sums[0]),
      total(({ sums }) => sums[1]),
      total(({ sums }) => sums[2]),
    ],
  };
}

/** Describes a layer. Null if it has no shapes. */
export function describeLayer(grid: LayerGrid, stats: ShapeStats): LooseLayer | null {
  const { count, extent, sums } = stats;
  if (count === 0) return null;
  const [area, x, y] = sums;
  return { ...grid, count, extent, walls: [y / area, x / area] };
}

/** The smallest rectangle around some tiles of an area, from the corner of the first site. */
export function extentOfTiles(area: TileArea, tiles: number[]): Extent {
  const [left, right] = rangeOf(tiles.map((tile) => tile % area.columns));
  const [bottom, top] = rangeOf(tiles.map((tile) => Math.floor(tile / area.columns)));
  return [area.x + left, area.y + bottom, area.x + right + 1, area.y + top + 1].map(
    (v) => v * TILE_SIZE,
  ) as Extent;
}

/** All tiles of an area, so that those that follow each other are close together. */
function nearbyTiles({ columns, rows }: TileArea): number[] {
  const tiles: number[] = [];
  // Go through squares of tiles, and through the tiles in each.
  for (let y = 0; y < rows; y += TILES_TOGETHER) {
    for (let x = 0; x < columns; x += TILES_TOGETHER) {
      for (let row = y; row < Math.min(y + TILES_TOGETHER, rows); row++) {
        for (let column = x; column < Math.min(x + TILES_TOGETHER, columns); column++) {
          tiles.push(row * columns + column);
        }
      }
    }
  }
  return tiles;
}

/** Splits a list of tiles so that no group is too large, unless it is a single tile. */
function groupTiles(
  tiles: number[],
  sizeOf: (tile: number) => number,
  mostShapes: number,
  mostTiles: number,
): number[][] {
  const groups: number[][] = [];
  let size = 0;
  for (const tile of tiles) {
    const group = groups.at(-1);
    size += sizeOf(tile);
    if (group && size <= mostShapes && group.length < mostTiles) group.push(tile);
    else {
      groups.push([tile]);
      size = sizeOf(tile);
    }
  }
  return groups;
}

/** The lowest and highest of many numbers. */
function rangeOf(values: number[]): [low: number, high: number] {
  return [
    values.reduce((a, b) => Math.min(a, b), Infinity),
    values.reduce((a, b) => Math.max(a, b), -Infinity),
  ];
}

/** How many wires to look at to find out what repeats. */
const REPEAT_SAMPLE = 0x4000;

/**
 * Finds the most common length and distance of shapes that follow each other on a track. It
 * looks at all runs, but only at some of the single shapes.
 */
export class RepeatFinder {
  private readonly counts = new Map<string, { repeat: Repeat; count: number }>();
  /** Track, start and end of single wires. */
  private readonly sample: [track: number, start: number, end: number][] = [];
  private wireCount = 0;
  private runCount = 0;

  /** Whether there are enough single wires. */
  get isFull(): boolean {
    return this.sample.length >= REPEAT_SAMPLE;
  }

  addWire(track: number, start: number, end: number): void {
    this.sample.push([track, start, end]);
  }

  /** Counts all single wires, also those that aren't in the sample. */
  countWires(count: number): void {
    this.wireCount += count;
  }

  addRun(shapes: number, repeat: Repeat): void {
    this.runCount += shapes;
    this.add(repeat, shapes);
  }

  private add(repeat: Repeat, count: number): void {
    const key = `${repeat.length}/${repeat.step}`;
    const entry = this.counts.get(key);
    if (entry) entry.count += count;
    else this.counts.set(key, { repeat, count });
  }

  /** Only finds something if a quarter of all shapes are like that. */
  finish(): Repeat | null {
    const { sample, wireCount, runCount } = this;
    const sorted = sample.toSorted((a, b) => a[0] - b[0] || a[1] - b[1]);
    for (let i = 1; i < sorted.length; i++) {
      const [track, start, end] = sorted[i - 1];
      const next = sorted[i];
      const repeat = { length: end - start, step: next[1] - start };
      const isAlike = next[0] === track && next[2] - next[1] === repeat.length;
      if (isAlike && repeat.step > repeat.length) this.add(repeat, wireCount / sample.length);
    }
    const [best] = [...this.counts.values()].sort((a, b) => b.count - a.count);
    return best && best.count >= (wireCount + runCount) / 4 ? best.repeat : null;
  }
}

/**
 * Turns runs into single wires on some tracks, given as one bit per track. This is needed where
 * a run overlaps something that isn't part of it, because wires on a track must not overlap.
 */
export function splitRuns(
  shapes: Uint32Array<ArrayBuffer>,
  repeat: Repeat,
  tracks: Uint32Array,
): Uint32Array<ArrayBuffer> {
  const isAffected = ({ track, isRun }: Wire) =>
    isRun && ((tracks[track >>> 5] >>> (track & 31)) & 1) === 1;
  let count = 0;
  for (let i = 0; i < shapes.length; i += 2) {
    const wire = unpackWire(shapes[i], shapes[i + 1]);
    count += isAffected(wire) ? Math.ceil(wire.length / repeat.step) : 1;
  }
  const split = new Uint32Array(count * 2);
  let next = 0;
  for (let i = 0; i < shapes.length; i += 2) {
    const [low, high] = [shapes[i], shapes[i + 1]];
    const wire = unpackWire(low, high);
    if (!isAffected(wire)) {
      split[next++] = low;
      split[next++] = high;
      continue;
    }
    for (let from = 0; from < wire.length; from += repeat.step) {
      const start = wire.start + from;
      split[next++] = (repeat.length << 2) | (start << FIRST_START_BIT);
      split[next++] = (start >>> (32 - FIRST_START_BIT)) | (wire.track << (FIRST_TRACK_BIT - 32));
    }
  }
  return split;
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

/**
 * Nets that are too large to be searched on a click, like those of power, have numbers from 1 on. Every
 * sorted wire and piece of a box has the number of its net in the second of its two numbers, from this
 * bit on. It is 0 for all others. `LargeNets` finds them, once a layout is there.
 */
export const NET_SHIFT = 28;
/** The most nets that fit into those bits. */
export const MOST_NETS = 7;
/** What a wire has in its second number apart from that: where it ends. The highest bit marks runs. */
export const WIRE_END = 2 ** NET_SHIFT - 1;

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

/** Takes a packed wire apart. */
export function unpackWire(low: number, high: number): Wire {
  return {
    isFill: (low & FILL) !== 0,
    isRun: (low & RUN) !== 0,
    length: bitsOf(low, high, 2, LENGTH_BITS),
    start: bitsOf(low, high, FIRST_START_BIT, START_BITS),
    track: bitsOf(low, high, FIRST_TRACK_BIT, TRACK_BITS),
  };
}

/** How many bits are needed for the numbers from 0 to `max`. */
export function bitsFor(max: number): number {
  return Math.max(1, 32 - Math.clz32(max));
}
