import { BOX_CORNERS } from "./net-pass.wgsl";
import { GLOW, LIGHT } from "./raytracer.wgsl";

/** How a box looks, in the highest bits of its color: brighter, a bit brighter, or as the color says. */
export const Look = { bright: 0, soft: 1, plain: 2 };
export const LOOK_SHIFT = 24;
/** How much of a box shows where something covers it. */
const COVERED_SHARE = 0.8;
/** What is connected to the selection is less bright, and hides less of what covers it. */
const SOFT_GLOW = 0.2;
const SOFT_COVERED_SHARE = 0.5;
/** How dark the edge around them is, so that they stand out from bright colors. */
const EDGE_SHARE = 0.65;
/** Draws boxes brighter than they are, and puts them over an image. */
export const GLOW_WGSL = /* wgsl */ `
${BOX_CORNERS}
${LIGHT}
// Everything here has been multiplied by how much of the image it hides.
@fragment
fn glowMain(point: FacePoint) -> @location(0) vec4f {
  let light = lightOn(point.surface >> 8);
  let look = point.color >> ${LOOK_SHIFT};
  // Cells and nets share the shapes of pins. Those of the selection stay as they are.
  if (look != ${Look.bright} && isHighlighted(point)) { discard; }
  let color = pow(unpack4x8unorm(point.color).zyx * light, vec3f(2.2));
  let bright = brighten(color, light, select(${SOFT_GLOW}, ${GLOW}, look == ${Look.bright}));
  let shown = pow(select(bright, color, look == ${Look.plain}), vec3f(1 / 2.2));
  let isCovered = isBehind(point, fwidth(point.distance));
  let share = select(${SOFT_COVERED_SHARE}, ${COVERED_SHARE}, look == ${Look.bright});
  return select(1.0, share, isCovered) * vec4f(shown, 1);
}

@group(0) @binding(2) var glow: texture_2d<f32>;

// Boxes have one ray per pixel, so smooth their edges. Around them is a dark one.
@fragment
fn showMain(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let pixel = vec2i(position.xy);
  var color = vec4f(0);
  var around = 0.0;
  for (var y = -2; y <= 2; y++) {
    for (var x = -2; x <= 2; x++) {
      let there = textureLoad(glow, pixel + vec2i(x, y), 0);
      color += there * f32(max(2 - abs(x), 0) * max(2 - abs(y), 0)) / 16;
      around += there.w * f32((3 - abs(x)) * (3 - abs(y))) / 81;
    }
  }
  let edge = ${EDGE_SHARE} * min(2 * around, 1);
  return vec4f(color.xyz, color.w + (1 - color.w) * edge);
}
`;
