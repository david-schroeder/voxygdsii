import { RecordList } from "./record-list";

/** Rectangles as x0, y0, x1, y1 each. They may overlap. */
type Rects = Int32Array;

/** The area is worked on in strips from bottom to top that are 2 ** STRIP_BITS units wide. */
const STRIP_BITS = 14;
const STRIP = 2 ** STRIP_BITS;
/** Strips go from left to right instead if that cuts shapes into this many times fewer pieces. */
const WORTH_TURNING = 2;

/**
 * Like `toRects`, for millions of rectangles: merges shapes, keeps only what is inside `keep` and
 * outside `cut`, and splits the result into rectangles that don't overlap. `onShare` learns how much is
 * done, from 0 to 1.
 */
export function clipRects(
  shapes: Rects,
  keep: Rects | null,
  cut: Rects | null,
  onShare: (share: number) => void = () => {},
): RecordList {
  if (!shouldTurn(shapes)) return clipUpright(shapes, keep, cut, onShare);
  const [ownShapes, ownKeep, ownCut] = [shapes, keep, cut].map((rects) => rects && turned(rects));
  const clipped = clipUpright(ownShapes!, ownKeep, ownCut, onShare);
  for (const chunk of clipped.chunks()) turn(chunk);
  return clipped;
}

/** Whether most shapes are long and lie on their side, like every second layer of a power grid. */
function shouldTurn(shapes: Rects): boolean {
  let [upright, lying] = [0, 0];
  for (let i = 0; i < shapes.length; i += 4) {
    upright += 1 + (shapes[i + 2] - shapes[i]) / STRIP;
    lying += 1 + (shapes[i + 3] - shapes[i + 1]) / STRIP;
  }
  return upright > lying * WORTH_TURNING;
}

function turned(rects: Rects): Rects {
  const copy = rects.slice();
  turn(copy);
  return copy;
}

/** Swaps x and y. */
function turn(rects: Rects): void {
  for (let i = 0; i < rects.length; i += 4) {
    const [x0, y0, x1, y1] = [rects[i], rects[i + 1], rects[i + 2], rects[i + 3]];
    rects[i] = y0;
    rects[i + 1] = x0;
    rects[i + 2] = y1;
    rects[i + 3] = x1;
  }
}

function clipUpright(
  shapes: Rects,
  keep: Rects | null,
  cut: Rects | null,
  onShare: (share: number) => void,
): RecordList {
  const clipped = new RecordList();
  if (shapes.length === 0) return clipped;
  let [left, right] = [Infinity, -Infinity];
  for (let i = 0; i < shapes.length; i += 4) {
    left = Math.min(left, shapes[i]);
    right = Math.max(right, shapes[i + 2]);
  }
  // Strips are at the same places for all parts of a layer, so that these are split alike.
  left = Math.floor(left / STRIP) * STRIP;
  const count = Math.ceil((right - left) / STRIP);
  const [ownShapes, ownKeep, ownCut] = [shapes, keep, cut].map(
    (rects) => rects && new Strips(rects, left, count),
  );
  const joiner = new Joiner(clipped);
  for (let strip = 0; strip < count; strip++) {
    joiner.startStrip(left + strip * STRIP, left + (strip + 1) * STRIP);
    clipStrip(
      joiner,
      ownShapes!.sweep(strip),
      ownKeep && ownKeep.sweep(strip),
      ownCut && ownCut.sweep(strip),
    );
    onShare((strip + 1) / count);
  }
  joiner.finish();
  return clipped;
}

/** Cuts a strip into rows at every y where an edge lies, and joins stacked pieces again. */
function clipStrip(joiner: Joiner, shapes: Sweep, keep: Sweep | null, cut: Sweep | null): void {
  if (shapes.isEmpty || keep?.isEmpty) return;
  const edges = new Int32Array(
    [shapes, keep, cut].reduce((sum, sweep) => sum + (sweep?.count ?? 0) * 2, 0),
  );
  let length = 0;
  for (const sweep of [shapes, keep, cut]) if (sweep) length = sweep.addEdges(edges, length);
  edges.sort();
  const [kept, rest] = [new Spans(), new Spans()];
  for (let i = 0; i < edges.length; i++) {
    const y = edges[i];
    if (i + 1 < edges.length && edges[i + 1] === y) continue;
    let spans = shapes.spansAbove(y);
    if (keep) spans = kept.setCommon(spans, keep.spansAbove(y));
    if (cut) spans = rest.setDifference(spans, cut.spansAbove(y));
    joiner.addRow(y, spans);
  }
}

