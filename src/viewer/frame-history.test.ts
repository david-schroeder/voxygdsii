import { expect, test } from "vitest";

import { FrameHistory, REMEMBERED_FRAMES } from "./frame-history";

test("only counts the time between frames that follow each other", () => {
  const history = new FrameHistory();
  expect(history.rate).toBeNull();
  history.start(1000);
  expect(history.rate).toBeNull();
  for (const now of [1010, 1020]) history.start(now);
  expect(history.rate).toBe(100);
  history.pause();
  for (const now of [9000, 9010]) history.start(now);
  expect(history.rate).toBe(100);
});

test("remembers the latest frames, and averages fewer of them", () => {
  const history = new FrameHistory();
  expect(history.average).toBeNull();
  for (let i = 0; i < REMEMBERED_FRAMES; i++)
    history.add({ maps: 0, trace: 100, shade: 100, show: 100 });
  for (let i = 0; i < 30; i++) history.add({ maps: 1, trace: i % 2 ? 3 : 5, shade: 2, show: 1 });
  expect(history.frames).toHaveLength(REMEMBERED_FRAMES);
  expect(history.average).toEqual({ maps: 1, trace: 4, shade: 2, show: 1 });
  history.clear();
  expect(history.frames).toEqual([]);
});
