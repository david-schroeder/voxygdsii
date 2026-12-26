import { expect, test } from "vitest";

import { DEFAULT_NET_SETTINGS, readNetSettings } from "./net-settings";

test("reads settings for nets that were stored", () => {
  const settings = { ...DEFAULT_NET_SETTINGS, mostGrown: 12, followsClocks: true };
  expect(readNetSettings(JSON.stringify(settings))).toEqual(settings);
});

test("uses the defaults for what is missing or makes no sense", () => {
  for (const stored of [null, "", "null", "5", "{", "[]"]) {
    expect(readNetSettings(stored)).toEqual(DEFAULT_NET_SETTINGS);
  }
  const wrong = { mostShapes: 5, mostConnected: "many", mostGrown: 1e9, endsAtRegisters: "no" };
  expect(readNetSettings(JSON.stringify(wrong))).toEqual(DEFAULT_NET_SETTINGS);
  expect(readNetSettings(JSON.stringify({ ...wrong, mostShapes: 500 })).mostShapes).toBe(500);
});
