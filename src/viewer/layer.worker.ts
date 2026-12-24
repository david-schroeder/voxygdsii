import { packLayer, type LayerJob, type PackedLayer } from "./pack-layer";

export type LayerReply = PackedLayer | { error: string };

self.onmessage = ({ data }: MessageEvent<LayerJob>) => {
  let reply: LayerReply;
  let transfer: Transferable[] = [];
  try {
    reply = packLayer(data);
    const { wires, boxes } = reply.packed ?? {};
    transfer = [wires?.shapes, boxes?.pieces, boxes?.keys].flatMap((list) => list?.buffer ?? []);
  } catch (error) {
    reply = { error: error instanceof Error ? error.message : String(error) };
  }
  self.postMessage(reply, { transfer });
};
