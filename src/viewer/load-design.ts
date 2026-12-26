import type { Design, Pdk } from "@/pdk";
import type { Tech } from "@/pdk/tech";

import type { DesignPlan, DesignReply, DesignRequest } from "./design.worker";
import type { LoadProgress } from "./load-progress";
import type { DesignSorter, StoredLayout } from "./stored-layout";

/** A design, and the PDK that it is made with. */
export interface LoadedDesign {
  pdk: Pdk;
  stored: StoredLayout;
  /** How long it took to read the file and sort what is in it, in ms. */
  readTime: number;
  /** Ends once `Layout.names` is complete. That isn't needed to draw it. */
  named: Promise<void>;
}

/** A design that is still loading. */
export interface PartialDesign {
  pdk: Pdk;
  /** What is there so far. Null if there is nothing to show yet. */
  snapshot: () => Promise<StoredLayout | null>;
}

/** Is called whenever there is more to show. */
export type OnProgress = (design: PartialDesign) => void;

/** Reads designs in the background, and lets the GPU sort them at the same time. */
export class DesignLoader {
  private readonly designs = new Map<string, Promise<LoadedDesign>>();
  private readonly files = new WeakMap<File, Promise<LoadedDesign>>();
  /** How far those are that are loading, by their URL or file. */
  private readonly progress = new Map<string | File, LoadProgress>();

  /** Calls `onProgress` whenever `progressOf` changes. */
  constructor(
    private readonly startSorting: (plan: DesignPlan, tech: Tech) => DesignSorter,
    private readonly onProgress: () => void,
  ) {}

  /** How far a design is, by its URL or file. Null if it isn't loading, or hasn't started yet. */
  progressOf(source: string | File): LoadProgress | null {
    return this.progress.get(source) ?? null;
  }

  /** Loads a bundled design. Each design is only loaded once. */
  loadDesign(pdk: Pdk, { name, url }: Design, onProgress: OnProgress): Promise<LoadedDesign> {
    // The worker may have another base address than the page.
    const source = new URL(url, location.href).href;
    return loadOnce(this.designs, url, () =>
      this.watch(url, (onStep) => this.read(name, source, [pdk], onProgress, onStep)),
    );
  }

  /**
   * Reads the user's own file, and finds out which PDK it is made with. If that isn't clear, it is
   * the first one. The file stays on this computer.
   */
  loadFile(file: File, pdks: Pdk[], onProgress: OnProgress): Promise<LoadedDesign> {
    return loadOnce(this.files, file, () =>
      this.watch(file, (onStep) => this.read(file.name, file, pdks, onProgress, onStep)),
    );
  }

  /** Keeps the progress of a design while it is loading. */
  private watch(
    key: string | File,
    load: (onStep: (progress: LoadProgress) => void) => Promise<LoadedDesign>,
  ): Promise<LoadedDesign> {
    const loaded = load((progress) => {
      this.progress.set(key, progress);
      this.onProgress();
    });
    const end = () => void this.progress.delete(key);
    loaded.then(end, end);
    return loaded;
  }

  private read(
    name: string,
    source: string | File,
    pdks: Pdk[],
    onProgress: OnProgress,
    onStep: (progress: LoadProgress) => void,
  ): Promise<LoadedDesign> {
    const worker = new Worker(new URL("./design.worker.ts", import.meta.url), { type: "module" });
    const start = performance.now();
    const post = (request: DesignRequest) => worker.postMessage(request);
    let sorter: DesignSorter | null = null;
    let stored: StoredLayout | null = null;
    const { promise: named, ...naming } = Promise.withResolvers<void>();
    const loaded = new Promise<LoadedDesign>((resolve, fail) => {
      let pdk = pdks[0];
      const reject = (error: unknown) => {
        fail(error);
        naming.reject(error);
      };
      const report = () => onProgress({ pdk, snapshot: () => sorter!.snapshot() });
      const handle = async (reply: DesignReply) => {
        if (reply.kind === "error") throw new Error(reply.error);
        if (reply.kind === "progress") {
          onStep(reply.progress);
        } else if (reply.kind === "plan") {
          pdk = pdks[reply.plan.tech];
          sorter = this.startSorting(reply.plan, pdk.tech);
        } else if (reply.kind === "cells") {
          await sorter!.addCells(reply.layout);
          report();
        } else if (reply.kind === "layer") {
          await sorter!.finishLayer(reply.layer, reply.described);
          report();
        } else if (reply.kind === "batch") {
          await sorter!.add(reply.batch, reply.macro);
          post({ kind: "taken", batch: reply.number });
        } else if (reply.kind === "layout") {
          stored = await sorter!.finish(reply.layout);
          resolve({ pdk, stored, readTime: performance.now() - start, named });
        } else {
          await loaded;
          stored!.layout.names = reply.names;
          naming.resolve();
        }
      };
      worker.onmessage = ({ data }: MessageEvent<DesignReply>) => {
        handle(data).catch(reject);
      };
      worker.onerror = ({ message }) =>
        reject(new Error(`Could not read ${name} (${message || "the worker failed"})`));
      post({ kind: "read", name, source, techs: pdks.map(({ tech }) => tech) });
    });
    loaded.catch(() => sorter?.free());
    named.catch(() => {}).finally(() => worker.terminate());
    return loaded;
  }
}

/** What `Map` and `WeakMap` have in common. */
interface Loaded<K> {
  get(key: K): Promise<LoadedDesign> | undefined;
  set(key: K, design: Promise<LoadedDesign>): unknown;
  delete(key: K): boolean;
}

function loadOnce<K>(
  loaded: Loaded<K>,
  key: K,
  load: () => Promise<LoadedDesign>,
): Promise<LoadedDesign> {
  let design = loaded.get(key);
  if (!design) {
    design = load();
    loaded.set(key, design);
    // Let the next call try again after a failure.
    design.catch(() => loaded.delete(key));
  }
  return design;
}
