import { expect, test } from "vitest";
import { GROUP_NUMBERS, hasGroups, listRows, PLACE_NUMBERS } from "./row-lists";
import type { RowGroup } from "./rows";

const group = (firstRow: number, rowCount: number, sites: number): RowGroup => ({
  ...{ place: [0, 0, 0], firstRow, rowCount, sites, cellCount: 0, boxCount: 0 },
  extent: [0, 0, sites * 10, rowCount * 100],
});

test("needs no lists for one group at the corner of the design", () => {
  const placedGroups = Int32Array.of(0, 0, 0, 0, -1);
  const layout = { groups: [group(0, 2, 50)], placedGroups };
  expect(hasGroups(layout)).toBe(false);
  const { numbers, size, rails } = listRows(layout, Uint32Array.of(0, 3, 5));
  expect([...numbers]).toEqual([0, 3, 5]);
  expect([size, rails]).toEqual([[0, 0], 3]);
  expect(hasGroups({ placedGroups: Int32Array.of(0, 0, 1, 0, -1) })).toBe(true);
  expect(hasGroups({ placedGroups: new Int32Array() })).toBe(false);
});

test("lists all places of groups behind the rows", () => {
  const groups = [group(0, 2, 50), group(2, 1, 70)];
  // The second group is in two copies of a macro, and one of them is turned.
  const places = [
    [0, 0, 0, 0, -1],
    [-1000, 400, 3, 1, 0],
    [2000, -300, 0, 1, 1],
  ];
  const layout = { groups, placedGroups: Int32Array.from(places.flat()) };
  const rows = Uint32Array.of(0, 3, 5, 9);
  const lists = listRows(layout, rows, Uint8Array.of(0b10, 0b100, 0));
  const { numbers, starts, listed, corner, size, bits } = lists;
  expect(numbers.subarray(0, 4)).toEqual(rows);
  expect(lists.rails).toBe(4);
  const signed = new Int32Array(numbers.buffer);
  const placeOf = (i: number) => {
    const at = lists.places + i * PLACE_NUMBERS;
    return [...signed.subarray(at, at + PLACE_NUMBERS)];
  };
  expect([0, 1, 2].map(placeOf)).toEqual([
    [0, 0, 0b10 << 8, 0],
    [-1000, 400, 3 | (0b100 << 8), 1],
    [2000, -300, 0, 1],
  ]);
  expect([...numbers.subarray(lists.groups)]).toEqual([0, 2, 50, 2, 1, 70]);
  expect(numbers.length).toBe(lists.groups + groups.length * GROUP_NUMBERS);

  // The square around a point knows the groups that are there.
  const at = (x: number, y: number) => {
    const [column, row] = [(x - corner[0]) >> bits, (y - corner[1]) >> bits];
    const square = row * size[0] + column;
    return [
      ...numbers.subarray(listed + numbers[starts + square], listed + numbers[starts + square + 1]),
    ];
  };
  expect(at(250, 100)).toContain(0);
  expect(at(2300, -250)).toContain(2);
});
