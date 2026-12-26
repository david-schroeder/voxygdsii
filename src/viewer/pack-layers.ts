import type { LayerReply, LayerRequest } from "./layer.worker";
import type { Mask } from "./clip-layer";
import type { Drawing } from "./drawings";
import type { OnShare } from "./load-progress";
import { HELD_SHAPES } from "./loose-layers";
import {
  countShapes,
  cutJob,
  joinParts,
  packLayer,
  splitLayer,
  type LayerBatch,
  type LayerJob,
  type LayerPart,
  type PackedLayer,
  type PackedPart,
  type SplitLayer,
} from "./pack-layer";

/** The most workers. Each of them can hold hundreds of MB. */
const MOST_WORKERS = 6;
/** How many batches of a worker can wait for the GPU, while it goes on with the next one. */
const MOST_UNSORTED = 2;
/** With fewer shapes, starting workers takes longer than it saves. */
const MIN_SHAPES = 4_000_000;
// How much longer shapes take on layers that cells have, too, and on those that others cut.
const COVER_COST = 1.5;
const CLIP_COST = 2;

/** Takes a batch of the job with the given index. More only follow once it is done with some. */
export type TakeBatch = (job: number, batch: LayerBatch) => Promise<void>;
/** Learns that a job is done. It has taken all of its batches before, but may not be done with them. */
export type TakeLayer = (job: number, packed: PackedLayer) => void;
/** Learns about how much of all jobs is done, from 0 to 1. */
export type OnPacked = (share: number) => void;
/** A layer to pack, or a part of it. */
interface Task {
  index: number;
  /** Copies what is needed. */
  prepare: () => LayerJob;
  part?: LayerPart;
  /** About how long it takes. */
  cost: number;
}

/**
 * Packs all layers, several at a time if there are many shapes. Takes the shapes away from the
 * jobs, so that they don't take memory any longer than needed. The first `macroJobs` are those of
 * macros. Others only start once those on the same layer are done, because their maps need them.
 */
export async function packLayers(
  jobs: LayerJob[],
  take: TakeBatch,
  finishLayer: TakeLayer = () => {},
  macroJobs = 0,
  onPacked: OnPacked = () => {},
): Promise<PackedLayer[]> {
  const total = jobs.reduce((sum, job) => sum + countShapes(job), 0);
  const totalCost = jobs.reduce((sum, job) => sum + costOf(job), 0);
  let doneCost = 0;
  /** What the workers have done of their tasks. */
  const started = new Map<LayerWorker, number>();
  const report = (cost: number) => {
    doneCost += cost;
    const done = [...started.values()].reduce((sum, own) => sum + own, doneCost);
    onPacked(done / Math.max(totalCost, 1));
  };
  const layers: PackedLayer[] = [];
  if (total < MIN_SHAPES) {
    for (const [index, job] of jobs.entries()) {
      const cost = costOf(job);
      const packer = packLayer(job);
      let next = packer.next();
      for (; !next.done; next = packer.next()) await take(index, next.value);
      layers[index] = next.value;
      finishLayer(index, next.value);
      report(cost);
    }
    return layers;
  }

  const packed: PackedPart[][] = jobs.map(() => []);
  const partCounts = jobs.map(() => 1);
  const slantedCounts = jobs.map(() => 0);
  // Leaves something for the page and for reading the file.
  const count = Math.min(Math.max(navigator.hardwareConcurrency - 2, 2), MOST_WORKERS);
  const workers = Array.from({ length: count }, () => new LayerWorker(take));
  const idle = [...workers];
  const waiting: Task[] = [];
  const add = (...tasks: Task[]) => {
    waiting.push(...tasks);
    // The longest first, so that no worker is left with one at the end.
    waiting.sort((a, b) => b.cost - a.cost);
  };
  const shared = sharedBuffers(jobs);
  let isSplitting = true;
  await new Promise<void>((resolve, reject) => {
    const work = async (worker: LayerWorker, task: Task) => {
      const { index } = task;
      const parts = packed[index];
      const onShare = (share: number) => {
        started.set(worker, task.cost * share);
        report(0);
      };
      parts.push(await worker.pack(task, onShare));
      started.delete(worker);
      report(task.cost);
      if (parts.length === partCounts[index]) {
        layers[index] = joinParts(parts, slantedCounts[index]);
        finishLayer(index, layers[index]);
      }
      idle.push(worker);
      startNext();
    };
    const isBlocked = (index: number) =>
      index >= macroJobs &&
      jobs.some(({ layer }, i) => i < macroJobs && layer === jobs[index].layer && !layers[i]);
    /** Gives the idle workers something to do, or ends if there is nothing left. */
    const startNext = () => {
      while (idle.length > 0) {
        const next = waiting.findIndex(({ index }) => !isBlocked(index));
        if (next < 0) break;
        const [task] = waiting.splice(next, 1);
        work(idle.pop()!, task).catch(reject);
      }
      if (idle.length === count && !isSplitting) resolve();
    };
    const splitAll = async (large: number[]) => {
      for (const index of large) {
        const job = jobs[index];
        const split = splitLayer(job);
        if (split) {
          slantedCounts[index] = split.slantedCount;
          partCounts[index] = split.parts.length;
          // The parts have all that is needed.
          letGo(job);
          add(...tasksOf(index, split));
        } else add(taskOf(index, job, shared));
        startNext();
        // Lets the workers hand over what they have.
        await new Promise((resolve) => setTimeout(resolve));
      }
      isSplitting = false;
      startNext();
    };
    const isLarge = (index: number) => countShapes(jobs[index]) > HELD_SHAPES;
    const indices = [...jobs.keys()];
    add(
      ...indices
        .filter((index) => !isLarge(index))
        .map((index) => taskOf(index, jobs[index], shared)),
    );
    startNext();
    splitAll(indices.filter(isLarge)).catch(reject);
  });
  await Promise.all(workers.map((worker) => worker.finish()));
  return layers;
}

