import type { Vector3 } from "three";

/** What the camera sees, as in `Eye`, but in grid units. */
export interface EyeInUnits {
  position: Vector3;
  right: Vector3;
  up: Vector3;
  forward: Vector3;
}

export const VIEW_BYTES = 96;

/**
 * What draws shapes over an image needs to know about the camera. Positions are whole numbers of half a
 * grid unit, so that they are exact in any layout.
 */
export const PROJECTION = /* wgsl */ `
// Lengths are in grid units, except that whole numbers count in halves.
struct View {
  // From the image center to its right and upper edge, at distance 1.
  right: vec3f,
  width: f32,
  up: vec3f,
  height: f32,
  forward: vec3f,
  // Pixels of the image per CSS pixel.
  scale: f32,
  // The camera, with x and y from the corner below.
  position: vec3f,
  // Index of the selected shape's layer.
  layer: u32,
  // Close to the camera, in whole numbers. So positions near it are exact in any layout.
  corner: vec2i,
  // Which of the images has what the rays have hit.
  image: u32,
  // Where rays pass in each pixel, from its center.
  @align(16) offset: vec2f,
}

// A point as seen from the corner, with a height.
fn pointAt(place: vec2i, height: f32) -> vec3f {
  return vec3f(vec2f(place - view.corner) / 2, height);
}

// x and y in the image, both from -1 to 1 once they are divided by the distance, which is z.
fn project(point: vec3f) -> vec3f {
  let ray = point - view.position;
  return vec3f(dot(ray, view.right) / dot(view.right, view.right),
               dot(ray, view.up) / dot(view.up, view.up), dot(ray, view.forward));
}
`;

/** The WGSL struct `View`. */
export function viewData(
  { position, right, up, forward }: EyeInUnits,
  [width, height]: [number, number],
  { scale = 1, layer = 0, image = 0, offset = [0.5, 0.5] },
): Float32Array<ArrayBuffer> {
  const corner = [position.x, position.y].map((v) => Math.floor(v * 2));
  const data = new Float32Array(VIEW_BYTES / 4);
  data.set([...right, width, ...up, height, ...forward, scale], 0);
  data.set([position.x - corner[0] / 2, position.y - corner[1] / 2, position.z], 12);
  new Int32Array(data.buffer).set([layer, ...corner, image], 15);
  data.set([offset[0] - 0.5, offset[1] - 0.5], 20);
  return data;
}
