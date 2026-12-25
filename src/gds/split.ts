import { checkStart } from "./parse";

const END_OF_ELEMENT = 0x11;
const END_OF_FILE = 0x04;

/**
 * Cuts a file into parts that several threads can read at the same time. Every part ends with an
 * element, so the next one starts with an element or a cell. To find out where that is, this only looks
 * at how long the records are, which is many times faster than reading them.
 */
export class FileSplitter {
  /** Whether it has seen the end of the file. Some files have padding after that. */
  hasEnded = false;
  /** Everything since the last part. */
  private pieces: Uint8Array<ArrayBuffer>[] = [];
  private size = 0;
  /** How far the last record goes on in the next piece. */
  private skip = 0;
  /** The start of a record, if its first four bytes are in two pieces. */
  private readonly header = new Uint8Array(4);
  private headerLength = 0;
  private hasStarted = false;

  /** Parts have at least this many bytes, except for the last one. */
  constructor(private readonly leastBytes: number) {}

  /** Takes the next piece of the file, and returns all parts that are complete. */
  push(piece: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer>[][] {
    const parts: Uint8Array<ArrayBuffer>[][] = [];
    if (this.hasEnded) return parts;
    const { header } = this;
    const { length } = piece;
    let first = 0;
    let at = this.skip;
    for (;;) {
      let type: number;
      if (this.headerLength === 0 && at + 4 <= length) {
        this.check(piece, at);
        type = piece[at + 2];
        at += (piece[at] << 8) | piece[at + 1];
      } else {
        while (this.headerLength < 4 && at < length) header[this.headerLength++] = piece[at++];
        if (this.headerLength < 4) break;
        this.check(header, 0);
        type = header[2];
        at += ((header[0] << 8) | header[1]) - 4;
        this.headerLength = 0;
      }
      if (type === END_OF_FILE) {
        this.hasEnded = true;
        break;
      }
      if (type !== END_OF_ELEMENT || at > length) continue;
      if (this.size + at - first < this.leastBytes) continue;
      // The rest of the piece goes to another thread, so this one needs a copy.
      parts.push([...this.pieces, piece.slice(first, at)]);
      this.pieces = [];
      this.size = 0;
      first = at;
    }
    this.skip = at - length;
    if (first < length) this.pieces.push(piece.subarray(first));
    this.size += length - first;
    return parts;
  }

  /** What comes after the last part. */
  finish(): Uint8Array<ArrayBuffer>[] {
    if (!this.hasStarted) checkStart(this.header.subarray(0, this.headerLength));
    return this.pieces;
  }

  private check(bytes: Uint8Array<ArrayBuffer>, at: number): void {
    if (!this.hasStarted) checkStart(bytes.subarray(at));
    this.hasStarted = true;
    if (bytes[at] === 0 && bytes[at + 1] < 4) throw new Error("The GDS file is damaged");
  }
}
