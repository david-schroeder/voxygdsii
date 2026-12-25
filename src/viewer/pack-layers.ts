import type { LayerReply, LayerRequest } from "./layer.worker";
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
/** Shapes on layers that cells have, too, take about this many times as long. */
const COVER_COST = 2.5;

/** Takes a batch of the job with the given index. More only follow once it is done with some. */
export type TakeBatch = (job: number, batch: LayerBatch) => Promise<void>;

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
 * jobs, so that they don't take memory any longer than needed.
 */
export async function packLayers(jobs: LayerJob[], take: TakeBatch): Promise<PackedLayer[]> {
  const total = jobs.reduce((sum, job) => sum + countShapes(job), 0);
  const packed: PackedPart[][] = jobs.map(() => []);
  if (total < MIN_SHAPES) {
    for (const [index, job] of jobs.entries()) {
      const packer = packLayer(job);
      let next = packer.next();
      for (; !next.done; next = packer.next()) await take(index, next.value);
      packed[index].push(next.value);
    }
    return packed.map((parts) => joinParts(parts));
  }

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
  let isSplitting = true;
  await new Promise<void>((resolve, reject) => {
    const work = async (worker: LayerWorker, task: Task) => {
      packed[task.index].push(await worker.pack(task));
      idle.push(worker);
      startNext();
    };
    /** Gives the idle workers something to do, or ends if there is nothing left. */
    const startNext = () => {
      while (idle.length > 0 && waiting.length > 0) {
        work(idle.pop()!, waiting.shift()!).catch(reject);
      }
      if (idle.length === count && !isSplitting) resolve();
    };
    const splitAll = async (large: number[]) => {
      for (const index of large) {
        const job = jobs[index];
        const split = splitLayer(job);
        if (split) {
          slantedCounts[index] = split.slantedCount;
          // The parts have all that is needed.
          job.drawings = [];
          add(...tasksOf(index, split));
        } else add(taskOf(index, job));
        startNext();
        // Lets the workers hand over what they have.
        await new Promise((resolve) => setTimeout(resolve));
      }
      isSplitting = false;
      startNext();
    };
    const isLarge = (index: number) => countShapes(jobs[index]) > HELD_SHAPES;
    const indices = [...jobs.keys()];
    add(...indices.filter((index) => !isLarge(index)).map((index) => taskOf(index, jobs[index])));
    startNext();
    splitAll(indices.filter(isLarge)).catch(reject);
  });
  await Promise.all(workers.map((worker) => worker.finish()));
  return packed.map((parts, index) => joinParts(parts, slantedCounts[index]));
}

function costOf(job: LayerJob): number {
  return countShapes(job) * (job.cells ? COVER_COST : 1);
}

function taskOf(index: number, job: LayerJob): Task {
  return { index, cost: costOf(job), prepare: () => takeAll(job) };
}

function tasksOf(index: number, split: SplitLayer): Task[] {
  const cost = costOf(split.job) / split.parts.length;
  let left = split.parts.length;
  return split.parts.map((part) => ({
    ...{ index, part, cost },
    prepare: () => {
      const job = cutJob(split, part);
      left--;
      if (left === 0) split.job.drawings = [];
      return job;
    },
  }));
}

/** Takes the shapes away from a job. Several jobs can have the same places, so it copies those. */
function takeAll(job: LayerJob): LayerJob {
  const drawings = job.drawings.map((drawing) => {
    return { ...drawing, places: drawing.places.map((part) => part.slice()) };
  });
  job.drawings = [];
  return { ...job, drawings };
}

/** Packs one layer or part at a time. */
class LayerWorker {
  private readonly worker = new Worker(new URL("./layer.worker.ts", import.meta.url), {
    type: "module",
  });
  /** The batches that aren't sorted yet. */
  private readonly unsorted = new Set<Promise<void>>();

  constructor(private readonly take: TakeBatch) {}

  pack({ index, prepare, part }: Task): Promise<PackedPart> {
    const { worker, unsorted } = this;
    return new Promise((resolve, reject) => {
      const post = (request: LayerRequest, transfer: Transferable[] = []) =>
        worker.postMessage(request, transfer);
      const handle = async (reply: LayerReply) => {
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
      const lists = job.drawings.flatMap(({ rects, outlines, places }) => [
        rects,
        outlines,
        places,
      ]);
      const buffers = new Set(lists.flat().map(({ buffer }) => buffer));
      post({ kind: "pack", job, part }, [...buffers]);
    });
  }

  /** Waits until all batches are sorted. */
  async finish(): Promise<void> {
    this.worker.terminate();
    await Promise.all(this.unsorted);
  }
}
