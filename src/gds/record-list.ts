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
  private readonly full: Int32Array[] = [];

  /** Adds a record. Where every nanosecond counts, use `reserve` instead. */
  append(record: ArrayLike<number>): void {
    const start = this.reserve(record.length);
    // Making room can replace `current`, so it has to come first.
    this.current.set(record, start);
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
  *chunks(): Generator<Int32Array> {
    yield* this.full;
    if (this.used > 0) yield this.current.subarray(0, this.used);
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
