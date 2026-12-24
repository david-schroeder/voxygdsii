/** An axis-aligned rectangle. */
export interface Rect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** A closed outline as x, y pairs, with only horizontal and vertical edges. */
type Outline = ArrayLike<number>;

/** Sorted, non-overlapping spans as start, end pairs. */
type Spans = number[];

interface Regions {
  shapes: Outline[];
  /** If given, only the parts inside these exist. */
  keep?: Outline[];
  /** The parts inside these are removed. */
  cut?: Outline[];
}

/** Merges shapes, applies `keep` and `cut`, and splits the result into few rectangles. */
export function toRects(regions: Regions): Rect[] {
  const rows = sliceIntoRows(regions);
  // Slicing the other way often needs fewer rectangles, for example for tall shapes.
  const columns = sliceIntoRows({
    shapes: regions.shapes.map(transpose),
    keep: regions.keep?.map(transpose),
    cut: regions.cut?.map(transpose),
  });
  if (rows.length <= columns.length) return rows;
  return columns.map(({ x0, y0, x1, y1 }) => ({ x0: y0, y0: x0, x1: y1, y1: x1 }));
}

function transpose(outline: Outline): Outline {
  const swapped = new Array<number>(outline.length);
  for (let i = 0; i < outline.length; i += 2) {
    swapped[i] = outline[i + 1];
    swapped[i + 1] = outline[i];
  }
  return swapped;
}

/**
 * Cuts the area into rows at every y where an edge lies, then joins stacked
 * pieces that span the same x range.
 */
function sliceIntoRows({ shapes, keep, cut }: Regions): Rect[] {
  const ys = new Set<number>();
  for (const outline of [...shapes, ...(keep ?? []), ...(cut ?? [])]) {
    for (let i = 1; i < outline.length; i += 2) ys.add(outline[i]);
  }
  const edges = [...ys].sort((a, b) => a - b);
  const shapeSpans = spanSweep(shapes);
  const keepSpans = keep && spanSweep(keep);
  const cutSpans = cut && spanSweep(cut);

  const rects: Rect[] = [];
  let open = new Map<string, Rect>();
  for (let row = 0; row + 1 < edges.length; row++) {
    const y0 = edges[row];
    const y1 = edges[row + 1];
    const y = (y0 + y1) / 2;
    let spans = shapeSpans(y);
    if (keepSpans) spans = combine(spans, keepSpans(y), (a, b) => a && b);
    if (cutSpans) spans = combine(spans, cutSpans(y), (a, b) => a && !b);

    const next = new Map<string, Rect>();
    for (let i = 0; i < spans.length; i += 2) {
      const key = `${spans[i]},${spans[i + 1]}`;
      const above = open.get(key);
      if (above) {
        above.y1 = y1;
        next.set(key, above);
      } else {
        const rect = { x0: spans[i], y0, x1: spans[i + 1], y1 };
        rects.push(rect);
        next.set(key, rect);
      }
    }
    open = next;
  }
  return rects;
}

/** Whether all edges are horizontal or vertical. */
export function isRectilinear(outline: Outline): boolean {
  for (let i = 0; i < outline.length; i += 2) {
    const j = (i + 2) % outline.length;
    if (outline[i] !== outline[j] && outline[i + 1] !== outline[j + 1]) return false;
  }
  return true;
}

interface TallOutline {
  outline: Outline;
  low: number;
  high: number;
}

function withHeights(outline: Outline): TallOutline {
  if (!isRectilinear(outline)) throw new Error("Slanted edges are not supported yet");
  let [low, high] = [Infinity, -Infinity];
  for (let i = 1; i < outline.length; i += 2) {
    low = Math.min(low, outline[i]);
    high = Math.max(high, outline[i]);
  }
  return { outline, low, high };
}

/**
 * Returns a function that gives the x ranges the outlines cover at height `y`.
 * Call it with rising `y` only: it drops outlines once it has passed them.
 */
function spanSweep(outlines: Outline[]): (y: number) => Spans {
  const waiting = outlines.map(withHeights).sort((a, b) => b.low - a.low);
  let active: TallOutline[] = [];
  return (y) => {
    active = active.filter(({ high }) => high > y);
    while (waiting.length > 0 && waiting[waiting.length - 1].low < y) active.push(waiting.pop()!);
    return spansAt(active, y);
  };
}

function spansAt(outlines: TallOutline[], y: number): Spans {
  const pieces: [start: number, end: number][] = [];
  for (const { outline } of outlines) {
    const crossings: number[] = [];
    for (let i = 0; i < outline.length; i += 2) {
      const j = (i + 2) % outline.length;
      if (outline[i + 1] < y !== outline[j + 1] < y) crossings.push(outline[i]);
    }
    crossings.sort((a, b) => a - b);
    for (let i = 0; i < crossings.length; i += 2) pieces.push([crossings[i], crossings[i + 1]]);
  }
  pieces.sort((a, b) => a[0] - b[0]);

  const spans: Spans = [];
  for (const [start, end] of pieces) {
    const last = spans.length - 1;
    if (last > 0 && start <= spans[last]) spans[last] = Math.max(spans[last], end);
    else spans.push(start, end);
  }
  return spans;
}

function combine(a: Spans, b: Spans, inside: (a: boolean, b: boolean) => boolean): Spans {
  const result: Spans = [];
  let i = 0;
  let j = 0;
  let wasInside = false;
  while (i < a.length || j < b.length) {
    const x = Math.min(a[i] ?? Infinity, b[j] ?? Infinity);
    while (a[i] === x) i++;
    while (b[j] === x) j++;
    // An odd number of passed ends means we are within a span.
    const isInside = inside(i % 2 === 1, j % 2 === 1);
    if (isInside !== wasInside) result.push(x);
    wasInside = isInside;
  }
  return result;
}
