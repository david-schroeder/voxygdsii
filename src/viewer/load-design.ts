import type { Design, Pdk } from "@/pdk";

import type { DesignReply, DesignRequest } from "./design.worker";
import type { Layout } from "./layout";

const designs = new Map<string, Promise<Layout>>();

/** Loads a design in the background. Each design is only loaded once. */
export function loadDesign({ tech }: Pdk, { name, url }: Design): Promise<Layout> {
  let design = designs.get(url);
  if (!design) {
    // The worker may have another base address than the page.
    design = readInWorker({ name, url: new URL(url, location.href).href, tech });
    designs.set(url, design);
    // Let the next call try again after a failure.
    design.catch(() => designs.delete(url));
  }
  return design;
}

function readInWorker(request: DesignRequest): Promise<Layout> {
  const worker = new Worker(new URL("./design.worker.ts", import.meta.url), { type: "module" });
  return new Promise<Layout>((resolve, reject) => {
    worker.onmessage = ({ data }: MessageEvent<DesignReply>) => {
      if ("layout" in data) resolve(data.layout);
      else reject(new Error(data.error));
    };
    worker.onerror = ({ message }) =>
      reject(new Error(`Could not read ${request.name} (${message || "the worker failed"})`));
    worker.postMessage(request);
  }).finally(() => worker.terminate());
}
