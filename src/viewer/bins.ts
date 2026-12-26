/**
 * Tiles have a grid of bins that are 2 ** x units wide and 2 ** y high. Boxes are cut along it, and maps
 * with one bit per bin tell rays where there is nothing at all.
 */
export type BinBits = readonly [x: number, y: number];

/** The wires in a tile, added up. */
export interface WireSums {
  /** The axis that they run along. */
  along: 0 | 1;
  width: number;
  length: number;
  /** How many of their ends are in the tile, and not on its edge. */
  ends: number;
}

/** Tiles have bins with at most about this many shapes each. Rays have to look at all of them. */
const SHAPES_PER_BIN = 1;
/**
 * The two numbers of a piece have room for its corners within a bin, the column of that and a few flags.
 * This is what remains for x + 2 * y.
 */
const MOST_BITS = 41;
/** Maps of a tile have at least one number, and so 32 bins. */
const LEAST_BINS = 5;
/** To find out where a tile is most crowded, it is divided into 16 x 16 squares. */
const SIDE_BITS = 4;
const SIDE = 2 ** SIDE_BITS;
/** The most squares that a bin can be wide, and high, as powers of two. */
const [MOST_WIDE, MOST_HIGH] = [3, 2];
/** Every other kind of bins takes a batch of its own, so it has to save about this many bytes. */
const COST_OF_KIND = 4e6;

/**
 * Chooses bins for the tiles of a layer. Large ones take less memory, because long boxes are cut into fewer
 * pieces. They can be long themselves, along the straps of a power grid.
 */
export class BinChooser {
  private readonly shapes: BinBits[] = [];
  /** Those that were chosen before. */
  private readonly used = new Set<BinBits>();
  /**
   * For each square: what adds up to how many bins the boxes there touch. With w and h as the size of
   * what a box has there, and x and y as how many of its ends are there, halved, these are the sums
   * of w * h, x * h, w * y and x * y.
   */
  private readonly squares = new Float64Array(SIDE ** 2 * 4);
  /** The same for squares next to each other that a bin can cover, if they are needed, and for all of them. */
  private readonly groups: Group[] = [
    ...Array.from({ length: MOST_WIDE + 1 }, (_, wide) => groupOf(wide, 0)),
    ...Array.from({ length: MOST_HIGH }, (_, high) => groupOf(0, high + 1)),
  ];
  private readonly whole = new Float64Array(4);
  private filled: number[] = [];

  /** Bins are at least 2 ** least units wide and high. */
  constructor(
    least: number,
    private readonly tileBits: number,
    private readonly tileCount: number,
  ) {
    for (let x = least; x < tileBits; x++) {
      for (let y = least; y < tileBits; y++) {
        const isSmall = x === least && y === least;
        const isIn = x + SIDE_BITS <= tileBits + MOST_WIDE && y + SIDE_BITS <= tileBits + MOST_HIGH;
        const fits = isIn && x + 2 * y <= MOST_BITS && 2 * tileBits - x - y >= LEAST_BINS;
        if (isSmall || fits) this.shapes.push([x, y]);
      }
    }
  }

  /** Boxes have four numbers each: x0, y0, x1 and y1, from the corner of the tile. */
  choose(boxes: Uint32Array, wires: WireSums | null): BinBits {
    this.addUp(boxes);
    let best = this.shapes[0];
    let least = Infinity;
    for (const shape of [...this.used, ...this.shapes]) {
      const cost = this.bytesFor(shape, boxes.length > 0, wires !== null);
      const all = this.used.has(shape) ? cost : cost * 1.5 + COST_OF_KIND / this.tileCount;
      if (all >= least || this.mostIn(shape, wires) > SHAPES_PER_BIN) continue;
      [best, least] = [shape, all];
    }
    this.clear();
    this.used.add(best);
    return best;
  }

