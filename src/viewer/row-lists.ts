import type { Layout } from "./layout";
import { COPY_NUMBERS } from "./macros";
import { countRows, GroupMap, PLACED_NUMBERS } from "./rows";

/** Numbers for each group of rows, and for each place of one. The shader has the same. */
export const GROUP_NUMBERS = 3;
export const PLACE_NUMBERS = 4;

/** Squares list groups that are this close, so that rounding can't make a ray miss one. */
const MARGIN = 64;

/** Where rays find groups of rows. The end of the shader's struct `Block` has the same. */
export interface RowLists {
  /** What the buffer has: `StoredLayout.rows`, maybe the rails of large nets, and then these lists. */
  numbers: Uint32Array<ArrayBuffer>;
  /** Where the grid of squares starts that finds them, from the corner of the design. */
  corner: [x: number, y: number];
  size: [columns: number, rows: number];
  /** The squares are 2 ** bits units wide. */
  bits: number;
  /** Where the list of each square starts, followed by all of these lists. */
  starts: number;
  listed: number;
  /**
   * PLACE_NUMBERS for each: x, y and the orientation as in `Layout.placedGroups`, and the group. From bit 8
   * of the orientation on, there is a bit for each number that stands for the highlighted net there.
   */
  places: number;
  /** GROUP_NUMBERS for each: its first row, how many it has and how many sites. */
  groups: number;
  /** Where the lists of rails start, see `NetMarks.rows`. */
  rails: number;
}

/** Whether there is more to find than one group that starts at the corner of the design. */
export function hasGroups({ placedGroups }: Pick<Layout, "placedGroups">): boolean {
  return (
    placedGroups.length > PLACED_NUMBERS || placedGroups.some((v, i) => v !== [0, 0, 0, 0, -1][i])
  );
}

/** Lists the groups behind the rows. `masks` are those of the highlighted net, as in `NetMarks`. */
export function listRows(
  layout: Pick<Layout, "groups" | "placedGroups">,
  rows: Uint32Array,
  masks: Uint8Array | null = null,
): RowLists {
  const { groups, placedGroups } = layout;
  const rails = countRows(groups) + 1;
  if (!hasGroups(layout)) {
    const none = { starts: 0, listed: 0, places: 0, groups: 0 };
    return { numbers: rows.slice(), corner: [0, 0], size: [0, 0], bits: 0, ...none, rails };
  }
  const { map } = new GroupMap(groups, placedGroups, MARGIN);
  const count = placedGroups.length / PLACED_NUMBERS;
  const starts = rows.length;
  const listed = starts + map.starts.length;
  const places = listed + map.listed.length;
  const firstGroup = places + count * PLACE_NUMBERS;
  const numbers = new Uint32Array(firstGroup + groups.length * GROUP_NUMBERS);
  numbers.set(rows);
  numbers.set(map.starts, starts);
  numbers.set(map.listed, listed);
  const signed = new Int32Array(numbers.buffer);
  for (let i = 0; i < count; i++) {
    const at = i * PLACED_NUMBERS;
    const [x, y, orientation] = placedGroups.subarray(at, at + COPY_NUMBERS);
    const [group, copy] = placedGroups.subarray(at + COPY_NUMBERS, at + PLACED_NUMBERS);
    const mask = masks?.[copy + 1] ?? 0;
    signed.set([x, y, orientation | (mask << 8), group], places + i * PLACE_NUMBERS);
  }
  for (const [i, { firstRow, rowCount, sites }] of groups.entries()) {
    numbers.set([firstRow, rowCount, sites], firstGroup + i * GROUP_NUMBERS);
  }
  return {
    ...{ numbers, corner: [map.x, map.y], size: [map.columns, map.rows], bits: map.bits },
    ...{ starts, listed, places, groups: firstGroup, rails },
  };
}