/** Knows which rectangles reach into which strip. */
class Strips {
  /** The first item of `indices` for each strip. */
  private readonly starts: Uint32Array;
  private readonly indices: Uint32Array;

  constructor(
    private readonly rects: Rects,
    private readonly left: number,
    private readonly count: number,
  ) {
    this.starts = new Uint32Array(count + 1);
    this.eachStrip((strip) => this.starts[strip + 1]++);
    for (let i = 0; i < count; i++) this.starts[i + 1] += this.starts[i];
    this.indices = new Uint32Array(this.starts[count]);
    const next = this.starts.slice();
    this.eachStrip((strip, index) => (this.indices[next[strip]++] = index));
  }

  sweep(strip: number): Sweep {
    return new Sweep(this.rects, this.indices.subarray(this.starts[strip], this.starts[strip + 1]));
  }

  private eachStrip(visit: (strip: number, index: number) => void): void {
    const { rects, left, count } = this;
    for (let i = 0; i < rects.length; i += 4) {
      // Leaves out those that are flat or upside down.
      if (rects[i] >= rects[i + 2] || rects[i + 1] >= rects[i + 3]) continue;
      const first = Math.max((rects[i] - left) >> STRIP_BITS, 0);
      const last = Math.min((rects[i + 2] - 1 - left) >> STRIP_BITS, count - 1);
      for (let strip = first; strip <= last; strip++) visit(strip, i);
    }
  }
}

/** Goes through the rectangles of a strip from bottom to top. */
class Sweep {
  /** Where the rectangles start in the list, sorted by their lower edge. */
  private readonly order: Uint32Array;
  private next = 0;
  /** Those that reach above the current y, sorted by their left edge. */
  private active: number[] = [];
  private readonly spans = new Spans();

  constructor(
    private readonly rects: Rects,
    indices: Uint32Array,
  ) {
    // Sorting plain numbers is several times as fast as calling a function for every comparison.
    const count = indices.length;
    let low = Infinity;
    for (let k = 0; k < count; k++) low = Math.min(low, rects[indices[k] + 1]);
    const keys = new Float64Array(count);
    for (let k = 0; k < count; k++) keys[k] = (rects[indices[k] + 1] - low) * count + k;
    keys.sort();
    this.order = new Uint32Array(count);
    for (let k = 0; k < count; k++) this.order[k] = indices[keys[k] % count];
  }

  get count(): number {
    return this.order.length;
  }

  get isEmpty(): boolean {
    return this.count === 0;
  }

  addEdges(edges: Int32Array, at: number): number {
    for (const i of this.order) {
      edges[at++] = this.rects[i + 1];
      edges[at++] = this.rects[i + 3];
    }
    return at;
  }

  /** What is covered right above y. Has to be called with rising y, and for all edges. */
  spansAbove(y: number): Spans {
    const { rects, order, active, spans } = this;
    let kept = 0;
    for (let k = 0; k < active.length; k++) {
      if (rects[active[k] + 3] > y) active[kept++] = active[k];
    }
    let isChanged = kept < active.length;
    active.length = kept;
    for (; this.next < order.length && rects[order[this.next] + 1] <= y; this.next++) {
      const i = order[this.next];
      let at = active.length;
      for (; at > 0 && rects[active[at - 1]] > rects[i]; at--) active[at] = active[at - 1];
      active[at] = i;
      isChanged = true;
    }
    if (!isChanged) return spans;
    spans.clear();
    for (const i of active) spans.addMerged(rects[i], rects[i + 2]);
    return spans;
  }
}

