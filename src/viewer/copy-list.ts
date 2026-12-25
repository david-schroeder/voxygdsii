import type { GdsCell } from "@/gds/parse";
import { RecordList } from "@/gds/record-list";
import { combine, turn, type PlacedCell } from "@/gds/walk";

import { NumberList } from "./loose-layers";
import { packOrientation, unpackOrientation } from "./macros";

/** Numbers per copy. The first COPY_NUMBERS are those that `Macro.copies` has. */
const NUMBERS = 5;

/**
 * The copies of macros in a design, or in another macro. It has those at any depth, so nothing has
 * to go through several levels to find one. Positions are those of the macros' cells.
 */
export class CopyList {
  private readonly numbers = new NumberList();
  private groupCount = 0;

  get count(): number {
    return this.numbers.length / NUMBERS;
  }

  /** x, y, the packed orientation, the index of the macro and the group of a copy. */
  at(index: number): Int32Array {
    return this.numbers.values.subarray(index * NUMBERS, (index + 1) * NUMBERS);
  }

  macroOf(index: number): number {
    return this.numbers.values[index * NUMBERS + 3];
  }

  /** The same for copies that come from the same place of the same cell. */
  groupOf(index: number): number {
    return this.numbers.values[index * NUMBERS + 4];
  }

  /** Adds copies of a macro, and with each of them, a group with the copies inside of it. */
  add(macro: number, { places, ...orientation }: PlacedCell, inside: CopyList): void {
    const own = [0, 0, packOrientation(orientation), macro];
    for (let i = 0; i < inside.count; i++) {
      const [x, y, bits, inner] = inside.at(i);
      const turned = combine(orientation, unpackOrientation(bits));
      own.push(...turn(orientation, x, y), packOrientation(turned), inner);
    }
    for (const list of places) {
      for (let i = 0; i < list.length; i += 2) {
        for (let k = 0; k < own.length; k += 4) {
          this.numbers.push(list[i] + own[k]);
          this.numbers.push(list[i + 1] + own[k + 1]);
          this.numbers.push(own[k + 2]);
          this.numbers.push(own[k + 3]);
          this.numbers.push(this.groupCount);
        }
        this.groupCount++;
      }
    }
  }

  /** Splits the list into the copies with the given numbers, and all others. */
  split(numbers: ReadonlySet<number>): { chosen: CopyList; others: CopyList } {
    const [chosen, others] = [new CopyList(), new CopyList()];
    for (let i = 0; i < this.count; i++) {
      const list = numbers.has(i) ? chosen : others;
      for (const number of this.at(i)) list.numbers.push(number);
    }
    chosen.groupCount = others.groupCount = this.groupCount;
    return { chosen, others };
  }

  /** Lists the places of each macro like those of cells. */
  placesOf(macros: { name: string; cell: GdsCell | null }[]): PlacedCell[][] {
    const lists = macros.map((): RecordList[] => []);
    for (let i = 0; i < this.count; i++) {
      const [x, y, bits, macro] = this.at(i);
      const at = (lists[macro][bits] ??= new RecordList()).reserve(2);
      const { current } = lists[macro][bits];
      current[at] = x;
      current[at + 1] = y;
    }
    return macros.map(({ name, cell }, macro) =>
      lists[macro].flatMap((list, bits) => ({
        ...{ name, cell, ...unpackOrientation(bits) },
        ...{ count: list.length / 2, places: [...list.chunks()] },
      })),
    );
  }
}
