/** Numbers per chunk of a long list. Records of 2, 3 and 4 numbers fill it completely. */
const CHUNK_LENGTH = 0xc000;
const FIRST_LENGTH = 12;

/**
 * A growing list of records, each made of some 32-bit integers. It can hold hundreds of
 * millions, because long lists are kept in chunks that are never copied.
 */
export class RecordList {
  /** How many numbers there are in total. */
  length = 0;
  /** Where to write the record that `reserve` made room for. */
  current = new Int32Array(0);
  private used = 0;
  private full: Int32Array<ArrayBuffer>[] = [];

  /** Makes a list of what `trimmed` returned. It takes over the memory. */
  static from(chunks: Int32Array<ArrayBuffer>[]): RecordList {
    const list = new RecordList();
    list.full = chunks.slice(0, -1);
    list.current = chunks.at(-1) ?? list.current;
    list.used = list.current.length;
    list.length = chunks.reduce((sum, { length }) => sum + length, 0);
    return list;
  }

  /** Adds a record. Where every nanosecond counts, use `reserve` instead. */
  append(record: ArrayLike<number>): void {
    const start = this.reserve(record.length);
    // Making room can replace `current`, so it has to come first.
    this.current.set(record, start);
  }

  /**
   * Adds all records of another list, and takes over the memory of its long chunks. Short ones are
   * copied, because going through many of them takes longer.
   */
  appendList(other: RecordList): void {
    for (const chunk of other.chunks()) {
      if (chunk.length < CHUNK_LENGTH / 2) {
        this.append(chunk);
        continue;
      }
      if (this.used > 0) this.full.push(this.current.subarray(0, this.used));
      this.current = new Int32Array(0);
      this.used = 0;
      this.full.push(chunk);
      this.length += chunk.length;
    }
  }
  /** Makes room for a record in `current`, and returns where it starts. */
  reserve(size: number): number {
    if (this.used + size > this.current.length) this.grow(size);
    const start = this.used;
    this.used += size;
    this.length += size;
    return start;
  }

  /** The numbers in parts, each with whole records. */
  *chunks(): Generator<Int32Array<ArrayBuffer>> {
    yield* this.full;
    if (this.used > 0) yield this.current.subarray(0, this.used);
  }

  /** The numbers in parts, each with memory of its own that has nothing else in it. */
  trimmed(): Int32Array<ArrayBuffer>[] {
    return [...this.chunks()].map((chunk) =>
      chunk.length * chunk.BYTES_PER_ELEMENT === chunk.buffer.byteLength ? chunk : chunk.slice(),
    );
  }

  private grow(size: number): void {
    const { current, used } = this;
    if (used + size > CHUNK_LENGTH && used > 0) {
      this.full.push(current.subarray(0, used));
      this.current = new Int32Array(Math.max(CHUNK_LENGTH, size));
      this.used = 0;
      return;
    }
    const doubled = Math.min(Math.max(current.length * 2, FIRST_LENGTH), CHUNK_LENGTH);
    this.current = new Int32Array(Math.max(doubled, used + size));
    this.current.set(current.subarray(0, used));
  }
}
