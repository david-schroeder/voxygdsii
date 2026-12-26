import { clipRects } from "@/gds/clip";
import { rangeOf } from "@/gds/ranges";

import {
  boundsOf,
  countRects,
  drawingOf,
  turnBox,
  withoutOutlines,
  type Box,
  type Drawing,
} from "./drawings";
import type { OnShare } from "./load-progress";
import { NumberList } from "./loose-layers";
import type { ShapeMap } from "./masks";
import type { LayerJob } from "./pack-layer";

/** Shapes on another layer that shape this one. */
export interface Mask {
  drawings: Drawing[];
  /** Widens them by this many grid units on the left and right first. */
  growX: number;
}

/**
 * Applies the masks of a job to its shapes, and merges those. This holds everything at once. Jobs
 * without masks stay as they are. Also counts masks that are left out, because they have slanted
 * edges.
 */
export function clipJob(job: LayerJob, onShare?: OnShare): { job: LayerJob; slantedCount: number } {
  const { keepInside, cutBy } = job;
  if (!keepInside && !cutBy) return { job, slantedCount: 0 };
  const own = withoutOutlines(job.drawings);
  let { slantedCount } = own;
  const [keep, cut] = [keepInside, cutBy].map((mask) => {
    if (!mask) return null;
    const { drawings, slantedCount: slanted } = withoutOutlines(mask.drawings);
    slantedCount += slanted;
    return flatten(drawings, mask.growX);
  });
  const clipped = clipRects(flatten(own.drawings, 0), keep, cut, onShare);
  return {
    job: {
      ...job,
      drawings: [drawingOf([...clipped.chunks()])],
      keepInside: undefined,
      cutBy: undefined,
    },
    slantedCount,
  };
}

/**
 * Lists the rectangles that may be near some shapes, widened on the left and right. Leaves out slanted
 * shapes. Most of a large block is usually far away, so this looks at its cells first.
 */
export function rectsNear(near: ShapeMap, drawings: Drawing[], growX = 0): Int32Array {
  const found = new NumberList();
  const widen = ([x0, y0, x1, y1]: Box): Box => [x0 - growX, y0, x1 + growX, y1];
  for (const drawing of drawings) {
    const { orientation } = drawing;
    const places = near.placesNear(drawing.places, widen(boundsOf(drawing)));
    if (places.length === 0) continue;
    for (const chunk of withoutOutlines([drawing]).drawings[0].rects) {
      // Cells can also be large and have many shapes.
      const bounds = widen(turnBox(orientation, rangeOf(chunk, 4), 0));
      const closest = near.placesNear(places, bounds);
      if (closest.length === 0) continue;
      for (let i = 0; i < chunk.length; i += 4) {
        const box = widen(turnBox(orientation, chunk, i));
        for (const list of closest) {
          for (let k = 0; k < list.length; k += 2) {
            const [x, y] = [list[k], list[k + 1]];
            if (!near.isNear(box, x, y)) continue;
            found.push(x + box[0]);
            found.push(y + box[1]);
            found.push(x + box[2]);
            found.push(y + box[3]);
          }
        }
      }
    }
  }
  return found.values;
}

function flatten(drawings: Drawing[], growX: number): Int32Array {
  const all = new Int32Array(countRects(drawings) * 4);
  let next = 0;
  for (const { rects, orientation, places } of drawings) {
    for (const chunk of rects) {
      for (let i = 0; i < chunk.length; i += 4) {
        const [x0, y0, x1, y1] = turnBox(orientation, chunk, i);
        for (const list of places) {
          for (let k = 0; k < list.length; k += 2) {
            all[next++] = list[k] + x0 - growX;
            all[next++] = list[k + 1] + y0;
            all[next++] = list[k] + x1 + growX;
            all[next++] = list[k + 1] + y1;
          }
        }
      }
    }
  }
  return all;
}
