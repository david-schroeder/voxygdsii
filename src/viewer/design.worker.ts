import type { Tech } from "@/pdk/tech";

import { fetchGds } from "./cell-library";
import { readDesign } from "./design";
import type { Layout } from "./layout";

export interface DesignRequest {
  url: string;
  name: string;
  tech: Tech;
}

export type DesignReply = { layout: Layout } | { error: string };

// Reading a design takes a while, so it runs here to keep the page responsive.
self.onmessage = async ({ data }: MessageEvent<DesignRequest>) => {
  let reply: DesignReply;
  let transfer: Transferable[] = [];
  try {
    const layout = readDesign(await fetchGds(data.url, data.name), data.tech);
    reply = { layout };
    transfer = [layout.cells.buffer, ...looseBuffers(layout)];
  } catch (error) {
    reply = { error: error instanceof Error ? error.message : String(error) };
  }
  self.postMessage(reply, { transfer });
};

function looseBuffers({ loose }: Layout): ArrayBuffer[] {
  return loose.flatMap(({ wires, boxes }) => [
    ...(wires ? [wires.shapes.buffer] : []),
    ...(boxes ? [boxes.pieces.buffer, boxes.keys.buffer] : []),
  ]);
}
