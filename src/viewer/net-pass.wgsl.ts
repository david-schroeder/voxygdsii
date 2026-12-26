import { PROJECTION } from "./projection";
import { UNPACK_HIT } from "./raytracer.wgsl";

/** How wide boxes are at least in the image, in CSS pixels. Wires could vanish from afar otherwise. */
const LEAST_WIDTH = 1.5;

/** Finds the faces of boxes in an image, and what is in front of them. */
export const BOX_CORNERS = /* wgsl */ `
${PROJECTION}
@group(0) @binding(0) var<uniform> view: View;
@group(0) @binding(1) var traced: texture_2d<u32>;
${UNPACK_HIT}
@vertex
fn everywhere(@builtin(vertex_index) index: u32) -> @builtin(position) vec4f {
  return vec4f(f32(index & 1) * 4 - 1, f32(index >> 1) * 4 - 1, 0, 1);
}

struct Box {
  @location(0) low: vec2i,
  @location(1) high: vec2i,
  @location(2) heights: vec2f,
  @location(3) layer: u32,
  @location(4) color: u32,
}
struct FacePoint {
  @builtin(position) position: vec4f,
  // As it is without widening the box.
  @location(0) distance: f32,
  // As in the raytracer: the layer and the side of the box.
  @location(1) @interpolate(flat) surface: u32,
  @location(2) @interpolate(flat) color: u32,
}
// The three faces that point to the camera, with two triangles each.
@vertex
fn boxCorner(@builtin(vertex_index) index: u32, box: Box) -> FacePoint {
  let axis = index / 6;
  let corner = array(0u, 1u, 2u, 2u, 1u, 3u)[index % 6];
  let low = pointAt(box.low, box.heights.x);
  let high = pointAt(box.high, box.heights.y);
  var isHigh: vec3<bool>;
  isHigh[axis] = view.position[axis] > (low[axis] + high[axis]) / 2;
  isHigh[(axis + 1) % 3] = (corner & 1) != 0;
  isHigh[(axis + 2) % 3] = (corner & 2) != 0;

  let point = select(low, high, isHigh);
  let distance = dot(point - view.position, view.forward);
  let pixel = max(distance, 0) * 2 * length(view.up) / view.height;
  let missing = max(vec3f(${LEAST_WIDTH} * view.scale * pixel) - (high - low), vec3f(0)) / 2;
  let place = project(point + select(-missing, missing, isHigh));
  // Pixels are filled where their center is, so move what the ray passes there.
  let shift = vec2f(-2, 2) * view.offset / vec2f(view.width, view.height);
  // What is closer has more depth. That keeps far things apart, too.
  let position = vec4f(place.xy + shift * place.z, 1, place.z);
  let side = axis * 2 + select(1u, 0u, isHigh[axis]);
  return FacePoint(position, distance, (side << 8) | (box.layer + 1), box.color);
}

// How much farther than what a ray has hit a face can be without being covered. If that is the same
// layer, or a map of several, the distances are less exact.
const MARGIN = 0.0005;
const WIDE_MARGIN = 0.003;

// Whether the ray through a pixel has hit something in front of a face.
fn isBehind(point: FacePoint, extra: f32) -> bool {
  let hit = textureLoad(traced, vec2i(point.position.xy), 0).x;
  let isSimilar = (hit & IS_PACKED_COLOR) != 0 || (hit & 0xff) == (point.surface & 0xff);
  return point.distance > distanceOf(hit) * (1 + select(MARGIN, WIDE_MARGIN, isSimilar)) + extra;
}

// Whether the image shows something there that is highlighted, even if it only shines through.
fn isHighlighted(point: FacePoint) -> bool {
  let hit = textureLoad(traced, vec2i(point.position.xy), 0).x;
  return (hit & (IS_PACKED_COLOR | IS_NET)) == IS_NET;
}
`;

/** Draws the boxes of a net into what the rays of a frame have hit. */
export const NET_PASS_WGSL = /* wgsl */ `
${BOX_CORNERS}
@fragment
fn copyMain(@builtin(position) position: vec4f) -> @location(0) u32 {
  return textureLoad(traced, vec2i(position.xy), 0).x;
}

@fragment
fn boxMain(point: FacePoint) -> @location(0) u32 {
  let steps = u32(clamp(log2(point.distance) * DISTANCE_STEPS, 0, 65535));
  return (steps << 16) | IS_NET | select(0u, IS_COVERED, isBehind(point, 0)) | point.surface;
}
`;
