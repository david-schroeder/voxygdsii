import type { Design, Pdk } from "@/pdk";

import type { DesignReply, DesignRequest } from "./design.worker";
import type { Layout } from "./layout";

/** A design, and the PDK that it is made with. */
export interface LoadedDesign {
  pdk: Pdk;
  layout: Layout;
  /** How long reading the file took, in ms. Null if the design doesn't come from a file. */
  readTime: number | null;
}

const designs = new Map<string, Promise<LoadedDesign>>();
const files = new WeakMap<File, Promise<LoadedDesign>>();

/** Loads a bundled design in the background. Each design is only loaded once. */
export function loadDesign(pdk: Pdk, { name, url }: Design): Promise<LoadedDesign> {
  // The worker may have another base address than the page.
  const source = new URL(url, location.href).href;
  return loadOnce(designs, url, () => readInWorker({ name, source }, [pdk]));
}

/**
 * Reads the user's own file in the background, and finds out which PDK it is made with. If that
 * isn't clear, it is the first one. The file stays on this computer.
 */
export function loadFile(file: File, pdks: Pdk[]): Promise<LoadedDesign> {
  return loadOnce(files, file, () => readInWorker({ name: file.name, source: file }, pdks));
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

function readInWorker(
  { name, source }: Pick<DesignRequest, "name" | "source">,
  pdks: Pdk[],
): Promise<LoadedDesign> {
  const worker = new Worker(new URL("./design.worker.ts", import.meta.url), { type: "module" });
  const start = performance.now();
  return new Promise<LoadedDesign>((resolve, reject) => {
    worker.onmessage = ({ data }: MessageEvent<DesignReply>) => {
      if ("error" in data) return reject(new Error(data.error));
      const { layout, tech } = data;
      resolve({ pdk: pdks[tech], layout, readTime: performance.now() - start });
    };
    worker.onerror = ({ message }) =>
      reject(new Error(`Could not read ${name} (${message || "the worker failed"})`));
    const request: DesignRequest = { name, source, techs: pdks.map(({ tech }) => tech) };
    worker.postMessage(request);
  }).finally(() => worker.terminate());
}
