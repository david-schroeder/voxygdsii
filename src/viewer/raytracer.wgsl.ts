import { GROUP_SIZE } from "./cell-library";

/** The raytracer's shaders. `CellLibrary` and `CellRows` describe the data they read. */
export const RAYTRACER_WGSL = /* wgsl */ `
// Extra rays for pixels on an edge, to smooth it. Every pixel gets one ray, and these
// come on top. The pipeline can set it to 0.
override EDGE_RAYS = 4u;

// Lengths are in grid units. x and y start at the corner of a site near the camera, so
// that 32-bit numbers are precise enough wherever the camera is in a large layout.
struct Camera {
  position: vec3f,
  width: f32,
  // From the image center to its right and upper edge, at distance 1.
  right: vec3f,
  height: f32,
  up: vec3f,
  // The site and row where x and y start.
  site: f32,
  forward: vec3f,
  row: f32,
}

// The rows as a whole. Shapes reach out of their row or cell by up to the overhang.
struct Block {
  overhang: vec2f,
  siteWidth: f32,
  rowHeight: f32,
  bottom: f32,
  top: f32,
  // Length of the longest row.
  sites: f32,
}

struct Layer { bottom: f32, top: f32, color: u32 }
struct Cell {
  // Lower left corner of the shapes, from the corner of the cell's space in its row.
  offset: vec2f,
  size: vec2f,
  // Width of the cell's space.
  width: f32,
  bottom: f32,
  top: f32,
  runs: u32,
}
struct Run { layerAndCount: u32, first: u32 }

@group(0) @binding(0) var<uniform> camera: Camera;
@group(1) @binding(0) var<storage, read> layers: array<Layer>;
@group(1) @binding(1) var<storage, read> cells: array<Cell>;
@group(1) @binding(2) var<storage, read> runs: array<Run>;
@group(1) @binding(3) var<storage, read> rects: array<vec2u>;
@group(1) @binding(4) var<uniform> block: Block;
@group(1) @binding(5) var<storage, read> rows: array<u32>;
@group(1) @binding(6) var<storage, read> placed: array<u32>;

struct Ray { origin: vec3f, direction: vec3f, inverse: vec3f }

// A stretch of a ray. It is empty if near > far.
struct Span { near: f32, far: f32 }

struct Hit { distance: f32, layer: u32, rect: u32 }

// The closest surface found so far. See surfaceOf for what the number means.
struct Nearest { distance: f32, surface: u32 }

const NOTHING = 0xffffffffu;

// Stretches spans by more than the rounding error. Without it, a few rays slip
// through the seam between two touching boxes and hit whatever is behind them.
const SEAL = 1.000002;

fn rayThrough(pixel: vec2f) -> Ray {
  let x = 2 * pixel.x / camera.width - 1;
  let y = 1 - 2 * pixel.y / camera.height;
  var direction = camera.forward + x * camera.right + y * camera.up;
  // Keeps the inverse finite for rays that run along an axis.
  direction = select(direction, vec3f(1e-7), abs(direction) < vec3f(1e-7));
  return Ray(camera.position, direction, 1 / direction);
}

fn corner(packed: u32) -> vec2f {
  return vec2f(f32(packed & 0xffff), f32(packed >> 16));
}

// The part of the span between two planes across an axis.
fn clipToAxis(ray: Ray, axis: u32, low: f32, high: f32, span: Span) -> Span {
  let a = (low - ray.origin[axis]) * ray.inverse[axis];
  let b = (high - ray.origin[axis]) * ray.inverse[axis];
  return Span(max(span.near, min(a, b)), min(span.far, max(a, b) * SEAL));
}

fn clipToHeights(ray: Ray, bottom: f32, top: f32, span: Span) -> Span {
  return clipToAxis(ray, 2, bottom, top, span);
}

// The part of the span within a rectangle, seen from above.
fn clipToRect(ray: Ray, low: vec2f, high: vec2f, span: Span) -> Span {
  let a = (low - ray.origin.xy) * ray.inverse.xy;
  let b = (high - ray.origin.xy) * ray.inverse.xy;
  let near = min(a, b);
  let far = max(a, b);
  return Span(max(span.near, max(near.x, near.y)), min(span.far, min(far.x, far.y) * SEAL));
}

// Clips the span to the box around the whole cell.
fn intersectBounds(ray: Ray, cell: Cell, span: Span) -> Span {
  return clipToRect(ray, vec2f(0), cell.size, clipToHeights(ray, cell.bottom, cell.top, span));
}

// Finds the closest shape of a cell that the ray hits within the span.
fn intersectCell(ray: Ray, cell: Cell, bounds: Span) -> Hit {
  var hit = Hit(bounds.far, NOTHING, 0);
  let firstRun = cell.runs & 0xffffff;
  let runCount = cell.runs >> 24;

  for (var i = 0u; i < runCount; i++) {
    // Visit the layers in the order the ray passes them.
    let run = runs[firstRun + select(i, runCount - 1 - i, ray.direction.z < 0)];
    let layer = run.layerAndCount & 0xff;
    let count = run.layerAndCount >> 8;
    let slab = clipToHeights(ray, layers[layer].bottom, layers[layer].top,
                             Span(bounds.near, hit.distance));
    if (slab.near > slab.far) { continue; }

    if (count <= ${GROUP_SIZE}) {
      intersectRects(ray, run.first, count, layer, slab, &hit);
      continue;
    }
    let groupCount = (count + ${GROUP_SIZE - 1}) / ${GROUP_SIZE};
    for (var j = 0u; j < groupCount; j++) {
      let box = rects[run.first + j];
      let part = clipToRect(ray, corner(box.x), corner(box.y),
                            Span(slab.near, min(slab.far, hit.distance)));
      if (part.near > part.far) { continue; }
      let first = j * ${GROUP_SIZE};
      intersectRects(ray, run.first + groupCount + first, min(count - first, ${GROUP_SIZE}),
                     layer, slab, &hit);
    }
  }
  return hit;
}

// Tests the rectangles of one layer, extruded to the heights that the slab covers.
fn intersectRects(ray: Ray, first: u32, count: u32, layer: u32, slab: Span,
                  hit: ptr<function, Hit>) {
  for (var i = first; i < first + count; i++) {
    let rect = rects[i];
    let span = clipToRect(ray, corner(rect.x), corner(rect.y), slab);
    // A span that starts at 0 means the camera is inside the shape. Look through it.
    if (span.near <= span.far && span.near < (*hit).distance && span.near > 0) {
      *hit = Hit(span.near, layer, i);
    }
  }
}

// What a pixel shows: 0 for the background, otherwise the layer + 1 and the side of
// the box in bits 8 and up. The sides are +x, -x, +y, -y, +z, -z. The ray is the one
// seen from the cell, which may be mirrored, and the direction is the original one.
fn surfaceOf(ray: Ray, hit: Hit, direction: vec3f) -> u32 {
  let rect = rects[hit.rect];
  let low = vec3f(corner(rect.x), layers[hit.layer].bottom);
  let high = vec3f(corner(rect.y), layers[hit.layer].top);
  // The ray enters the box through the side it reaches last.
  let near = min((low - ray.origin) * ray.inverse, (high - ray.origin) * ray.inverse);
  var axis = select(0u, 1u, near.y > near.x);
  axis = select(axis, 2u, near.z > near[axis]);
  let side = axis * 2 + select(0u, 1u, direction[axis] > 0);
  return (hit.layer + 1) | (side << 8);
}

// The ray as seen from a placed cell, whose space starts at the given corner.
fn toCell(ray: Ray, cell: Cell, space: vec2f, flip: vec2<bool>) -> Ray {
  let position = ray.origin.xy - space;
  let size = vec2f(cell.width, block.rowHeight);
  let origin = select(position, size - position, flip) - cell.offset;
  let sign = select(vec2f(1), vec2f(-1), flip);
  return Ray(vec3f(origin, ray.origin.z), ray.direction * vec3f(sign, 1),
             ray.inverse * vec3f(sign, 1));
}

fn startOf(index: u32) -> f32 {
  return (f32(placed[index] >> 14) - camera.site) * block.siteWidth;
}

fn startOfRow(row: i32) -> f32 {
  return (f32(row) - camera.row) * block.rowHeight;
}

// Finds the last cell from first to end that starts at or before x, or else the first one.
fn findCell(first: u32, end: u32, x: f32) -> u32 {
  var found = first;
  var count = end - first;
  while (count > 1) {
    let half = count / 2;
    let goRight = startOf(found + half) <= x;
    found = select(found, found + half, goRight);
    count = select(half, count - half, goRight);
  }
  return found;
}

fn intersectPlaced(ray: Ray, index: u32, y: f32, span: Span, nearest: ptr<function, Nearest>) {
  let bits = placed[index];
  let cell = cells[(bits >> 2) & 0xfff];
  let flip = vec2<bool>((bits & 1) != 0, (bits & 2) != 0);
  let local = toCell(ray, cell, vec2f(startOf(index), y), flip);
  let bounds = intersectBounds(local, cell, span);
  if (bounds.near > bounds.far) { return; }
  let hit = intersectCell(local, cell, bounds);
  if (hit.layer == NOTHING) { return; }
  *nearest = Nearest(hit.distance, surfaceOf(local, hit, ray.direction));
}

// Visits the cells of a row that the span passes, closest first.
fn intersectRow(ray: Ray, row: i32, span: Span, nearest: ptr<function, Nearest>) {
  let first = rows[row];
  let end = rows[row + 1];
  if (first == end) { return; }
  let y = startOfRow(row);
  let toRight = ray.direction.x > 0;
  let margin = select(block.overhang.x, -block.overhang.x, toRight);
  var i = findCell(first, end, ray.origin.x + span.near * ray.direction.x + margin);

  loop {
    let far = min(span.far, (*nearest).distance);
    intersectPlaced(ray, i, y, Span(span.near, far), nearest);

    // Go on until the next cell is behind the end of the span or the closest hit.
    let reach = ray.origin.x + min(far, (*nearest).distance) * ray.direction.x;
    if (toRight) {
      i++;
      if (i == end || startOf(i) - block.overhang.x > reach) { break; }
    } else {
      if (i == first || startOf(i) + block.overhang.x < reach) { break; }
      i--;
    }
  }
}

fn rowCount() -> i32 {
  return i32(arrayLength(&rows)) - 1;
}

fn rowAt(y: f32) -> i32 {
  return clamp(i32(floor(y / block.rowHeight) + camera.row), 0, rowCount() - 1);
}

// Finds the closest surface in all rows. Cells have a fixed height, so the ray only
// passes over a short stretch of ground while it is among them. The rows there follow
// from their fixed distance, and are visited closest first.
fn intersectRows(ray: Ray) -> Nearest {
  let heights = clipToHeights(ray, block.bottom, block.top, Span(0, 1e30));
  let low = vec2f(-camera.site * block.siteWidth, startOfRow(0));
  let high = vec2f((block.sites - camera.site) * block.siteWidth, startOfRow(rowCount()));
  let span = clipToRect(ray, low - block.overhang, high + block.overhang, heights);
  if (span.near > span.far) { return Nearest(0, 0); }

  var nearest = Nearest(span.far, 0);
  let step = select(-1, 1, ray.direction.y > 0);
  let margin = f32(step) * block.overhang.y;
  let last = rowAt(ray.origin.y + span.far * ray.direction.y + margin);
  for (var row = rowAt(ray.origin.y + span.near * ray.direction.y - margin); ; row += step) {
    let y = startOfRow(row);
    let part = clipToAxis(ray, 1, y - block.overhang.y, y + block.rowHeight + block.overhang.y, span);
    if (part.near > nearest.distance) { break; }
    if (part.near <= part.far) { intersectRow(ray, row, part, &nearest); }
    if (row == last) { break; }
  }
  return nearest;
}

fn trace(pixel: vec2f) -> Nearest {
  return intersectRows(rayThrough(pixel));
}

// ---- Pass 1: one ray per pixel. Stores the distance (as f32 bits) and the surface.

@group(2) @binding(0) var output: texture_storage_2d<rg32uint, write>;

@compute @workgroup_size(8, 8)
fn traceMain(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= textureDimensions(output))) { return; }
  let nearest = trace(vec2f(id.xy) + 0.5);
  textureStore(output, id.xy, vec4u(bitcast<u32>(nearest.distance), nearest.surface, 0, 0));
}

// ---- Pass 2: turns the stored surfaces into colors.

@group(2) @binding(0) var traced: texture_2d<u32>;

const BACKGROUND = vec3f(14, 17, 22) / 255;
const TO_LIGHT = vec3f(0.267, -0.535, 0.802);

fn shade(surface: u32) -> vec3f {
  if (surface == 0) { return pow(BACKGROUND, vec3f(2.2)); }
  let side = surface >> 8;
  var normal = vec3f(0);
  normal[side / 2] = select(1.0, -1.0, side % 2 == 1);
  let color = unpack4x8unorm(layers[(surface & 0xff) - 1].color).zyx;
  // The light applies to the color as displayed. The result is linear, for averaging.
  let light = 0.42 + 0.62 * max(dot(normal, TO_LIGHT), 0);
  return pow(color * light, vec3f(2.2));
}

fn surfaceAt(pixel: vec2i) -> u32 {
  let last = vec2i(textureDimensions(traced)) - 1;
  return textureLoad(traced, clamp(pixel, vec2i(0), last), 0).y;
}

@vertex
fn fullScreen(@builtin(vertex_index) index: u32) -> @builtin(position) vec4f {
  // One triangle that covers the whole screen.
  return vec4f(f32(index & 1) * 4 - 1, f32(index >> 1) * 4 - 1, 0, 1);
}

@fragment
fn shadeMain(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let pixel = vec2i(position.xy);
  let surface = surfaceAt(pixel);
  var color = shade(surface);

  let onEdge = surface != surfaceAt(pixel + vec2i(1, 0)) || surface != surfaceAt(pixel - vec2i(1, 0))
    || surface != surfaceAt(pixel + vec2i(0, 1)) || surface != surfaceAt(pixel - vec2i(0, 1));
  if (EDGE_RAYS > 0 && onEdge) {
    var offsets = array(vec2f(-0.125, -0.375), vec2f(0.375, -0.125),
                        vec2f(0.125, 0.375), vec2f(-0.375, 0.125));
    for (var i = 0u; i < EDGE_RAYS; i++) {
      color += shade(trace(position.xy + offsets[i]).surface);
    }
    color /= f32(EDGE_RAYS + 1);
  }
  return vec4f(pow(color, vec3f(1 / 2.2)), 1);
}
`;
