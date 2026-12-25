/** Many texts as plain bytes, because millions of strings would take several times the memory. */
export interface Texts {
  bytes: Uint8Array<ArrayBuffer>;
  /** Where each text starts, and one more for where the last one ends. */
  starts: Uint32Array<ArrayBuffer>;
}

const decoder = new TextDecoder();

export function textAt({ bytes, starts }: Texts, index: number): string {
  return decoder.decode(bytes.subarray(starts[index], starts[index + 1]));
}

/** Numbers different texts, from 0 on. */
export class TextTable {
  count = 0;
  private bytes = new Uint8Array(1024);
  private starts = new Uint32Array(64);
  /** A hash table with the number of each text plus 1. Its size is a power of two. */
  private slots = new Uint32Array(128);
  private latest = 0;

  /** The number of the text between two places. Texts can be padded with a zero. */
  indexOf(source: Uint8Array, start: number, end: number): number {
    let last = end;
    while (last > start && source[last - 1] === 0) last--;
    // The same one often comes several times in a row.
    if (this.count > 0 && this.isEqual(this.latest, source, start, last)) return this.latest;
    let slot = this.slotOf(source, start, last);
    for (; this.slots[slot] > 0; slot = (slot + 1) % this.slots.length) {
      const index = this.slots[slot] - 1;
      if (this.isEqual(index, source, start, last)) return (this.latest = index);
    }
    this.latest = this.count++;
    this.slots[slot] = this.count;
    this.append(source.subarray(start, last));
    if (this.count * 2 > this.slots.length) this.growSlots();
    return this.latest;
  }

  get(index: number): string {
    const { bytes, starts } = this;
    return textAt({ bytes, starts }, index);
  }

  /** A copy that takes as little memory as possible. */
  get texts(): Texts {
    const { count, starts, bytes } = this;
    return { bytes: bytes.slice(0, starts[count]), starts: starts.slice(0, count + 1) };
  }

  private append(text: Uint8Array): void {
    const start = this.starts[this.count - 1];
    const end = start + text.length;
    if (end > this.bytes.length) {
      const larger = new Uint8Array(end * 2);
      larger.set(this.bytes);
      this.bytes = larger;
    }
    if (this.count === this.starts.length) {
      const larger = new Uint32Array(this.count * 2);
      larger.set(this.starts);
      this.starts = larger;
    }
    this.bytes.set(text, start);
    this.starts[this.count] = end;
  }

  private growSlots(): void {
    this.slots = new Uint32Array(this.slots.length * 2);
    for (let index = 0; index < this.count; index++) {
      let slot = this.slotOf(this.bytes, this.starts[index], this.starts[index + 1]);
      while (this.slots[slot] > 0) slot = (slot + 1) % this.slots.length;
      this.slots[slot] = index + 1;
    }
  }

  /** Where to start looking for a text. */
  private slotOf(source: Uint8Array, start: number, end: number): number {
    let hash = end - start;
    for (let i = start; i < end; i++) hash = (Math.imul(hash, 31) + source[i]) | 0;
    // Names often only differ in the last digits, so spread them.
    return (Math.imul(hash, 0x9e3779b1) >>> 7) & (this.slots.length - 1);
  }

  private isEqual(index: number, source: Uint8Array, start: number, end: number): boolean {
    const { bytes, starts } = this;
    const first = starts[index];
    if (starts[index + 1] - first !== end - start) return false;
    for (let i = start; i < end; i++) if (bytes[first + i - start] !== source[i]) return false;
    return true;
  }
}
