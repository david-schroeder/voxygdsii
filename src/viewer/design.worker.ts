import { loadGds } from "@/gds/load";
import type { Tech } from "@/pdk/tech";

import { sortDesign, techOf, type SortedMacro } from "./design";
import type { Layout } from "./layout";
import { unionOf, type Extent, type LooseLayer } from "./loose-layers";
import { boxOfCopy, COPY_NUMBERS, type Macro } from "./macros";
import { buffersOf, extentOf, type LayerBatch, type PackedLayer } from "./pack-layer";
import { packLayers } from "./pack-layers";
import { nameBuffers, type LayoutNames } from "./shape-names";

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
  /**
   * The layers with shapes outside the cells or in macros, in any order. Some may turn out to be
   * empty.
   */
  layers: { layer: number; binBits: number }[];
  /** Has all shapes outside the cells in it, from the corner of the first site. */
  extent: Extent | null;
  macros: Pick<Macro, "extent" | "copies">[];
}

/**
 * The plan comes first, then the cells, all batches, the layout, and what it calls things. Batches of
 * macros come before those of the design.
 */
export type DesignReply =
  | { kind: "plan"; plan: DesignPlan }
  /** The layout without any layers. */
  | { kind: "cells"; layout: Layout }
  /** All batches of macros have been there. */
  | { kind: "macros"; macros: Macro[] }
  /** Belongs to the macro with this index, or to the design itself if it is null. */
  | { kind: "batch"; number: number; macro: number | null; batch: LayerBatch }
  /** There are no more batches for a layer, apart from those that only macros have. */
  | { kind: "layer"; layer: number; described: LooseLayer | null }
  | { kind: "layout"; layout: Layout }
  | { kind: "names"; names: LayoutNames | null }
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
    const { layout, collectNames } = await read(source, techs);
    post({ kind: "layout", layout }, [layout.cells.buffer]);
    const names = collectNames?.() ?? null;
    post({ kind: "names", names }, names ? nameBuffers(names) : []);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    post({ kind: "error", error: `Could not read ${name}: ${reason}` });
  }
};

async function read(source: string | File, techs: Tech[]) {
  const gds = await loadGds(source);
  const tech = techOf(gds, techs);
  if (!tech) {
    const names = techs.map(({ name }) => name).join(" or ");
    throw new Error(`It has nothing on the layers of ${names}`);
  }
  const { jobs, macros, start, describeMacros, describe, finish, names } = sortDesign(gds, tech);
  // The jobs have what is needed from here on.
  gds.cells.clear();
  const inMacros = macros.flatMap(({ jobs }, macro) => jobs.map((job) => ({ macro, job })));
  const extents = [...jobs.map(extentOf), ...macros.map(extentOfCopies)];
  const binBits = [...jobs, ...inMacros.map(({ job }) => job)].map(
    ({ layer, binBits }) => [layer, binBits] as const,
  );
  const plan: DesignPlan = {
    ...{ tech: techs.indexOf(tech), nmPerUnit: gds.nmPerUnit },
    layers: [...new Map(binBits)].map(([layer, binBits]) => ({ layer, binBits })),
    extent: extents.length > 0 ? extents.reduce(unionOf) : null,
    macros: macros.map(({ extent, copies }) => ({ extent, copies })),
  };
  post({ kind: "plan", plan });
  post({ kind: "cells", layout: start }, [start.cells.buffer]);
  const send = (macro: number | null, batch: LayerBatch): Promise<void> => {
    const number = batchCount++;
    post({ kind: "batch", number, macro, batch }, buffersOf(batch));
    return new Promise((resolve) => taken.set(number, resolve));
  };
  // The maps of the design need the macros.
  const packed = await packLayers(
    inMacros.map(({ job }) => job),
    (index, batch) => send(inMacros[index].macro, batch),
  );
  const byMacro = macros.map((_, index): PackedLayer[] =>
    packed.filter((_, i) => inMacros[i].macro === index),
  );
  if (macros.length > 0) post({ kind: "macros", macros: describeMacros(byMacro) });
  const layers = await packLayers(
    jobs,
    (_, batch) => send(null, batch),
    (_, own) => {
      post({ kind: "layer", layer: own.grid.layer, described: describe(own, byMacro) });
    },
  );
  const layout = finish(layers, byMacro);
  return { layout, collectNames: names };
}

function extentOfCopies({ extent, copies }: SortedMacro): Extent {
  const boxes = Array.from({ length: copies.length / COPY_NUMBERS }, (_, i) =>
    boxOfCopy(extent, copies, i * COPY_NUMBERS),
  );
  return boxes.reduce(unionOf);
}