/** Stretches along x that don't touch each other, in ascending order. */
class Spans {
  count = 0;
  /** Start and end of each. */
  readonly ends: number[] = [];

  clear(): void {
    this.count = 0;
  }

  add(start: number, end: number): void {
    this.ends[this.count * 2] = start;
    this.ends[this.count * 2 + 1] = end;
    this.count++;
  }

  /** Adds one that doesn't start before the others. */
  addMerged(start: number, end: number): void {
    const last = this.count * 2 - 1;
    if (last > 0 && start <= this.ends[last]) this.ends[last] = Math.max(this.ends[last], end);
    else this.add(start, end);
  }

  setCommon(a: Spans, b: Spans): this {
    this.clear();
    for (let i = 0, j = 0; i < a.count && j < b.count;) {
      const start = Math.max(a.ends[i * 2], b.ends[j * 2]);
      const [endA, endB] = [a.ends[i * 2 + 1], b.ends[j * 2 + 1]];
      if (start < endA && start < endB) this.add(start, Math.min(endA, endB));
      if (endA < endB) i++;
      else j++;
    }
    return this;
  }

  /** What is in the first ones, but not in the second ones. */
  setDifference(a: Spans, b: Spans): this {
    this.clear();
    let j = 0;
    for (let i = 0; i < a.count; i++) {
      let start = a.ends[i * 2];
      const end = a.ends[i * 2 + 1];
      while (j < b.count && b.ends[j * 2 + 1] <= start) j++;
      // The last one can reach into the next stretch, too.
      for (let k = j; k < b.count && b.ends[k * 2] < end; k++) {
        if (b.ends[k * 2] > start) this.add(start, b.ends[k * 2]);
        start = Math.max(start, b.ends[k * 2 + 1]);
      }
      if (start < end) this.add(start, end);
    }
    return this;
  }
}

/** Joins the pieces of rows and strips where they form a larger rectangle. */
class Joiner {
  private left = 0;
  private right = 0;
  /** Start, end and lower edge of the pieces that may go on in the next row. */
  private open: number[] = [];
  /** By their lower edge, where pieces of the strip before end at this one, and their upper edge. */
  private before = new Map<number, [x0: number, y1: number]>();
  private after = new Map<number, [x0: number, y1: number]>();

  constructor(private readonly joined: RecordList) {}

  startStrip(left: number, right: number): void {
    this.finishBefore();
    [this.before, this.after] = [this.after, this.before];
    [this.left, this.right] = [left, right];
  }

  /** Adds what is covered above y, up to the y of the next call. */
  addRow(y: number, { count, ends }: Spans): void {
    const { open, left, right } = this;
    const next: number[] = [];
    let k = 0;
    for (let i = 0; i < count; i++) {
      const start = Math.max(ends[i * 2], left);
      const end = Math.min(ends[i * 2 + 1], right);
      if (start >= end) continue;
      while (k < open.length && open[k] < start) k = this.close(k, y);
      if (k < open.length && open[k] === start && open[k + 1] === end) {
        next.push(start, end, open[k + 2]);
        k += 3;
      } else next.push(start, end, y);
    }
    while (k < open.length) k = this.close(k, y);
    this.open = next;
  }

  finish(): void {
    // Behind the last strip, no piece goes on.
    this.startStrip(this.right, this.right);
    this.finishBefore();
  }

  private close(k: number, y1: number): number {
    const { open, before, after } = this;
    const [start, end, y0] = [open[k], open[k + 1], open[k + 2]];
    let x0 = start;
    if (start === this.left) {
      const piece = before.get(y0);
      if (piece?.[1] === y1) {
        x0 = piece[0];
        before.delete(y0);
      }
    }
    if (end === this.right) after.set(y0, [x0, y1]);
    else this.joined.append([x0, y0, end, y1]);
    return k + 3;
  }

  /** Those that don't go on in this strip end where it begins. */
  private finishBefore(): void {
    for (const [y0, [x0, y1]] of this.before) this.joined.append([x0, y0, this.left, y1]);
    this.before.clear();
  }
}
