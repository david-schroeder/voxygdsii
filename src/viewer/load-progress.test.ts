import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { ProgressReporter, type LoadProgress } from "./load-progress";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

test("progress goes on from step to step, and never back", () => {
  const reports: LoadProgress[] = [];
  const reporter = new ProgressReporter((progress) => reports.push(progress));
  const update = (...args: Parameters<ProgressReporter["update"]>) => {
    vi.advanceTimersByTime(300);
    reporter.update(...args);
  };
  update("read", 0);
  update("read", 0.5);
  // The size of a zipped file is only a guess.
  update("read", 1.7);
  update("sort", 0);
  update("pack", 0.5);
  update("pack", 0.4);
  update("pack", 1);
  update("show", 1);
  const shares = reports.map(({ share }) => share);
  expect(shares).toEqual(shares.toSorted((a, b) => a - b));
  expect(shares[0]).toBe(0);
  expect(shares[3]).toBe(shares[2]);
  expect(shares.at(-1)).toBe(1);
});

test("a step isn't reported more often than anybody can see, but the next one is at once", () => {
  const reports: LoadProgress[] = [];
  const reporter = new ProgressReporter((progress) => reports.push(progress));
  for (let i = 0; i < 100; i++) {
    reporter.update("read", i / 100);
    vi.advanceTimersByTime(10);
  }
  expect(reports.length).toBe(4);
  reporter.update("sort", 0);
  reporter.update("pack", 0);
  expect(reports.slice(4).map(({ step }) => step)).toEqual(["sort", "pack"]);
});
