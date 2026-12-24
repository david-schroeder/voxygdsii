import { parseGds, type GdsFile } from "./parse";

/** Loads a GDSII file, which can be gzipped. Those on the server always are. */
export async function loadGds(source: string | File): Promise<GdsFile> {
  if (typeof source !== "string") {
    const [first, second] = new Uint8Array(await source.slice(0, 2).arrayBuffer());
    return read(source.stream(), first === 0x1f && second === 0x8b);
  }
  const response = await fetch(source);
  if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
  return read(response.body, true);
}

async function read(stream: ReadableStream<Uint8Array<ArrayBuffer>>, isZipped: boolean) {
  const bytes = isZipped ? stream.pipeThrough(new DecompressionStream("gzip")) : stream;
  return parseGds(await new Response(bytes).arrayBuffer());
}
