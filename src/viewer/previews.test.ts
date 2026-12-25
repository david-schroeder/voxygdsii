import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { Previews } from "./previews";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

test("shows the latest after a while, and then not too often", async () => {
  const start = performance.now();
  const shown: [item: number, time: number][] = [];
  const previews = new Previews<number>(async (item) => {
    shown.push([item, performance.now() - start]);
    await sleep(item === 9 ? 100 : 10);
  }, 400);
  for (let i = 0; i < 30; i++) {
    previews.add(i);
    await vi.advanceTimersByTimeAsync(50);
  }
  // Each one that takes 10 ms is followed by a pause of 250 ms.
  expect(shown).toEqual([
    [7, 400],
    [13, 660],
    [18, 920],
    [23, 1180],
    [28, 1440],
  ]);
  shown.length = 0;
  previews.add(9);
  await vi.advanceTimersByTimeAsync(200);
  previews.add(10);
  await vi.advanceTimersByTimeAsync(2000);
  // The longer it takes, the longer the pause.
  expect(shown[0][0]).toBe(9);
  expect(shown[1][0]).toBe(10);
  expect(shown[1][1] - shown[0][1]).toBe(600);
});

test("shows nothing once it has ended", async () => {
  const shown: number[] = [];
  let isDone = false;
  const previews = new Previews<number>(async (item) => {
    shown.push(item);
    await sleep(30);
    isDone = true;
  }, 100);
  previews.add(1);
  await vi.advanceTimersByTimeAsync(110);
  previews.add(2);
  const ended = previews.end().then(() => expect(isDone).toBe(true));
  await vi.advanceTimersByTimeAsync(1000);
  await ended;
  previews.add(3);
  await vi.advanceTimersByTimeAsync(1000);
  expect(shown).toEqual([1]);

  // Designs that load quickly have none at all.
  const other = new Previews<number>(async (item) => void shown.push(item));
  other.add(4);
  await other.end();
  await vi.advanceTimersByTimeAsync(1000);
  expect(shown).toEqual([1]);
});
