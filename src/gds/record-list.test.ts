import { expect, test } from "vitest";

import { RecordList } from "./record-list";

test("keeps records of any size whole and in order", () => {
  const list = new RecordList();
  let expected = 0;
  for (let i = 0; i < 40_000; i++) {
    // Mostly small ones, and some that are longer than a chunk.
    const size = i % 9_000 === 8_999 ? 100_000 : 1 + (i % 11);
    const start = list.reserve(1 + size);
    list.current[start] = size;
    list.current.fill(i, start + 1, start + 1 + size);
    expected += 1 + size;
  }
  expect(list.length).toBe(expected);
  let record = 0;
  let length = 0;
  for (const chunk of list.chunks()) {
    length += chunk.length;
    for (let i = 0; i < chunk.length; i += 1 + chunk[i]) {
      const numbers = chunk.subarray(i + 1, i + 1 + chunk[i]);
      expect([numbers[0], numbers[numbers.length - 1]]).toEqual([record, record]);
      record++;
    }
  }
  expect([record, length]).toEqual([40_000, expected]);
});

test("adds other lists in order, and copies the short ones", () => {
  const numbersIn = (list: RecordList) => [...list.chunks()].flatMap((chunk) => [...chunk]);
  const listOf = (first: number, count: number) => {
    const list = new RecordList();
    for (let i = first; i < first + count; i++) list.append([i, i * 2]);
    return list;
  };
  const list = new RecordList();
  const expected: number[] = [];
  for (const count of [3, 0, 5, 20_000, 1, 60_000, 2, 2]) {
    const first = expected.length / 2;
    const other = RecordList.from(listOf(first, count).trimmed());
    expect(other).toHaveLength(count * 2);
    list.appendList(other);
    for (let i = first; i < first + count; i++) expected.push(i, i * 2);
  }
  list.append([7, 8]);
  expect(list).toHaveLength(expected.length + 2);
  expect(numbersIn(list)).toEqual([...expected, 7, 8]);
  // 3 and 5 records, 20,000, 1 record, 60,000 in three chunks, and the rest.
  expect([...list.chunks()].length).toBeLessThanOrEqual(7);
});

test("adds records that need more room than there is", () => {
  const list = new RecordList();
  for (let i = 0; i < 20; i++) list.append([i, i, i]);
  expect([...list.chunks()].flatMap((chunk) => [...chunk])).toEqual(
    Array.from({ length: 60 }, (_, i) => Math.floor(i / 3)),
  );
});
