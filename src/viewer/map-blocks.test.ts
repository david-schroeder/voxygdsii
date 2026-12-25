import { describe, expect, test } from "vitest";

import type { CoveragePlan } from "./coverage";
import { blockAt, blockFormatOf, blockGridOf, blockParts, keepBlocks } from "./map-blocks";
import { BLOCK_SIDE, BLOCK_SQUARES, BORDER } from "./near-maps.wgsl";

// Starts 140 squares left of the corner of the first site, and 20 above it.
const plan: CoveragePlan = { squareBits: 3, corner: [-140 * 8, 20 * 8], width: 256, height: 128 };

test("blocks count from the corner of the first site", () => {
  expect(blockGridOf(plan)).toEqual({ x: -2, y: 0, columns: 3, rows: 2 });
});

test("blocks have a border, and are cut at the edges of the map", () => {
  const parts = blockParts(plan);
  expect(parts).toHaveLength(6);
  // The first one starts at -244, which is 104 squares before the map does.
  expect(parts[0]).toEqual({ from: [0, 0], to: [104, 24], size: [24, 104] });
  expect(parts[1]).toEqual({ from: [16, 0], to: [0, 24], size: [128, 104] });
  // The next one starts where the one before ends, without its two borders.
  expect(parts[2].from[0]).toBe(16 + BLOCK_SQUARES);
  expect(parts[4].from[1]).toBe(BLOCK_SQUARES - BORDER - 20);
  for (const { from, to, size } of parts) {
    expect(from[0] + size[0]).toBeLessThanOrEqual(plan.width);
    expect(from[1] + size[1]).toBeLessThanOrEqual(plan.height);
    expect(Math.max(to[0] + size[0], to[1] + size[1])).toBeLessThanOrEqual(BLOCK_SIDE);
  }
});

describe.each([true, false])("a map that is kept in the page (compressed: %s)", (isCompressed) => {
  const format = blockFormatOf(isCompressed);
  const grid = { x: -1, y: 4, columns: 2, rows: 2 };
  const size = format.rows * format.bytesPerRow;
  const all = new Uint8Array(4 * size);
  // The second and the last block have something in their second row.
  all[size + format.bytesPerRow + 5] = 7;
  all[3 * size + format.bytesPerRow + 1] = 9;
  const kept = keepBlocks(grid, format, all);

  test("only has blocks where something is covered", () => {
    expect([...kept.places]).toEqual([-1, 0, -1, 1]);
    expect(kept.data.length).toBe(2 * format.rows * format.rowBytes);
  });

  test("finds them by their place", () => {
    const find = (column: number, row: number) => {
      const data = blockAt(kept, format, column, row);
      return data && [...data.entries()].filter(([, v]) => v > 0);
    };
    expect(find(0, 4)).toEqual([[format.rowBytes + 5, 7]]);
    expect(find(0, 5)).toEqual([[format.rowBytes + 1, 9]]);
    for (const [column, row] of [
      [-1, 4],
      [1, 4],
      [0, 6],
      [0, 3],
      [-2, 5],
    ]) {
      expect(find(column, row)).toBeNull();
    }
  });
});
