import { UNPACK_HIT } from "./raytracer.wgsl";

/** How wide the lines around a shape are, and the dark seam next to them, in CSS pixels. */
const LINE_WIDTH = 1.5;
const SEAM_WIDTH = 1.25;

/** Draws the faces and edges of a shape over an image. */
export const HIGHLIGHT_WGSL = /* wgsl */ `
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
  // Index of the shape's layer.
  layer: u32,
  // Close to the camera, in whole numbers. So positions near it are exact in any layout.
  corner: vec2i,
  // Which of the images has what the rays have hit.
  image: u32,
}
@group(0) @binding(0) var<uniform> view: View;
@group(0) @binding(1) var traced: texture_2d_array<u32>;
${UNPACK_HIT}
// A line between two points, or a face. It is upright if the heights differ, and else goes from the
// lower left to the upper right.
struct Part {
  @location(0) start: vec2i,
  @location(1) end: vec2i,
  @location(2) heights: vec2f,
}

// x and y in the image, both from -1 to 1 once they are divided by the distance, which is z.
fn project(point: vec2i, height: f32) -> vec3f {
  let ray = vec3f(vec2f(point - view.corner) / 2, height) - view.position;
  return vec3f(dot(ray, view.right) / dot(view.right, view.right),
               dot(ray, view.up) / dot(view.up, view.up), dot(ray, view.forward));
}

fn distanceAt(pixel: vec2i) -> f32 {
  let size = vec2i(textureDimensions(traced));
  let hit = textureLoad(traced, clamp(pixel, vec2i(0), size - 1), view.image, 0).x;
  return distanceOf(hit);
}

// ---- Faces are lighter where they can be seen.

struct FacePoint {
  @builtin(position) position: vec4f,
  @location(0) distance: f32,
}

@vertex
fn faceCorner(@builtin(vertex_index) index: u32, part: Part) -> FacePoint {
  let side = vec2<bool>((index & 1) != 0, (index & 2) != 0);
  let isUpright = part.heights.x != part.heights.y;
  let point = vec2i(select(part.start.x, part.end.x, side.x),
                    select(part.start.y, part.end.y, select(side.y, side.x, isUpright)));
  let place = project(point, select(part.heights.x, part.heights.y, side.y));
  // With any depth between 0 and 1, the GPU only cuts off what is behind the camera.
  return FacePoint(vec4f(place.xy, place.z / 2, place.z), place.z);
}

const DISTANCE_MARGIN = 0.002;

@fragment
fn faceMain(point: FacePoint) -> @location(0) vec4f {
  let margin = point.distance * DISTANCE_MARGIN + fwidth(point.distance);
  let hit = textureLoad(traced, vec2i(point.position.xy), view.image, 0).x;
  // From far away, rays hit an average of all layers.
  let isLayer = (hit & IS_PACKED_COLOR) != 0 || (hit & 0xff) == view.layer + 1;
  if (hit == 0 || !isLayer || abs(distanceOf(hit) - point.distance) > margin) { discard; }
  return vec4f(1, 1, 1, 0.35);
}

// ---- Edges are always at least as wide as a line, so that small shapes can be found.

struct LinePoint {
  @builtin(position) position: vec4f,
  // Both ends in the image, in pixels.
  @location(0) @interpolate(flat) ends: vec4f,
  // One divided by how far away they are.
  @location(1) @interpolate(flat) nearness: vec2f,
}

@vertex
fn lineCorner(@builtin(vertex_index) index: u32, part: Part) -> LinePoint {
  let a = project(part.start, part.heights.x);
  let b = project(part.end, part.heights.y);
  // Cut off what is outside of the image, because positions there can be too large. The planes are
  // a little outside of it, and in front of the camera.
  let planes = array(vec4f(0, 0, 1, -1e-3), vec4f(1, 0, 1.1, 0), vec4f(-1, 0, 1.1, 0),
                     vec4f(0, 1, 1.1, 0), vec4f(0, -1, 1.1, 0));
  var first = 0.0;
  var last = 1.0;
  for (var i = 0; i < 5; i++) {
    let insideA = dot(planes[i], vec4f(a, 1));
    let insideB = dot(planes[i], vec4f(b, 1));
    if (insideA < 0 && insideB < 0) { return LinePoint(); }
    let share = insideA / (insideA - insideB);
    if (insideA < 0) { first = max(first, share); }
    if (insideB < 0) { last = min(last, share); }
  }
  if (first > last) { return LinePoint(); }
  let size = vec2f(view.width, view.height);
  let begin = mix(a, b, first);
  let end = mix(a, b, last);
  let from2d = (0.5 + vec2f(0.5, -0.5) * begin.xy / begin.z) * size;
  let to2d = (0.5 + vec2f(0.5, -0.5) * end.xy / end.z) * size;

  let length = distance(from2d, to2d);
  let along = select(vec2f(1, 0), (to2d - from2d) / length, length > 1e-3);
  let across = vec2f(-along.y, along.x);
  let reach = (${LINE_WIDTH / 2 + SEAM_WIDTH}) * view.scale + 1;
  let place = select(from2d - along * reach, to2d + along * reach, (index & 1) != 0)
    + across * select(-reach, reach, (index & 2) != 0);
  let position = vec2f(2, -2) * place / size + vec2f(-1, 1);
  return LinePoint(vec4f(position, 0.5, 1), vec4f(from2d, to2d), 1 / vec2f(begin.z, end.z));
}

// How much of a pixel a line covers that is wider by a margin, and whether something hides it.
fn coverLine(point: LinePoint, margin: f32) -> vec2f {
  let start = point.ends.xy;
  let line = point.ends.zw - start;
  let share = clamp(dot(point.position.xy - start, line) / max(dot(line, line), 1e-6), 0, 1);
  let closest = start + share * line;
  let away = distance(point.position.xy, closest);
  let covered = clamp((${LINE_WIDTH / 2} + margin) * view.scale + 0.5 - away, 0, 1);
  // The line is on the edge of the shape, so it is only hidden if something is in front on both sides.
  var farthest = 0.0;
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      farthest = max(farthest, distanceAt(vec2i(floor(closest)) + vec2i(x, y)));
    }
  }
  let depth = 1 / mix(point.nearness.x, point.nearness.y, share);
  return vec2f(covered, select(0.0, 1.0, depth > farthest * (1 + DISTANCE_MARGIN)));
}

// A dark seam makes lines visible on bright colors.
@fragment
fn seamMain(point: LinePoint) -> @location(0) vec4f {
  let cover = coverLine(point, ${SEAM_WIDTH});
  return vec4f(0, 0, 0, 0.6 * cover.x * (1 - cover.y));
}

@fragment
fn lineMain(point: LinePoint) -> @location(0) vec4f {
  let cover = coverLine(point, 0);
  return vec4f(1, 1, 1, cover.x * mix(1, 0.3, cover.y));
}
`;
