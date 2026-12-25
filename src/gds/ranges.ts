/** The lowest and highest x and y of something. */
export type Range = [x0: number, y0: number, x1: number, y1: number];

const known = new WeakMap<Int32Array, Range>();

/**
 * The lowest and highest x and y in a list of records, which have 2 numbers for a point or 4 for a
 * box. It is only looked for once, so the list must not change later.
 */
export function rangeOf(list: Int32Array, size: 2 | 4): Range {
  const found = known.get(list);
  if (found) return found;
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (let i = 0; i < list.length; i += size) {
    const [left, bottom] = [list[i], list[i + 1]];
    const [right, top] = [list[i + size - 2], list[i + size - 1]];
    if (left < x0) x0 = left;
    if (bottom < y0) y0 = bottom;
    if (right > x1) x1 = right;
    if (top > y1) y1 = top;
  }
  const range: Range = [x0, y0, x1, y1];
  known.set(list, range);
  return range;
}

/** Remembers a range that another thread has found. */
export function rememberRange(list: Int32Array, range: Range): void {
  known.set(list, range);
}
