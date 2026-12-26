import type { NetSearch, NetTask } from "./large-nets";
import type { OnShare } from "./load-progress";
import type { TileJob } from "./tile-nets";
import type { TileReply, TileRequest } from "./tile.worker";

/** The most workers. */
const MOST_WORKERS = 8;
/** Workers have the next tile before they are done with one, so that they don't wait for the page. */
const TILES_PER_WORKER = 2;

/**
 * Finds what is connected in each tile, several at a time. Returns false if it ends early because
 * `isOutdated` is true.
 */
export async function connectTiles(
  search: NetSearch,
  onFound: OnShare,
  isOutdated: () => boolean,
): Promise<boolean> {
  const tasks = search.tasks();
  // A `for` loop would end the generator with the first task.
  const next = (): NetTask | null => {
    for (;;) {
      const { done, value } = tasks.next();
      if (done) return null;
      if (value) return value;
    }
  };
  // Leaves something for the page.
  const count = Math.min(Math.max(navigator.hardwareConcurrency - 2, 1), MOST_WORKERS);
  const workers = Array.from(
    { length: count },
    () => new Worker(new URL("./tile.worker.ts", import.meta.url), { type: "module" }),
  );
  const run = (worker: Worker) =>
    new Promise<void>((resolve, reject) => {
      const post = (request: TileRequest, transfer: Transferable[] = []) =>
        worker.postMessage(request, transfer);
      const started: NetTask[] = [];
      const startNext = () => {
        const task = isOutdated() ? null : next();
        if (task) {
          started.push(task);
          const job = copyJob(task.job);
          post({ kind: "connect", job }, buffersOf(job));
        } else if (started.length === 0) resolve();
      };
      worker.onmessage = ({ data }: MessageEvent<TileReply>) => {
        if (data.kind === "error") return reject(new Error(data.error));
        const task = started.shift()!;
        startNext();
        if (!isOutdated()) onFound(search.add(task, data.nets));
      };
      worker.onerror = ({ message }) => reject(new Error(message || "the worker failed"));
      post({ kind: "start", conductors: search.conductors });
      for (let i = 0; i < TILES_PER_WORKER; i++) startNext();
    });
  try {
    await Promise.all(workers.map(run));
  } finally {
    for (const worker of workers) worker.terminate();
  }
  return !isOutdated();
}

/** Copies the shapes of a tile, because the page still needs them. */
function copyJob({ layers, ...job }: TileJob): TileJob {
  const copy = <T extends object>(lists: T): T =>
    Object.fromEntries(
      Object.entries(lists).map(([name, value]) => [
        name,
        value instanceof Uint32Array ? value.slice() : value,
      ]),
    ) as T;
  return {
    ...job,
    layers: layers.map(({ grid, lists: { binBits, wires, boxes } }) => ({
      grid,
      lists: { binBits, wires: wires && copy(wires), boxes: boxes && copy(boxes) },
    })),
  };
}

function buffersOf({ layers, rows }: TileJob): ArrayBuffer[] {
  const lists = [
    ...layers.flatMap(({ lists: { wires, boxes } }) => [
      ...(wires ? [wires.marks, wires.starts, wires.wires] : []),
      ...(boxes ? [boxes.marks, boxes.starts, boxes.pieces] : []),
    ]),
    ...rows.flatMap(({ firsts, starts, cells }) => [firsts, starts, cells]),
  ];
  return lists.map(({ buffer }) => buffer as ArrayBuffer);
}
