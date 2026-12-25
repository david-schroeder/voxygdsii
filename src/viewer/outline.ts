import type { Box } from "./drawings";

/** An edge of a shape, seen from above. */
export type Edge = [x0: number, y0: number, x1: number, y1: number];

/**
 * Finds the edges and corners around all boxes together. The boxes must not overlap, and there are no
 * edges where they touch.
 */
export function outlineOf(boxes: Box[]): { edges: Edge[]; corners: [x: number, y: number][] } {
  const edges = [0, 1, 2, 3].flatMap((side) => edgesOn(boxes, side));
  const corners = new Map(
    edges.flatMap(([x0, y0, x1, y1]) => [
      [`${x0},${y0}`, [x0, y0]],
      [`${x1},${y1}`, [x1, y1]],
    ]),
  );
  return { edges, corners: [...corners.values()] as [number, number][] };
}

/** The edges on one side of the boxes, given as the index of its position. */
function edgesOn(boxes: Box[], side: number): Edge[] {
  const across = 1 - (side % 2);
  const facing = Map.groupBy(boxes, (box) => box[(side + 2) % 4]);
  const edges: Edge[] = [];
  for (const [position, own] of Map.groupBy(boxes, (box) => box[side])) {
    // Go along the line and count how many boxes are on each side of it.
    const steps = [
      ...own.flatMap((box) => [
        { at: box[across], inner: 1, outer: 0 },
        { at: box[across + 2], inner: -1, outer: 0 },
      ]),
      ...(facing.get(position) ?? []).flatMap((box) => [
        { at: box[across], inner: 0, outer: 1 },
        { at: box[across + 2], inner: 0, outer: -1 },
      ]),
    ].sort((a, b) => a.at - b.at);
    let [inner, outer] = [0, 0];
    let start: number | null = null;
    for (const [i, step] of steps.entries()) {
      inner += step.inner;
      outer += step.outer;
      if (steps[i + 1]?.at === step.at) continue;
      const isEdge = inner > 0 && outer === 0;
      if (isEdge && start === null) start = step.at;
      if (!isEdge && start !== null) {
        edges.push(
          across === 0
            ? [start, position, step.at, position]
            : [position, start, position, step.at],
        );
        start = null;
      }
    }
  }
  return edges;
}
