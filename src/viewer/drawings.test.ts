import { expect, test } from "vitest";

import type { Orientation } from "@/gds/parse";
import { turn } from "@/gds/walk";

import { turnBox } from "./drawings";

const ORIENTATIONS = [false, true].flatMap((mirrored) =>
  [0, 1, 2, 3].map((quarterTurns): Orientation => ({ mirrored, quarterTurns })),
);

test.each(ORIENTATIONS)("turns boxes like their corners: %o", (orientation) => {
  const boxes = [0, 0, 0, 0, -3, 5, 20, 7];
  const [ax, ay] = turn(orientation, -3, 5);
  const [bx, by] = turn(orientation, 20, 7);
  const expected = [Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx), Math.max(ay, by)];
  expect(turnBox(orientation, boxes, 4)).toEqual(expected);
});
