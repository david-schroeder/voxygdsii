import type { Box } from "./drawings";

/** How wide the squares are at least, as a power of two. */
const LEAST_BITS = 10;
/** The most squares, and how many of them may list each box on average. */
const MOST_SQUARES = 1e6;
const MOST_ENTRIES = 8;

/** Finds boxes by where they are, with a grid of squares that list the boxes in them. */
export class BoxMap {
  /** Where the grid starts. */
  readonly x: number;
  readonly y: number;
  /** The squares are 2 ** bits units wide. */
  readonly bits: number;
  readonly columns: number;
  readonly rows: number;
  /** Where the list of each square starts in `listed`. One more at the end has the length. */
  readonly starts: Uint32Array;
  /** The numbers of the boxes. */
  readonly listed: Uint32Array;

  /** Takes four numbers per box. Squares also list boxes that are closer than the margin. */
  constructor(
    private readonly boxes: Int32Array,
    private readonly margin = 0,
  ) {
    const count = boxes.length / 4;
    let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
    for (let i = 0; i < boxes.length; i += 4) {
      x0 = Math.min(x0, boxes[i] - margin);
      y0 = Math.min(y0, boxes[i + 1] - margin);
      x1 = Math.max(x1, boxes[i + 2] + margin);
      y1 = Math.max(y1, boxes[i + 3] + margin);
    }
    if (count === 0) [x0, y0, x1, y1] = [0, 0, 0, 0];
    [this.x, this.y] = [x0, y0];
    // Squares are as small as they can be without listing too much.
    let bits = LEAST_BITS - 1;
    let entries: number;
    do {
      bits++;
      entries = 0;
      for (let i = 0; i < boxes.length; i += 4) {
        const [left, bottom] = [boxes[i] - margin - x0, boxes[i + 1] - margin - y0];
        const [right, top] = [boxes[i + 2] + margin - x0, boxes[i + 3] + margin - y0];
        entries += ((right >> bits) - (left >> bits) + 1) * ((top >> bits) - (bottom >> bits) + 1);
      }
      [this.columns, this.rows] = [((x1 - x0) >> bits) + 1, ((y1 - y0) >> bits) + 1];
    } while (
      this.columns * this.rows > 1 &&
      (this.columns * this.rows > MOST_SQUARES || entries > MOST_ENTRIES * count)
    );
    this.bits = bits;

    this.starts = new Uint32Array(this.columns * this.rows + 1);
    for (let i = 0; i < count; i++) this.eachSquare(this.at(i), (at) => this.starts[at + 1]++);
    for (let at = 1; at < this.starts.length; at++) this.starts[at] += this.starts[at - 1];
    this.listed = new Uint32Array(entries);
    const next = this.starts.slice();
    for (let i = 0; i < count; i++) {
      this.eachSquare(this.at(i), (at) => (this.listed[next[at]++] = i));
    }
  }

  /** Visits the boxes that overlap a box, some of them more than once. Ends if `visit` returns true. */
  find([x0, y0, x1, y1]: Box, visit: (index: number) => boolean | void): boolean {
    const { boxes, starts, listed } = this;
    return this.eachSquare([x0, y0, x1, y1], (at) => {
      for (let i = starts[at]; i < starts[at + 1]; i++) {
        const k = listed[i] * 4;
        const isTouched =
          boxes[k] < x1 && boxes[k + 2] > x0 && boxes[k + 1] < y1 && boxes[k + 3] > y0;
        if (isTouched && visit(listed[i]) === true) return true;
      }
      return false;
    });
  }

  /** Whether any box overlaps a box. */
  hasAny(box: Box): boolean {
    return this.find(box, () => true);
  }

  private at(index: number): Box {
    const { boxes, margin } = this;
    const [x0, y0, x1, y1] = boxes.subarray(index * 4, index * 4 + 4);
    return [x0 - margin, y0 - margin, x1 + margin, y1 + margin];
  }

  private eachSquare([x0, y0, x1, y1]: Box, visit: (at: number) => unknown): boolean {
    const { x, y, bits, columns, rows } = this;
    const [firstColumn, firstRow] = [Math.max(x0 - x, 0) >> bits, Math.max(y0 - y, 0) >> bits];
    const lastColumn = Math.min((x1 - x) >> bits, columns - 1);
    const lastRow = Math.min((y1 - y) >> bits, rows - 1);
    for (let row = firstRow; row <= lastRow; row++) {
      for (let column = firstColumn; column <= lastColumn; column++) {
        if (visit(row * columns + column) === true) return true;
      }
    }
    return false;
  }
}
