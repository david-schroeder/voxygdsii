import { loadGds } from "@/gds/load";
import type { Tech } from "@/pdk/tech";

import { sortDesign, techOf } from "./design";
import type { Layout } from "./layout";
import { unionOf, type Extent } from "./loose-layers";
import { binBitsOf, buffersOf, extentOf, type LayerBatch } from "./pack-layer";
import { packLayers } from "./pack-layers";

export type DesignRequest =
  | {
      kind: "read";
      name: string;
      /** A URL, or the user's own file. */
      source: string | File;
      /** The PDKs that it may be made with. */
      techs: Tech[];
    }
  /** The batch with this number has been sorted, so that there is room for another one. */
  | { kind: "taken"; batch: number };

/** What is known about a design before its shapes are packed. */
export interface DesignPlan {
  /** Index of the PDK that the design is made with. */
  tech: number;
  nmPerUnit: number;
  /** The layers with shapes outside the cells, in any order. Some may turn out to be empty. */
  layers: { layer: number; binBits: number }[];
  /** Has all shapes outside the cells in it, from the corner of the first site. */
  extent: Extent | null;
}

/** The plan comes first, then all batches, and then the layout. */
export type DesignReply =
  | { kind: "plan"; plan: DesignPlan }
  | { kind: "batch"; number: number; batch: LayerBatch }
  | { kind: "layout"; layout: Layout }
  | { kind: "error"; error: string };

/** What to do once a batch has been taken, by its number. */
const taken = new Map<number, () => void>();
let batchCount = 0;

function post(reply: DesignReply, transfer: Transferable[] = []): void {
  self.postMessage(reply, { transfer });
}

// Reading a design takes a while, so it runs here to keep the page responsive.
self.onmessage = async ({ data }: MessageEvent<DesignRequest>) => {
  if (data.kind === "taken") {
    taken.get(data.batch)?.();
    taken.delete(data.batch);
    return;
  }
  const { name, source, techs } = data;
  try {
    const layout = await read(source, techs);
    post({ kind: "layout", layout }, [layout.cells.buffer]);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    post({ kind: "error", error: `Could not read ${name}: ${reason}` });
  }
};

async function read(source: string | File, techs: Tech[]): Promise<Layout> {
  const gds = await loadGds(source);
  const tech = techOf(gds, techs);
  if (!tech) {
    const names = techs.map(({ name }) => name).join(" or ");
    throw new Error(`It has nothing on the layers of ${names}`);
  }
  const { jobs, finish } = sortDesign(gds, tech);
  // The jobs have what is needed from here on.
  gds.cells.clear();
  const extents = jobs.map(extentOf);
  const plan: DesignPlan = {
    ...{ tech: techs.indexOf(tech), nmPerUnit: gds.nmPerUnit },
    layers: jobs.map((job) => ({ layer: job.layer, binBits: binBitsOf(job) })),
    extent: extents.length > 0 ? extents.reduce(unionOf) : null,
  };
  post({ kind: "plan", plan });
  const layers = await packLayers(jobs, (_, batch) => {
    const number = batchCount++;
    post({ kind: "batch", number, batch }, buffersOf(batch));
    return new Promise((resolve) => taken.set(number, resolve));
  });
  return finish(layers);
}