  private addUp(boxes: Uint32Array): void {
    const { squares, filled, whole } = this;
    const bits = this.tileBits - SIDE_BITS;
    const size = 2 ** bits;
    for (let i = 0; i < boxes.length; i += 4) {
      const [x0, y0, x1, y1] = [boxes[i], boxes[i + 1], boxes[i + 2], boxes[i + 3]];
      for (let row = y0 >> bits; row * size < y1; row++) {
        const low = row * size;
        const height = Math.min(y1, low + size) - Math.max(y0, low);
        const y = endsIn(y0, y1, low, low + size);
        for (let column = x0 >> bits; column * size < x1; column++) {
          const start = column * size;
          const width = Math.min(x1, start + size) - Math.max(x0, start);
          const x = endsIn(x0, x1, start, start + size);
          const at = (row * SIDE + column) * 4;
          if (squares[at] === 0) filled.push(at);
          squares[at] += width * height;
          squares[at + 1] += x * height;
          squares[at + 2] += width * y;
          squares[at + 3] += x * y;
        }
      }
    }
    for (const at of filled) {
      for (let i = 0; i < 4; i++) whole[i] += squares[at + i];
    }
  }

  /** Adds up the squares that each bin covers together. */
  private sumsFor(wide: number, high: number): Float64Array {
    const { squares, filled, groups } = this;
    const group = groups.find((group) => group.wide === wide && group.high === high)!;
    const { sums } = group;
    if (group.isKnown) return sums;
    group.isKnown = true;
    for (const at of filled) {
      const target = placeIn(at, wide, high);
      for (let i = 0; i < 4; i++) sums[target + i] += squares[at + i];
    }
    return sums;
  }

  private clear(): void {
    this.squares.fill(0);
    this.whole.fill(0);
    this.filled = [];
    for (const group of this.groups) {
      if (group.isKnown) group.sums.fill(0);
      group.isKnown = false;
    }
  }

  /** How many shapes a bin has where the tile is most crowded. */
  private mostIn([x, y]: BinBits, wires: WireSums | null): number {
    const { tileBits, filled } = this;
    const bits = tileBits - SIDE_BITS;
    let onWires = 0;
    if (wires) {
      const { along, width, length, ends } = wires;
      const [size, across] = along === 0 ? [2 ** x, 2 ** y] : [2 ** y, 2 ** x];
      onWires = ((length + (ends / 2) * size) * (width + across)) / 4 ** tileBits;
    }
    const [wide, high] = [Math.max(x - bits, 0), Math.max(y - bits, 0)];
    const sums = this.sumsFor(wide, high);
    const area = 2 ** (2 * bits + wide + high);
    let most = 0;
    for (const at of filled) {
      most = Math.max(most, touched(sums, placeIn(at, wide, high), x, y) / area);
      if (most + onWires > SHAPES_PER_BIN) break;
    }
    return most + onWires;
  }

  /** What the lists of a tile take: pieces, the start of each row, and a map each for boxes and wires. */
  private bytesFor([x, y]: BinBits, hasBoxes: boolean, hasWires: boolean): number {
    const map = 2 ** (2 * this.tileBits - x - y) / 8;
    if (!hasBoxes) return map;
    const pieces = touched(this.whole, 0, x, y) / 2 ** (x + y);
    return pieces * 8 + 2 ** (this.tileBits - y) * 4 + map * (hasWires ? 2 : 1);
  }
}

/** Half of how many ends of a stretch are within a range. */
function endsIn(start: number, end: number, low: number, high: number): number {
  return (start > low && start < high ? 0.5 : 0) + (end > low && end < high ? 0.5 : 0);
}

/** Sums for groups of squares that are 2 ** wide squares wide and 2 ** high ones high. */
interface Group {
  wide: number;
  high: number;
  sums: Float64Array;
  isKnown: boolean;
}

function groupOf(wide: number, high: number): Group {
  return { wide, high, sums: new Float64Array(SIDE ** 2 * 4), isKnown: false };
}

/** Where the sums of a group are, given where those of one of its squares are. */
function placeIn(at: number, wide: number, high: number): number {
  const [row, column] = [at >> (SIDE_BITS + 2), (at >> 2) & (SIDE - 1)];
  return ((row >> high) * SIDE + (column >> wide)) * 4;
}

/** How many bins all boxes in a part of the tile touch together, times the area of a bin. */
function touched(sums: Float64Array, at: number, x: number, y: number): number {
  return sums[at] + 2 ** x * sums[at + 1] + 2 ** y * sums[at + 2] + 2 ** (x + y) * sums[at + 3];
}
