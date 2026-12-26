import { convertPart, GdsParser, joinParts, type GdsFile, type GdsPart } from "./parse";
import type { PartReply, PartRequest, SentList } from "./part.worker";
import { rememberRange } from "./ranges";
import { RecordList } from "./record-list";
import { FileSplitter } from "./split";

/** Smaller files are read by one thread. Starting others would take longer than it saves. */
const PART_BYTES = 8 * 2 ** 20;
/** The most workers that read parts. */
const MOST_WORKERS = 8;
/** About how much smaller files get when they are zipped. */
const ZIP_FACTOR = 5;
/** How many parts a worker can have, so that it never waits for the next one. */
const PARTS_PER_WORKER = 2;

/** Learns how much of the file has been read, from 0 to 1. */
export type OnRead = (share: number) => void;

/** Loads a GDSII file, which can be gzipped. Those on the server always are. */
export async function loadGds(source: string | File, onRead?: OnRead): Promise<GdsFile> {
  if (typeof source !== "string") {
    const [first, second] = new Uint8Array(await source.slice(0, 2).arrayBuffer());
    const isZipped = first === 0x1f && second === 0x8b;
    return read(source.stream(), isZipped, source.size, onRead);
  }
  const response = await fetch(source);
  if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
  return read(response.body, true, Number(response.headers.get("content-length")), onRead);
}

/**
 * Reads the file while it is coming in, because large ones don't fit in memory. This thread only cuts
 * it into parts, and workers read them. `size` is how many bytes the stream has, or 0 if that isn't
 * known.
 */
async function read(
  stream: ReadableStream<Uint8Array<ArrayBuffer>>,
  isZipped: boolean,
  size: number,
  onRead: OnRead = () => {},
): Promise<GdsFile> {
  let count = 0;
  const report = ({ length }: Uint8Array) => {
    count += length;
    if (size > 0) onRead(count / size);
  };
  const bytes = isZipped
    ? stream.pipeThrough(countWith(report)).pipeThrough(new DecompressionStream("gzip"))
    : stream;
  const reader = bytes.getReader();
  const splitter = new FileSplitter(PART_BYTES);
  const parts = new PartReader();
  // They can start while the first part is coming in.
  if (size * (isZipped ? ZIP_FACTOR : 1) > 2 * PART_BYTES) parts.start();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!isZipped) report(value);
      for (const pieces of splitter.push(value)) await parts.add(pieces);
    }
    return joinParts(await parts.finish(splitter.finish()));
  } finally {
    parts.free();
  }
}

/** Passes everything on as it is. */
function countWith(report: (chunk: Uint8Array) => void) {
  return new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
    transform(chunk, controller) {
      report(chunk);
      controller.enqueue(chunk);
    },
  });
}

function listOf({ chunks, ranges }: SentList): RecordList {
  ranges?.forEach((range, i) => rememberRange(chunks[i], range));
  return RecordList.from(chunks);
}

interface PartWorker {
  worker: Worker;
  /** How many parts it has to read. */
  waiting: number;
}

/** Reads the parts of a file in workers, several at a time. */
class PartReader {
  private workers: PartWorker[] = [];
  private readonly parts: GdsPart[] = [];
  private count = 0;
  private error: Error | null = null;
  /** What waits for the next part to be read. */
  private wake: (() => void) | null = null;

  /** Takes the next part. Returns once there is room for another one. */
  async add(pieces: Uint8Array<ArrayBuffer>[]): Promise<void> {
    if (this.workers.length === 0) this.start();
    const worker = this.workers.reduce((a, b) => (b.waiting < a.waiting ? b : a));
    worker.waiting++;
    const request: PartRequest = { part: this.count++, pieces };
    worker.worker.postMessage(
      request,
      pieces.map(({ buffer }) => buffer),
    );
    await this.until(() => this.workers.some(({ waiting }) => waiting < PARTS_PER_WORKER));
  }

  /** Reads the last part, and returns all of them once they are read. */
  async finish(pieces: Uint8Array<ArrayBuffer>[]): Promise<GdsPart[]> {
    if (this.count === 0) {
      const parser = new GdsParser();
      for (const piece of pieces) parser.push(piece);
      return [parser.finish()];
    }
    await this.add(pieces);
    await this.until(() => this.workers.every(({ waiting }) => waiting === 0));
    return this.parts;
  }

  free(): void {
    for (const { worker } of this.workers) worker.terminate();
    this.workers = [];
  }

  start(): void {
    const count = Math.min(Math.max(navigator.hardwareConcurrency - 2, 2), MOST_WORKERS);
    this.workers = Array.from({ length: count }, () => {
      const worker = new Worker(new URL("./part.worker.ts", import.meta.url), { type: "module" });
      const own: PartWorker = { worker, waiting: 0 };
      worker.onmessage = ({ data }: MessageEvent<PartReply>) => {
        if (data.kind === "error") this.error ??= new Error(data.error);
        else this.parts[data.part] = convertPart(data.content, listOf);
        own.waiting--;
        this.wake?.();
      };
      worker.onerror = ({ message }) => {
        this.error ??= new Error(message || "the worker failed");
        this.wake?.();
      };
      return own;
    });
  }

  private async until(isReady: () => boolean): Promise<void> {
    while (!this.error && !isReady()) await new Promise<void>((resolve) => (this.wake = resolve));
    if (this.error) throw this.error;
  }
}
