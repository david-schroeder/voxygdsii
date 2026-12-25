import { expect, test } from "vitest";

import type { Box } from "./drawings";
import { outlineOf } from "./outline";

const sorted = (list: number[][]) => list.map((numbers) => numbers.join(" ")).sort();

test("a box has four edges and corners", () => {
  const { edges, corners } = outlineOf([[1, 2, 5, 9]]);
  expect(sorted(edges)).toEqual(
    sorted([
      [1, 2, 5, 2],
      [1, 9, 5, 9],
      [1, 2, 1, 9],
      [5, 2, 5, 9],
    ]),
  );
  expect(sorted(corners)).toEqual(
    sorted([
      [1, 2],
      [5, 2],
      [1, 9],
      [5, 9],
    ]),
  );
});

test("boxes that touch have no edges between them", () => {
  // Two that make up one, in both directions.
  for (const boxes of [
    [
      [0, 0, 4, 3],
      [4, 0, 9, 3],
    ],
    [
      [0, 0, 9, 1],
      [0, 1, 9, 3],
    ],
  ] as Box[][]) {
    expect(sorted(outlineOf(boxes).edges)).toEqual(sorted(outlineOf([[0, 0, 9, 3]]).edges));
    expect(outlineOf(boxes).corners).toHaveLength(4);
  }
});

test("follows bends, and keeps boxes apart that only meet at a corner", () => {
  const bend = outlineOf([
    [0, 0, 2, 10],
    [2, 0, 8, 2],
  ]);
  expect(sorted(bend.edges)).toEqual(
    sorted([
      [0, 0, 0, 10],
      [0, 10, 2, 10],
      [2, 2, 2, 10],
      [2, 2, 8, 2],
      [8, 0, 8, 2],
      [0, 0, 8, 0],
    ]),
  );
  expect(bend.corners).toHaveLength(6);
  const cross = outlineOf([
    [0, 0, 2, 2],
    [2, 2, 4, 4],
  ]);
  expect(cross.edges).toHaveLength(8);
  expect(cross.corners).toHaveLength(7);
  // A box in the middle of a side.
  expect(
    outlineOf([
      [0, 0, 2, 9],
      [2, 3, 5, 6],
    ]).edges,
  ).toHaveLength(8);
});
