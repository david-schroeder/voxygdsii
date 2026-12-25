import { clipRects } from "@/gds/clip";

import { countRects, turnBox, withoutOutlines, type Drawing } from "./drawings";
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
export function clipJob(job: LayerJob): { job: LayerJob; slantedCount: number } {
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
  const clipped = clipRects(flatten(own.drawings, 0), keep, cut);
  const drawing: Drawing = {
    ...{ rects: [...clipped.chunks()], outlines: [], isFill: false },
    ...{ orientation: { mirrored: false, quarterTurns: 0 }, places: [new Int32Array(2)] },
  };
  return {
    job: { ...job, drawings: [drawing], keepInside: undefined, cutBy: undefined },
    slantedCount,
  };
}

/** Lists the rectangles at all places, widened on the left and right. Leaves out slanted shapes. */
export function rectsOf(drawings: Drawing[], growX = 0): Int32Array {
  return flatten(withoutOutlines(drawings).drawings, growX);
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
