import type { Vector3 } from "three";

import { TILE_SIZE, type TileArea } from "./loose-layers";

/** What a camera sees. Lengths are in grid units, from the corner of the first site. */
export interface Eye {
  position: Vector3;
  /** Has the length 1, like the depth that goes with it. */
  forward: Vector3;
  /** From the center of the image to its right and upper edge, at a depth of 1. */
  right: Vector3;
  up: Vector3;
}

/** The lowest and highest point of some shapes. */
export type Heights = [low: number, high: number];

/** A square that the camera sees. */
export interface SeenSquare {
  /** They count row by row. */
  number: number;
  /** Of its closest point. */
  depth: number;
}

/**
 * Finds the tiles that the camera sees up to a depth, and returns their numbers, the closest first.
 * `heights` are those of the shapes in them.
 */
export function tilesInView(eye: Eye, depth: number, area: TileArea, heights: Heights): number[] {
  return squaresInView(eye, [0, depth], area, TILE_SIZE, heights).map(({ number }) => number);
}

/** Finds the squares of a grid that the camera sees within a range of depths, the closest first. */
export function squaresInView(
  { position, forward, right, up }: Eye,
  [least, most]: [least: number, most: number],
  { x, y, columns, rows }: TileArea,
  size: number,
  heights: Heights,
): SeenSquare[] {
  // Points that the camera sees are on the inner side of these planes, which go through it.
  const planes = [right, up].flatMap((half) => {
    const share = 1 / half.lengthSq();
    return [1, -1].map((side) => forward.clone().addScaledVector(half, side * share));
  });
  // The corners of what the camera sees, and the camera itself, limit where to look.
  const reach = [0, 1].map((axis) => {
    const at = position.getComponent(axis);
    if (most === Infinity) return [-Infinity, Infinity];
    const middle = at + most * forward.getComponent(axis);
    const side = most * (Math.abs(right.getComponent(axis)) + Math.abs(up.getComponent(axis)));
    return [Math.min(at, middle - side), Math.max(at, middle + side)];
  });
  const range = ([low, high]: number[], first: number, count: number) => [
    Math.max(Math.floor(low / size) - first, 0),
    Math.min(Math.floor(high / size) - first, count - 1),
  ];
  const [firstColumn, lastColumn] = range(reach[0], x, columns);
  const [firstRow, lastRow] = range(reach[1], y, rows);

  const half = size / 2;
  const halfHeight = (heights[1] - heights[0]) / 2;
  const toZ = heights[0] + halfHeight - position.z;
  // How far a box reaches in the direction of a plane, from its center.
  const extentOf = (plane: Vector3) =>
    (Math.abs(plane.x) + Math.abs(plane.y)) * half + Math.abs(plane.z) * halfHeight;
  const extents = planes.map(extentOf);
  const thickness = extentOf(forward);
  const found: SeenSquare[] = [];
  for (let row = firstRow; row <= lastRow; row++) {
    const toY = (y + row) * size + half - position.y;
    for (let column = firstColumn; column <= lastColumn; column++) {
      const toX = (x + column) * size + half - position.x;
      const middle = forward.x * toX + forward.y * toY + forward.z * toZ;
      if (middle - thickness > most || middle + thickness < least) continue;
      const isOutside = planes.some(
        (plane, i) => plane.x * toX + plane.y * toY + plane.z * toZ + extents[i] < 0,
      );
      if (!isOutside) found.push({ number: row * columns + column, depth: middle - thickness });
    }
  }
  return found.sort((a, b) => a.depth - b.depth);
}
