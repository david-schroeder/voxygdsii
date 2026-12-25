import { expect, test } from "vitest";

import { formatBytes, formatExactLength, formatLength, formatTime } from "./format";

test("formats bytes, times and lengths with a unit that fits", () => {
  const bytes = [0, 4, 80, 99_949, 99_951, 47.8e6, 999.94e6, 999.96e6, 12.3e9];
  expect(bytes.map(formatBytes)).toEqual([
    ...["0", "0.1 kB", "0.1 kB", "99.9 kB", "0.1 MB", "47.8 MB", "999.9 MB", "1.00 GB", "12.30 GB"],
  ]);
  const times = [0.04, 7.16, 99.94, 99.96, 999.4, 999.6, 2340];
  expect(times.map(formatTime)).toEqual([
    ...["0.0 ms", "7.2 ms", "99.9 ms", "100 ms", "999 ms", "1.0 s", "2.3 s"],
  ]);
  const lengths = [54, 9994, 9996, 999_940, 999_960, 12.3e6];
  expect(lengths.map(formatLength)).toEqual([
    ...["0.05 µm", "9.99 µm", "10.0 µm", "999.9 µm", "1.00 mm", "12.3 mm"],
  ]);
});

test("doesn't round the lengths of single shapes", () => {
  const lengths = [18, 0.25, 999.75, 1000, 14040.25, -270, -1296];
  expect(lengths.map(formatExactLength)).toEqual([
    ...["18 nm", "0.25 nm", "999.75 nm", "1 µm", "14.04025 µm", "-270 nm", "-1.296 µm"],
  ]);
});