function costOf(job: LayerJob): number {
  const isClipped = job.keepInside !== undefined || job.cutBy !== undefined;
  return countShapes(job) * (1 + (job.cells ? COVER_COST : 0) + (isClipped ? CLIP_COST : 0));
}

function taskOf(index: number, job: LayerJob, shared: Set<ArrayBufferLike>): Task {
  return { index, cost: costOf(job), prepare: () => takeAll(job, shared) };
}

function tasksOf(index: number, split: SplitLayer): Task[] {
  const cost = costOf(split.job) / split.parts.length;
  let left = split.parts.length;
  return split.parts.map((part) => ({
    ...{ index, part, cost },
    prepare: () => {
      const job = cutJob(split, part);
      left--;
      if (left === 0) letGo(split.job);
      return job;
    },
  }));
}

/** Takes the shapes away from a job. Copies what other jobs still need. */
function takeAll(job: LayerJob, shared: Set<ArrayBufferLike>): LayerJob {
  const take = (list: Int32Array) => (shared.has(list.buffer) ? list.slice() : list);
  const takeDrawings = (drawings: Drawing[]) =>
    drawings.map((drawing) => ({
      ...drawing,
      rects: drawing.rects.map(take),
      outlines: drawing.outlines.map(take),
      places: drawing.places.map(take),
    }));
  const takeMask = (mask: Mask | undefined) =>
    mask && { ...mask, drawings: takeDrawings(mask.drawings) };
  const [keepInside, cutBy] = [takeMask(job.keepInside), takeMask(job.cutBy)];
  const taken = { ...job, drawings: takeDrawings(job.drawings), keepInside, cutBy };
  letGo(job);
  return taken;
}

function letGo(job: LayerJob): void {
  job.drawings = [];
  job.keepInside = undefined;
  job.cutBy = undefined;
}

/** All lists of a job, except for its cells. */
function listsOf({ drawings, keepInside, cutBy }: LayerJob): Int32Array[] {
  return [drawings, keepInside?.drawings, cutBy?.drawings].flatMap((list) =>
    (list ?? []).flatMap(({ rects, outlines, places }) => [...rects, ...outlines, ...places]),
  );
}

/** Finds the memory that several lists use, such as the places of a cell with several layers. */
function sharedBuffers(jobs: LayerJob[]): Set<ArrayBufferLike> {
  const known = new Set<ArrayBufferLike>();
  const shared = new Set<ArrayBufferLike>();
  for (const { buffer } of jobs.flatMap(listsOf)) {
    if (known.has(buffer)) shared.add(buffer);
    known.add(buffer);
  }
  return shared;
}

/** Packs one layer or part at a time. */
class LayerWorker {
  private readonly worker = new Worker(new URL("./layer.worker.ts", import.meta.url), {
    type: "module",
  });
  /** The batches that aren't sorted yet. */
  private readonly unsorted = new Set<Promise<void>>();

  constructor(private readonly take: TakeBatch) {}

  pack({ index, prepare, part }: Task, onShare: OnShare): Promise<PackedPart> {
    const { worker, unsorted } = this;
    return new Promise((resolve, reject) => {
      const post = (request: LayerRequest, transfer: Transferable[] = []) =>
        worker.postMessage(request, transfer);
      const handle = async (reply: LayerReply) => {
        if (reply.kind === "share") return onShare(reply.share);
        if (reply.kind === "error") throw new Error(reply.error);
        if (reply.kind === "done") return resolve(reply.packed);
        const sorted = this.take(index, reply.batch).then(() => void unsorted.delete(sorted));
        unsorted.add(sorted);
        if (unsorted.size >= MOST_UNSORTED) await Promise.race(unsorted);
        post({ kind: "next" });
      };
      worker.onmessage = ({ data }: MessageEvent<LayerReply>) => {
        handle(data).catch(reject);
      };
      worker.onerror = ({ message }) => reject(new Error(message || "the worker failed"));
      const job = prepare();
      const buffers = new Set(listsOf(job).map(({ buffer }) => buffer as ArrayBuffer));
      post({ kind: "pack", job, part }, [...buffers]);
    });
  }

  /** Waits until all batches are sorted. */
  async finish(): Promise<void> {
    this.worker.terminate();
    await Promise.all(this.unsorted);
  }
}
