import { expect, test } from "vitest";

import { textAt, TextTable } from "./text-table";

const encoder = new TextEncoder();
const add = (table: TextTable, text: string) => {
  const bytes = encoder.encode(`--${text}--`);
  return table.indexOf(bytes, 2, bytes.length - 2);
};

test("gives equal texts the same number", () => {
  const table = new TextTable();
  const texts = ["VDD", "VSS", "VDD", "VDD", "", "clk", "VSS", ""];
  expect(texts.map((text) => add(table, text))).toEqual([0, 1, 0, 0, 2, 3, 1, 2]);
  expect([0, 1, 2, 3].map((i) => table.get(i))).toEqual(["VDD", "VSS", "", "clk"]);
});

test("leaves out the zero that pads a text", () => {
  const table = new TextTable();
  expect([add(table, "abc\0"), add(table, "abc"), add(table, "ab")]).toEqual([0, 0, 1]);
  expect(table.get(0)).toBe("abc");
});

test("keeps many texts apart, also in a copy", () => {
  const table = new TextTable();
  const texts = Array.from({ length: 20_000 }, (_, i) => `u_core.data_é[${i}]`);
  for (let round = 0; round < 2; round++) {
    expect(texts.every((text, i) => add(table, text) === i)).toBe(true);
  }
  const copy = table.texts;
  expect(copy.starts).toHaveLength(texts.length + 1);
  expect(copy.bytes).toHaveLength(copy.starts[texts.length]);
  expect(texts.every((text, i) => textAt(copy, i) === text)).toBe(true);
});
