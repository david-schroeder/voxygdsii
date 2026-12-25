import type { Orientation } from "@/gds/parse";
import { RecordList } from "@/gds/record-list";
import { isRectilinear, toRects } from "@/gds/rects";
import { turn } from "@/gds/walk";

export type Box = [x0: number, y0: number, x1: number, y1: number];

/** What a cell draws on a layer, and all places where it has the same orientation. */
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

/**
 * Copies what lies in a window, and leaves out most of the rest. The outlines have to be cut into
 * rectangles already.
 */
export function drawingsIn(drawings: Drawing[], window: Box): Drawing[] {
  return drawings.flatMap((drawing) => {
    const [x0, y0, x1, y1] = boundsOf(drawing);
    const range: Box = [window[0] - x1, window[1] - y1, window[2] - x0, window[3] - y0];
    const places = pairsIn(drawing.places, range);
    if (places.length === 0) return [];
    return { ...drawing, places: [places], rects: rectsIn(drawing, places, window) };
  });
}

/** The pairs of numbers from some lists that lie inside a box. */
export function pairsIn(lists: Int32Array[], [x0, y0, x1, y1]: Box): Int32Array<ArrayBuffer> {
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

/** How many shapes there are at all places together, without outlines. */
export function countRects(drawings: Drawing[]): number {
  return drawings.reduce(
    (sum, drawing) =>
      sum + drawing.rects.reduce((n, { length }) => n + length / 4, 0) * copiesOf(drawing),
    0,
  );
}

/** How many places a cell has. */
export function copiesOf({ places }: Drawing): number {
  return places.reduce((sum, { length }) => sum + length / 2, 0);
}

/** Cuts all outlines into rectangles. Also returns how many shapes have slanted edges and are left out. */
export function withoutOutlines(drawings: Drawing[]): {
  drawings: Drawing[];
  slantedCount: number;
} {
  let slantedCount = 0;
  const cut = drawings.map((drawing) => {
    const boxes = new RecordList();
    slantedCount += addRects(drawing.outlines, boxes) * copiesOf(drawing);
    return { ...drawing, rects: [...drawing.rects, ...boxes.chunks()], outlines: [] };
  });
  return { drawings: cut, slantedCount };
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

/** The extent of all drawings at all places. Can be too large. */
export function extentOfAll(drawings: Drawing[]): Box {
  const extent: Box = [Infinity, Infinity, -Infinity, -Infinity];
  for (const drawing of drawings) {
    const inner = boundsOf(drawing);
    for (const chunk of drawing.places) {
      const places = rangeOf(chunk, 2);
      for (const i of [0, 1]) extent[i] = Math.min(extent[i], inner[i] + places[i]);
      for (const i of [2, 3]) extent[i] = Math.max(extent[i], inner[i] + places[i]);
    }
  }
  return extent;
}

/** The extent of what a cell draws, once it is turned. It is empty if there is nothing. */
export function boundsOf({ rects, outlines, orientation }: Drawing): Box {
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

/** Mirrors and turns the box at a place in a list. */
export function turnBox(orientation: Orientation, boxes: ArrayLike<number>, at: number): Box {
  const [ax, ay] = turn(orientation, boxes[at], boxes[at + 1]);
  const [bx, by] = turn(orientation, boxes[at + 2], boxes[at + 3]);
  return [Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx), Math.max(ay, by)];
}
