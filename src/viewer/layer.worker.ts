import { REPORT_PAUSE } from "./load-progress";
import {
  buffersOf,
  packLayer,
  type LayerBatch,
  type LayerJob,
  type LayerPart,
  type PackedPart,
} from "./pack-layer";

/** Packs a layer, or a part of it. Each batch is only packed when it is asked for. */
export type LayerRequest = { kind: "pack"; job: LayerJob; part?: LayerPart } | { kind: "next" };

export type LayerReply =
  /** How much of the layer or part is done, from 0 to 1. Comes in between, and needs no answer. */
  | { kind: "share"; share: number }
  | { kind: "batch"; batch: LayerBatch }
  | { kind: "done"; packed: PackedPart }
  | { kind: "error"; error: string };

let packer: Generator<LayerBatch, PackedPart> | null = null;

self.onmessage = ({ data }: MessageEvent<LayerRequest>) => {
  const reply = (message: LayerReply, transfer: Transferable[] = []) =>
    self.postMessage(message, { transfer });
  try {
    if (data.kind === "pack") {
      let latest = performance.now();
      packer = packLayer(data.job, data.part, (share) => {
        const now = performance.now();
        if (now - latest < REPORT_PAUSE) return;
        latest = now;
        reply({ kind: "share", share });
      });
    }
    const { done, value } = packer!.next();
    if (done) {
      // Frees the shapes.
      packer = null;
      reply({ kind: "done", packed: value });
    } else reply({ kind: "batch", batch: value }, buffersOf(value));
  } catch (error) {
    reply({ kind: "error", error: error instanceof Error ? error.message : String(error) });
  }
};
