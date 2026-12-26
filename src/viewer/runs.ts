import type { Box } from "./drawings";
import type { Repeat } from "./loose-layers";

/** How the shapes of a run repeat, and the axis that they do it along. */
export type Pattern = Repeat & { along: 0 | 1 };

/** How many shapes a run has, given what they cover together. */
export function countOf(whole: Box, { along, length, step }: Pattern): number {
  return Math.floor((whole[along + 2] - whole[along] - length) / step) + 1;
}

/** What some shapes of a run cover, given by their numbers. */
export function stretchOf(
  whole: Box,
  { along, length, step }: Pattern,
  first: number,
  last: number,
): Box {
  const box: Box = [...whole];
  box[along + 2] = whole[along] + last * step + length;
  box[along] = whole[along] + first * step;
  return box;
}

/** Which shapes of a run touch a box, from the first to the last. */
export function touchedOf(
  whole: Box,
  pattern: Pattern,
  box: Box,
  isBeside: boolean,
): [first: number, last: number] | null {
  const { along, length, step } = pattern;
  const across = 1 - along;
  const shared =
    Math.min(whole[across + 2], box[across + 2]) - Math.max(whole[across], box[across]);
  if (shared < 0 || (shared === 0 && !isBeside)) return null;
  // Shapes that only share a corner don't touch, so the ends only count beside the run.
  const margin = isBeside && shared > 0 ? 0 : 0.5;
  const start = whole[along];
  const first = Math.max(Math.ceil((box[along] - length - start + margin) / step), 0);
  const last = Math.min(
    Math.floor((box[along + 2] - start - margin) / step),
    countOf(whole, pattern) - 1,
  );
  return first <= last ? [first, last] : null;
}
