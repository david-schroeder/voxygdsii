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

/**
 * Finds the tiles that the camera sees up to a depth, and returns their numbers, the closest first.
 * `heights` are the lowest and highest point of the shapes in them.
 */
export function tilesInView(
  { position, forward, right, up }: Eye,
  depth: number,
  { x, y, columns, rows }: TileArea,
  heights: [low: number, high: number],
): number[] {
  // Points that the camera sees are on the inner side of these planes, which go through it.
  const planes = [right, up].flatMap((half) => {
    const share = 1 / half.lengthSq();
    return [1, -1].map((side) => forward.clone().addScaledVector(half, side * share));
  });
  // The corners of what the camera sees, and the camera itself, limit where to look.
  const reach = [0, 1].map((axis) => {
    const at = position.getComponent(axis);
    if (depth === Infinity) return [-Infinity, Infinity];
    const middle = at + depth * forward.getComponent(axis);
    const size = depth * (Math.abs(right.getComponent(axis)) + Math.abs(up.getComponent(axis)));
    return [Math.min(at, middle - size), Math.max(at, middle + size)];
  });
  const range = ([low, high]: number[], first: number, count: number) => [
    Math.max(Math.floor(low / TILE_SIZE) - first, 0),
    Math.min(Math.floor(high / TILE_SIZE) - first, count - 1),
  ];
  const [firstColumn, lastColumn] = range(reach[0], x, columns);
  const [firstRow, lastRow] = range(reach[1], y, rows);

  const half = TILE_SIZE / 2;
  const halfHeight = (heights[1] - heights[0]) / 2;
  const toZ = heights[0] + halfHeight - position.z;
  const found: { tile: number; depth: number }[] = [];
  for (let row = firstRow; row <= lastRow; row++) {
    const toY = (y + row) * TILE_SIZE + half - position.y;
    for (let column = firstColumn; column <= lastColumn; column++) {
      const toX = (x + column) * TILE_SIZE + half - position.x;
      // How far a box reaches in the direction of a plane, and to the other side.
      const reachOf = (plane: Vector3, side: number) =>
        plane.x * toX +
        plane.y * toY +
        plane.z * toZ +
        side * ((Math.abs(plane.x) + Math.abs(plane.y)) * half + Math.abs(plane.z) * halfHeight);
      if (reachOf(forward, 1) < 0 || planes.some((plane) => reachOf(plane, 1) < 0)) continue;
      const nearest = reachOf(forward, -1);
      if (nearest <= depth) found.push({ tile: row * columns + column, depth: nearest });
    }
  }
  return found.sort((a, b) => a.depth - b.depth).map(({ tile }) => tile);
}
