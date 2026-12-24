import { loadGds } from "@/gds/load";
import type { Tech } from "@/pdk/tech";

import { sortDesign, techOf } from "./design";
import type { Layout } from "./layout";
import { packLayers } from "./pack-layers";

export interface DesignRequest {
  name: string;
  /** A URL, or the user's own file. */
  source: string | File;
  /** The PDKs that it may be made with. */
  techs: Tech[];
}

/** `tech` is the index of the PDK that the design is made with. */
export type DesignReply = { layout: Layout; tech: number } | { error: string };

// Reading a design takes a while, so it runs here to keep the page responsive.
self.onmessage = async ({ data }: MessageEvent<DesignRequest>) => {
  const { name, source, techs } = data;
  let reply: DesignReply;
  let transfer: Transferable[] = [];
  try {
    const gds = await loadGds(source);
    const tech = techOf(gds, techs);
    if (!tech) {
      const names = techs.map(({ name }) => name).join(" or ");
      throw new Error(`It has nothing on the layers of ${names}`);
    }
    const { jobs, finish } = sortDesign(gds, tech);
    const layout = finish(await packLayers(jobs));
    reply = { layout, tech: techs.indexOf(tech) };
    transfer = [layout.cells.buffer, ...looseBuffers(layout)];
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    reply = { error: `Could not read ${name}: ${reason}` };
  }
  self.postMessage(reply, { transfer });
};

function looseBuffers({ loose }: Layout): ArrayBuffer[] {
  return loose.flatMap(({ wires, boxes }) => [
    ...(wires ? [wires.shapes.buffer] : []),
    ...(boxes ? [boxes.pieces.buffer, boxes.keys.buffer] : []),
  ]);
}
