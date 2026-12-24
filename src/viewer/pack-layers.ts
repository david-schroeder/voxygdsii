import type { LayerReply } from "./layer.worker";
import { packLayer, type LayerJob, type PackedLayer } from "./pack-layer";

/** The largest layer often has a third of all shapes, so more workers would only wait for it. */
const WORKERS = 4;
/** With fewer shapes, starting workers takes longer than it saves. */
const MIN_SHAPES = 4_000_000;

/**
 * Packs all layers, several at a time if there are many shapes. Takes the shapes away from the
 * design, because copying them would take time and memory.
 */
export async function packLayers(jobs: LayerJob[]): Promise<PackedLayer[]> {
  const sizes = new Map(jobs.map((job) => [job, countShapes(job)]));
  const total = [...sizes.values()].reduce((sum, size) => sum + size, 0);
  if (total < MIN_SHAPES) return jobs.map(packLayer);

  // The largest first, so that no worker is left with it at the end.
  const waiting = jobs.toSorted((a, b) => sizes.get(b)! - sizes.get(a)!);
  const packed = new Map<LayerJob, PackedLayer>();
  const work = async () => {
    const worker = new Worker(new URL("./layer.worker.ts", import.meta.url), { type: "module" });
    for (let job = waiting.shift(); job; job = waiting.shift()) {
      packed.set(job, await packInWorker(worker, job));
    }
    worker.terminate();
  };
  await Promise.all(Array.from({ length: WORKERS }, work));
  return jobs.map((job) => packed.get(job)!);
}

function countShapes({ drawings }: LayerJob): number {
  const lengthOf = (lists: Int32Array[]) => lists.reduce((sum, { length }) => sum + length, 0);
  return drawings.reduce(
    (sum, { rects, places }) => sum + ((lengthOf(rects) / 4) * lengthOf(places)) / 2,
    0,
  );
}

function packInWorker(worker: Worker, job: LayerJob): Promise<PackedLayer> {
  return new Promise((resolve, reject) => {
    worker.onmessage = ({ data }: MessageEvent<LayerReply>) => {
      if ("error" in data) reject(new Error(data.error));
      else resolve(data);
    };
    worker.onerror = ({ message }) => reject(new Error(message || "the worker failed"));
    // No other job has the same shapes, but several can have the same places. Copying those here
    // takes less memory than letting `postMessage` do it.
    const drawings = job.drawings.map((drawing) => {
      return { ...drawing, places: drawing.places.map((part) => part.slice()) };
    });
    const lists = drawings.flatMap(({ rects, outlines, places }) => [rects, outlines, places]);
    const buffers = new Set(lists.flat().map(({ buffer }) => buffer));
    worker.postMessage({ ...job, drawings }, [...buffers]);
  });
}
