import { convertPart, GdsParser, type GdsPart } from "./parse";
import type { RecordList } from "./record-list";

export interface PartRequest {
  /** Which part of the file it is. */
  part: number;
  pieces: Uint8Array<ArrayBuffer>[];
}

/** Lists come as the chunks that `RecordList.from` takes. */
export type PartReply =
  | { kind: "part"; part: number; content: GdsPart<Int32Array<ArrayBuffer>[]> }
  | { kind: "error"; error: string };

// Reads one part of a file at a time.
self.onmessage = ({ data: { part, pieces } }: MessageEvent<PartRequest>) => {
  const reply = (message: PartReply, transfer: Transferable[] = []) =>
    self.postMessage(message, { transfer });
  try {
    const parser = new GdsParser(part);
    for (const piece of pieces) parser.push(piece);
    const buffers: ArrayBuffer[] = [];
    const content = convertPart(parser.finish(), (list: RecordList) => {
      const chunks = list.trimmed();
      buffers.push(...chunks.map(({ buffer }) => buffer));
      return chunks;
    });
    const { bytes, starts } = content.names.texts;
    reply({ kind: "part", part, content }, [...buffers, bytes.buffer, starts.buffer]);
  } catch (error) {
    reply({ kind: "error", error: error instanceof Error ? error.message : String(error) });
  }
};
