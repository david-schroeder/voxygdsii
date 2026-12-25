import { convertPart, GdsParser, type GdsPart } from "./parse";
import { rangeOf, type Range } from "./ranges";
import type { RecordList } from "./record-list";
export interface PartRequest {
  /** Which part of the file it is. */
  part: number;
  pieces: Uint8Array<ArrayBuffer>[];
}

/** The chunks that `RecordList.from` takes, and the range of each if they are boxes or points. */
export interface SentList {
  chunks: Int32Array<ArrayBuffer>[];
  ranges: Range[] | null;
}

export type PartReply =
  { kind: "part"; part: number; content: GdsPart<SentList> } | { kind: "error"; error: string };

// Reads one part of a file at a time.
self.onmessage = ({ data: { part, pieces } }: MessageEvent<PartRequest>) => {
  const reply = (message: PartReply, transfer: Transferable[] = []) =>
    self.postMessage(message, { transfer });
  try {
    const parser = new GdsParser(part);
    for (const piece of pieces) parser.push(piece);
    const buffers: ArrayBuffer[] = [];
    const content = convertPart(parser.finish(), (list: RecordList, kind): SentList => {
      const chunks = list.trimmed();
      buffers.push(...chunks.map(({ buffer }) => buffer));
      if (kind === "other") return { chunks, ranges: null };
      return { chunks, ranges: chunks.map((chunk) => rangeOf(chunk, kind === "boxes" ? 4 : 2)) };
    });
    const { bytes, starts } = content.names.texts;
    reply({ kind: "part", part, content }, [...buffers, bytes.buffer, starts.buffer]);
  } catch (error) {
    reply({ kind: "error", error: error instanceof Error ? error.message : String(error) });
  }
};
