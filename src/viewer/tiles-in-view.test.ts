import { PerspectiveCamera, Vector3 } from "three";
import { expect, test } from "vitest";

import { TILE_SIZE, type TileArea } from "./loose-layers";
import { squaresInView, tilesInView, type Eye } from "./tiles-in-view";

const tiles: TileArea = { x: -3, y: -2, columns: 12, rows: 9 };
const heights: [number, number] = [0, 5000];

/** A camera at a place that looks at another one. Lengths are in tiles, except for the height. */
function look(from: [number, number, number], to: [number, number]) {
  const camera = new PerspectiveCamera(45, 1.5, 1, 1e9);
  camera.up.set(0, 0, 1);
  camera.position.set(from[0] * TILE_SIZE, from[1] * TILE_SIZE, from[2]);
  camera.lookAt(to[0] * TILE_SIZE, to[1] * TILE_SIZE, 0);
  camera.updateMatrixWorld();
  const [right, up, backward] = [new Vector3(), new Vector3(), new Vector3()];
  camera.matrixWorld.extractBasis(right, up, backward);
  const half = Math.tan(Math.PI / 8);
  const eye: Eye = {
    position: camera.position.clone(),
    forward: backward.negate(),
    right: right.multiplyScalar(half * 1.5),
    up: up.multiplyScalar(half),
  };
  return eye;
}
const numberOf = (x: number, y: number) => (y - tiles.y) * tiles.columns + x - tiles.x;

test("finds only the tile below a camera that is close to it", () => {
  const eye = look([2.5, 1.49, 40_000], [2.5, 1.5]);
  expect(tilesInView(eye, Infinity, tiles, heights)).toEqual([numberOf(2, 1)]);
  // Too far away for real shapes.
  expect(tilesInView(eye, 20_000, tiles, heights)).toEqual([]);
  // Nothing is behind the camera, or next to the layout.
  expect(
    tilesInView({ ...eye, forward: eye.forward.clone().negate() }, 1e9, tiles, heights),
  ).toEqual([]);
  expect(tilesInView(look([30, 1.49, 40_000], [30, 1.5]), 1e9, tiles, heights)).toEqual([]);
});

test("finds squares of any size within a range of depths", () => {
  const eye = look([2.5, 1.49, 400_000], [2.5, 1.5]);
  const size = TILE_SIZE / 8;
  const area = { x: -24, y: -16, columns: 96, rows: 72 };
  const all = squaresInView(eye, [0, Infinity], area, size, heights);
  expect(all.length).toBeGreaterThan(64);
  expect(all.map(({ depth }) => depth)).toEqual(
    all.map(({ depth }) => depth).sort((a, b) => a - b),
  );
  // The camera looks straight down, so everything is about as far away.
  expect(squaresInView(eye, [0, 390_000], area, size, heights)).toEqual([]);
  expect(squaresInView(eye, [410_000, 1e9], area, size, heights)).toEqual([]);
  expect(squaresInView(eye, [390_000, 410_000], area, size, heights)).toHaveLength(all.length);
});

test("has the tiles that rays pass, the closest first", () => {
  const views: [Eye, number][] = [
    [look([0.5, 0.5, 60_000], [3, 2]), Infinity],
    [look([0.5, 0.5, 60_000], [3, 2]), 4e5],
    [look([4.2, 3.7, 300_000], [4.2, 3.8]), Infinity],
    [look([4.2, 3.7, -200_000], [2, 1]), Infinity],
    [look([-6, 10, 9000], [3, 2]), 1.5e6],
    // Inside the layers.
    [look([1.1, 1.9, 2500], [1.5, 5]), 1e6],
  ];
  for (const [eye, depth] of views) {
    const found = tilesInView(eye, depth, tiles, heights);
    expect(new Set(found).size).toBe(found.length);
    const passed = new Set<number>();
    let nearest: number | null = null;
    let closest = Infinity;
    for (let u = -1; u <= 1; u += 0.05) {
      for (let v = -1; v <= 1; v += 0.05) {
        // Has a depth of 1, like the camera's vectors.
        const ray = eye.forward.clone().addScaledVector(eye.right, u).addScaledVector(eye.up, v);
        for (let k = 0; k <= 60; k++) {
          const at = heights[0] + ((heights[1] - heights[0]) * k) / 60;
          const away = (at - eye.position.z) / ray.z;
          if (!(away > 0 && away <= depth)) continue;
          const [x, y] = [0, 1].map((axis) =>
            Math.floor(
              (eye.position.getComponent(axis) + away * ray.getComponent(axis)) / TILE_SIZE,
            ),
          );
          const isInside =
            x >= tiles.x && y >= tiles.y && x < tiles.x + tiles.columns && y < tiles.y + tiles.rows;
          if (!isInside) continue;
          passed.add(numberOf(x, y));
          if (away < closest) [closest, nearest] = [away, numberOf(x, y)];
        }
      }
    }
    expect(passed.size).toBeGreaterThan(0);
    for (const tile of passed) expect(found).toContain(tile);
    // It may have a few that no ray passes, but not many.
    expect(found.length).toBeLessThanOrEqual(passed.size * 1.5 + 4);
    expect(found.indexOf(nearest!)).toBeLessThan(3);
  }
});
