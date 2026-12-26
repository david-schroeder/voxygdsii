import { MISSING_BLOCK, NEAR_MAPS_LOOKUP, NEAR_PIXELS } from "./near-maps.wgsl";
import { MAX_OFFSETS } from "@/pdk/tech";

import { COLUMN_LEVELS, FINEST_COLUMNS, GROUP_SIZE } from "./cell-library";
import { RAIL_SHIFT } from "./large-nets";
import { NET_SHIFT, TILE_BITS, TILE_SIZE, WIRE_END } from "./loose-layers";
import { COPY_NUMBERS } from "./macros";
import { GROUP_NUMBERS, PLACE_NUMBERS } from "./row-lists";
import { PHASE_OF, TURN_BACK } from "./sorter.wgsl";
import { EMPTY, MACRO_NUMBERS, NOT_LOADED, TILE_HEADER } from "./tile-cache";

/** Most layers that a layout can have shapes on outside the cells. */
export const MAX_LOOSE_LAYERS = 32;
/** The largest width of a map's finest squares in pixels. Larger ones would look blurred. */
export const SQUARE_PIXELS = 3;
/** Around the distance where versions change, how much of the way to the next change they mix. */
export const LEVEL_MIX = 0.5;

/** While the camera moves, images also use the rays of this many frames before. */
export const OLD_FRAMES = 7;
/** Rays are traced in groups of so many pixels in both directions. */
export const WORKGROUP_SIZE = 8;

/** Tells how far away something is that `packHit` has stored. */
export const UNPACK_HIT = /* wgsl */ `
// Steps for each doubling of a distance, which can have up to 32 of those.
const DISTANCE_STEPS = 2048.0;
const IS_PACKED_COLOR = 0x8000u;
// Marks what belongs to the net that is highlighted, and those parts of it that something covers.
const IS_NET = 0x4000u;
const IS_COVERED = 0x2000u;

// How far away what a ray has hit is. The background is as far as possible.
fn distanceOf(hit: u32) -> f32 {
  return select(exp2((f32(hit >> 16) + 0.5) / DISTANCE_STEPS), 1e20, hit == 0);
}
`;

/** How much white something gets that the mouse points at. */
export const GLOW = 0.55;

/** The light on a surface, and how something looks that is brighter. */
export const LIGHT = /* wgsl */ `
const TO_LIGHT = vec3f(0.267, -0.535, 0.802);

// The light on a side of a box. It applies to colors as displayed.
fn lightOn(side: u32) -> f32 {
  var normal = vec3f(0);
  normal[side / 2] = select(1.0, -1.0, side % 2 == 1);
  return 0.42 + 0.62 * max(dot(normal, TO_LIGHT), 0);
}

// Mixes white into a linear color that this light is on.
fn brighten(color: vec3f, light: f32, share: f32) -> vec3f {
  return mix(color, vec3f(pow(light, 2.2)), share);
}
`;

/** The raytracer's shaders. `CellLibrary` and `Layout` describe the data they read. */
export const RAYTRACER_WGSL = /* wgsl */ `
// Whether the layout has macros. Looking for them takes time, even if there are none.
override HAS_MACROS = false;
// Whether a large net is highlighted, like one of power.
override HAS_NET = false;
// Whether there are several groups of rows, or one that doesn't start at the corner of the design.
override HAS_GROUPS = false;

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
  // Where in each pixel its ray passes. It moves while the image is being refined.
  offset: vec2f,
  // Width of a pixel at distance 1.
  pixelWidth: f32,
  // Number of rays per pixel that are in the image already. While the camera moves, this is 0.
  samples: u32,
  // How many frames there were before. It gives each of them other noise.
  frame: u32,
  // Which of the images gets what the rays hit.
  image: u32,
  // How many of the frames before can be used, and all of their cameras.
  oldCount: u32,
  // How much of everything shows that isn't part of the highlighted net. The rest is background. It is 1
  // if there is no net.
  others: f32,
  // The same for average colors. If the net is a large one, they are as dark as they should be.
  averages: f32,
  // How much white the highlighted net gets, where everything else isn't darker.
  glow: f32,
  // How bright the highlighted net is where something covers it.
  covered: f32,
  @align(16) old: array<OldCamera, ${OLD_FRAMES}>,
}
struct OldCamera {
  // How far the camera has moved since then.
  moved: vec3f,
  // Which of the images has what the rays hit.
  image: u32,
  // As in Camera, but divided by the square of their lengths.
  right: vec3f,
  offsetX: f32,
  up: vec3f,
  offsetY: f32,
  forward: vec3f,
}

// The rows of all groups. Shapes reach out of their row or cell by up to the overhang.
struct Block {
  overhang: vec2f,
  siteWidth: f32,
  rowHeight: f32,
  bottom: f32,
  top: f32,
  // Length of the longest row in the first group, and how many it has. Without any cells, that is 0.
  sites: f32,
  rows: f32,
  // A grid of squares that finds groups, from the corner of the design. RowLists describes the lists,
  // which are behind the rows.
  corner: vec2i,
  size: vec2i,
  bits: u32,
  starts: u32,
  listed: u32,
  places: u32,
  groups: u32,
  rails: u32,
}

// The group of rows that a ray searches.
struct RowFrame {
  // The site and row where x and y of the ray start, and how far from their corner.
  site: f32,
  row: f32,
  rest: vec2f,
  firstRow: u32,
  rows: i32,
  sites: f32,
  // As in Frame.
  nets: u32,
  // Whether the rows run along y.
  isTurned: bool,
}

// What a layer has outside the cells. Wires lie on tracks, which repeat after a period, and
// boxes can be anywhere. A grid of square bins covers both.
struct LooseLayer {
  bottom: f32,
  top: f32,
  layer: u32,
  // The axis that the wires run along: 0 for x, 1 for y.
  along: u32,
  // Whole numbers, to stay exact in any layout.
  period: i32,
  halfWidth: f32,
  // Number of tracks per period, and per tile.
  offsetCount: i32,
  trackCount: i32,
  // The number of the layer in every tile.
  place: u32,
  // Where the center lines of the tracks are in a period.
  @align(16) offsets: array<vec4i, ${MAX_OFFSETS / 4}>,
}
struct LooseLayers {
  count: u32,
  // As in Frame, for the design itself.
  nets: u32,
  // The layers are cut into square tiles, which count from the corner of the first site.
  firstTile: vec2i,
  tileCount: vec2i,
  @align(16) copies: Copies,
  @align(16) list: array<LooseLayer, ${MAX_LOOSE_LAYERS}>,
}

// How to find the copies of macros. CopyLists describes the lists, which are in the same buffer as
// the tiles.
struct Copies {
  // A grid of squares, from the corner of the first site.
  corner: vec2i,
  size: vec2i,
  bits: u32,
  starts: u32,
  listed: u32,
  copies: u32,
  macros: u32,
  // The heights that all visible layers are in.
  bottom: f32,
  top: f32,
  // As in Frame, for the design itself.
  ownLayers: u32,
}

// Where the lists are that a layer has in a tile.
struct Lists {
  // Maps with one bit per bin, row by row, that tell where there are wires and where there are
  // boxes. If there are both, the numbers of the two maps alternate.
  marks: u32,
  // Both are 0 if there are no wires.
  firstTrack: u32,
  firstWire: u32,
  // Both are 0 if there are no boxes.
  firstRow: u32,
  firstPiece: u32,
  // Where the period of the first track begins, from the corner that the tiles count from.
  origin: i32,
  // Runs are rows of equal shapes that are this long and one step apart.
  repeatLength: i32,
  repeatStep: i32,
  // Bins are 2 ** x units wide and 2 ** y high.
  bins: vec2u,
}

// The tiles that a ray searches: those of the design or of a macro.
struct Frame {
  // From the corner that the tiles count from to where x and y of the ray start, as whole numbers.
  start: vec2i,
  firstTile: vec2i,
  tileCount: vec2i,
  // Where the table starts that tells where each tile is.
  table: u32,
  // One bit for each layer that has shapes in any of them, by its place in a tile.
  layers: u32,
  // One bit for each number of a net that stands for the highlighted one here.
  nets: u32,
}

// A layer outside the cells that has a map of how much of each square its shapes cover.
struct CoveredLayer {
  bottom: f32,
  top: f32,
  // Length of the walls that face along x and y, compared to the area seen from above.
  walls: vec2f,
  // The map's corner, in whole numbers from the corner of the first site.
  corner: vec2i,
  // From bit 8 on, it has which map is that of the highlighted net, plus 1. It is 0 without one. From bit
  // 16 on, it has which map is that of the layer.
  layer: u32,
  // For vias with metal above, 1, plus 2 with metal below. Only their walls can be seen from there.
  coveredEnds: u32,
}
struct Coverage {
  count: u32,
  // Width of the finest squares.
  square: f32,
  // Extent of every map.
  size: vec2f,
  // The heights that all these layers are in.
  bottom: f32,
  top: f32,
  // From the lowest bottom to the highest.
  @align(16) list: array<CoveredLayer, ${MAX_LOOSE_LAYERS}>,
}
${NEAR_MAPS_LOOKUP}
// The shapes in the cells use these heights. Those of hidden layers are out of reach.
struct Layer { bottom: f32, top: f32, color: u32 }
struct Cell {
  // Lower left corner of the shapes, from the corner of the cell's space in its row.
  offset: vec2f,
  size: vec2f,
  // Size of the cell's space.
  space: vec2f,
  bottom: f32,
  top: f32,
  runs: u32,
  firstColumn: u32,
  // Columns side by side in the finest version.
  columnsAcross: u32,
}
struct Run { layerAndCount: u32, first: u32 }

// Stands in for the shapes above one spot of a cell. It reaches from the cell's bottom to
// their average height.
struct Column {
  top: f32,
  // The average color from straight above, without light.
  above: u32,
  // The average color of the shapes from below, with light, and the share of the column that they
  // cover. Few look at chips from there, so it is the same for all angles.
  below: u32,
  // From each of TILTS: for the sides +x, -x, +y, -y and +z, the average color of the visible
  // faces that point that way, and their area compared to those that point up.
  tilted: array<array<u32, 5>, 2>,
}
const MAX_AREA = 4.0;
// How steeply the tilted rays go down: the sine of their angle to the ground.
const TILTS = vec2f(0.7, 0.3);

@group(0) @binding(0) var<uniform> camera: Camera;
@group(1) @binding(0) var<storage, read> layers: array<Layer>;
@group(1) @binding(1) var<storage, read> cells: array<Cell>;
@group(1) @binding(2) var<storage, read> runs: array<Run>;
@group(1) @binding(3) var<storage, read> rects: array<vec2u>;
@group(2) @binding(0) var<uniform> block: Block;
// The first cell of each row, and the number of cells. If a large net is highlighted, two numbers per
// row and one more follow, for the rails at its lower and at its upper edge. They tell where in this
// list the rails start that are there: pairs of the first cell and the one after the last, from left to
// right. The highest three bits of the second one have the number of the net. The lists that find groups
// of rows come last.
@group(2) @binding(1) var<storage, read> rows: array<u32>;
@group(2) @binding(2) var<storage, read> placed: array<u32>;
// If a large net is highlighted, all columns come four times: without a rail that is part of it, with
// the lower one, with the upper one, and with both.
@group(2) @binding(3) var<storage, read> columns: array<Column>;
// The visible layers with shapes outside the cells, from the lowest bottom to the highest.
@group(2) @binding(4) var<uniform> looseLayers: LooseLayers;
// After an unused number, a table that tells where each tile is, row by row, first for the design and
// then for each macro. TileCache has what it means if there is none. The lists that find copies of
// macros follow, and then the tiles. A tile starts with the Lists of every layer, and then has:
// - the maps of bins;
// - the first wire of each track, and where the last track ends;
// - two numbers per wire: its start and end in the tile. The highest bit of the start is set unless
//   the wire is fill, and that of the end if it is a run. The three bits below that have the number
//   of the net. The wires of a track are sorted and don't overlap;
// - the first piece in each row of bins, and where the last row ends;
// - two numbers per piece of a box, sorted by the column of the bin. PackedBoxes has the format.
@group(2) @binding(5) var<storage, read> loose: array<u32>;
@group(2) @binding(6) var<uniform> coverage: Coverage;
@group(2) @binding(7) var coverageMaps: texture_2d_array<f32>;
@group(2) @binding(8) var smoothly: sampler;
@group(2) @binding(9) var<uniform> nearMaps: NearMaps;
@group(2) @binding(10) var nearTexture: texture_2d_array<f32>;
@group(2) @binding(11) var nearWindow: texture_2d_array<u32>;

${PHASE_OF}
${TURN_BACK}
${UNPACK_HIT}
struct Ray { origin: vec3f, direction: vec3f, inverse: vec3f }

// A stretch of a ray. It is empty if near > far.
struct Span { near: f32, far: f32 }

struct Hit { distance: f32, layer: u32, rect: u32 }

// The closest surface found so far. See surfaceOf for what the number means.
struct Nearest { distance: f32, surface: u32 }

const NOTHING = 0xffffffffu;
const IS_COLUMN = 0x80000000u;
// Mark shapes in cells that are connected to the power rail at the lower or at the upper edge.
const ON_LOW_RAIL = 0x10000u;
const ON_HIGH_RAIL = 0x20000u;

const LEVEL_MIX = ${LEVEL_MIX};
// The largest width of a column in pixels.
const COLUMN_PIXELS = 2.0;

const SQUARE_PIXELS = f32(${SQUARE_PIXELS});
// Heights that differ by less than this are the same, in grid units.
const HEIGHT_MARGIN = 0.01;
// Most places to look at in a map while a ray passes a layer.
const MAP_STEPS = 8.0;

// Stretches spans by more than the rounding error. Without it, a few rays slip
// through the seam between two touching boxes and hit whatever is behind them.
const SEAL = 1.000002;

// How many bins to look at before searching the tracks in them.
const GATHERED_BINS = 8;

// Whether the ray has passed a tile that isn't loaded, so that something may be missing.
var<private> isIncomplete = false;

// What intersectLoose searches.
var<private> frame: Frame;

// What intersectGroup searches, and the direction of the ray outside of it.
var<private> rowFrame: RowFrame;
var<private> outerDirection: vec3f;

fn rayFrom(origin: vec3f, towards: vec3f) -> Ray {
  // Keeps the inverse finite for rays that run along an axis.
  let direction = select(towards, vec3f(1e-7), abs(towards) < vec3f(1e-7));
  return Ray(origin, direction, 1 / direction);
}

// The ray through a point of the image. Distances along it count along the view direction.
fn rayThrough(point: vec2f) -> Ray {
  let x = 2 * point.x / camera.width - 1;
  let y = 1 - 2 * point.y / camera.height;
  return rayFrom(camera.position, camera.forward + x * camera.right + y * camera.up);
}

// A corner of a rectangle in a cell. The highest bit marks shapes on a rail.
fn corner(packed: u32) -> vec2f {
  return vec2f(f32(packed & 0xffff), f32(extractBits(packed, 16, 15)));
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

// If this isn't 0, rays only find shapes on these rails of a cell: 1 for the lower one, plus 2 for the
// upper one.
var<private> onlyRails = 0u;

// Tests the rectangles of one layer, extruded to the heights that the slab covers.
fn intersectRects(ray: Ray, first: u32, count: u32, layer: u32, slab: Span,
                  hit: ptr<function, Hit>) {
  for (var i = first; i < first + count; i++) {
    let rect = rects[i];
    let rails = (rect.x >> 31) | ((rect.y >> 31) << 1);
    if (HAS_NET && onlyRails != 0 && (rails & onlyRails) == 0) { continue; }
    let span = clipToRect(ray, corner(rect.x), corner(rect.y), slab);
    // A span that starts at 0 means the camera is inside the shape. Look through it.
    if (span.near <= span.far && span.near < (*hit).distance && span.near > 0) {
      *hit = Hit(span.near, layer, i);
    }
  }
}

// What a pixel shows: 0 for the background, otherwise the layer + 1 and the side of
// the box in bits 8 to 10. The sides are +x, -x, +y, -y, +z, -z. IS_NET and the rail are other
// bits. For columns, it is IS_COLUMN and the color instead. The ray is the one seen from the cell, which may be
// mirrored, and the direction is that in the row.
fn surfaceOf(ray: Ray, hit: Hit, direction: vec3f) -> u32 {
  let rect = rects[hit.rect];
  let low = vec3f(corner(rect.x), layers[hit.layer].bottom);
  let high = vec3f(corner(rect.y), layers[hit.layer].top);
  let near = min((low - ray.origin) * ray.inverse, (high - ray.origin) * ray.inverse);
  let rails = ((rect.x >> 31) * ON_LOW_RAIL) | ((rect.y >> 31) * ON_HIGH_RAIL);
  return (hit.layer + 1) | (outerSide(direction, lastAxis(near)) << 8) | rails;
}

// The side across an axis of the rows that faces a ray, as seen from outside of them.
fn outerSide(direction: vec3f, axis: u32) -> u32 {
  if (!HAS_GROUPS) { return sideFacing(direction, axis); }
  return sideFacing(outerDirection, select(axis, 1 - axis, rowFrame.isTurned && axis < 2));
}

// The side across an axis that faces a ray.
fn sideFacing(direction: vec3f, axis: u32) -> u32 {
  return axis * 2 + select(0u, 1u, direction[axis] > 0);
}

// The ray as seen from a placed cell, whose space starts at the given corner.
fn toCell(ray: Ray, cell: Cell, space: vec2f, flip: vec2<bool>) -> Ray {
  let position = ray.origin.xy - space;
  let origin = select(position, cell.space - position, flip);
  let sign = select(vec2f(1), vec2f(-1), flip);
  return Ray(vec3f(origin, ray.origin.z), ray.direction * vec3f(sign, 1),
             ray.inverse * vec3f(sign, 1));
}

fn startOf(index: u32) -> f32 {
  return startOfSite(f32(placed[index] >> 14));
}

fn startOfSite(site: f32) -> f32 {
  if (!HAS_GROUPS) { return (site - camera.site) * block.siteWidth; }
  return (site - rowFrame.site) * block.siteWidth - rowFrame.rest.x;
}

fn startOfRow(row: i32) -> f32 {
  if (!HAS_GROUPS) { return (f32(row) - camera.row) * block.rowHeight; }
  return (f32(row) - rowFrame.row) * block.rowHeight - rowFrame.rest.y;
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

// Finds the closest shape of a cell whose space starts at the given corner.
fn intersectShapes(ray: Ray, cell: Cell, space: vec2f, flip: vec2<bool>, span: Span,
                   nearest: ptr<function, Nearest>) {
  var local = toCell(ray, cell, space, flip);
  local.origin -= vec3f(cell.offset, 0);
  let bounds = intersectBounds(local, cell, span);
  if (bounds.near > bounds.far) { return; }
  let hit = intersectCell(local, cell, bounds);
  if (hit.layer == NOTHING) { return; }
  *nearest = Nearest(hit.distance, surfaceOf(local, hit, ray.direction));
}

// Number of columns along x and y in a version of a cell.
fn gridOf(cell: Cell, level: u32) -> vec2i {
  let across = (cell.columnsAcross + ((1u << level) >> 1)) >> level;
  return vec2i(vec2u(max(across, 1), ${FINEST_COLUMNS}u >> level));
}

// Finds the closest column of a placed cell whose space starts at the given corner.
fn intersectColumns(ray: Ray, cell: Cell, level: u32, index: u32, row: i32, space: vec2f,
                    flip: vec2<bool>, noise: f32, span: Span, nearest: ptr<function, Nearest>) {
  let local = toCell(ray, cell, space, flip);
  let bounds = clipToRect(local, vec2f(0), cell.space,
                          clipToHeights(local, cell.bottom, cell.top, span));
  if (bounds.near > bounds.far) { return; }

  var first = cell.firstColumn;
  for (var i = 0u; i < level; i++) {
    let finer = gridOf(cell, i);
    first += u32(finer.x * finer.y);
  }
  let grid = gridOf(cell, level);
  let size = cell.space / vec2f(grid);
  let forward = local.direction.xy > vec2f(0);
  let step = select(vec2i(-1), vec2i(1), forward);
  var place = vec2i(floor((local.origin.xy + bounds.near * local.direction.xy) / size));
  place = clamp(place, vec2i(0), grid - 1);
  // Where the ray leaves the column, across x and across y.
  var leave = ((vec2f(place) + select(vec2f(0), vec2f(1), forward)) * size - local.origin.xy)
    * local.inverse.xy;

  var near = bounds.near;
  loop {
    let column = first + u32(place.y * grid.x + place.x);
    let far = min(bounds.far, min(leave.x, leave.y));
    let atTop = (columns[column].top - local.origin.z) * local.inverse.z;
    let isBelow = local.origin.z + near * local.direction.z <= columns[column].top;
    // From above, there is only the background behind the gaps, and it is part of the color. From
    // below, wires can be there, so as many rays pass as there are gaps.
    let isGap = local.direction.z > 0 && noise >= unpack4x8unorm(columns[column].below).w;
    if (!isGap && (isBelow || (local.direction.z < 0 && atTop <= far))) {
      let distance = select(max(atTop, near), near, isBelow);
      var version = column;
      if (HAS_NET) {
        version += railsInNet(index, row, flip.y) * (arrayLength(&columns) / 4);
      }
      *nearest = Nearest(distance, surfaceOfColumn(version, local.direction, ray.direction));
      return;
    }
    if (far >= bounds.far) { return; }
    let acrossX = leave.x < leave.y;
    place += select(vec2i(0, step.y), vec2i(step.x, 0), acrossX);
    if (any(place < vec2i(0)) || any(place >= grid)) { return; }
    near = far;
    leave += select(vec2f(0, abs(size.y * local.inverse.y)),
                    vec2f(abs(size.x * local.inverse.x), 0), acrossX);
  }
}

// The average color of what a ray in this direction sees of the shapes in a column. How much
// of each side it sees depends on the angle. The local direction is the one seen from the
// cell, which may be mirrored, and the other one is that in the row.
fn surfaceOfColumn(index: u32, local: vec3f, direction: vec3f) -> u32 {
  if (direction.z > 0) {
    return columnColor(unpack4x8unorm(columns[index].below).xyz);
  }
  // Blend between the two closest angles that were baked. Slopes count how far a ray gets
  // sideways while it goes down by 1, and so how much the walls hide.
  let slopes = sqrt(1 - TILTS * TILTS) / TILTS;
  let slope = length(direction.xy) / -direction.z;
  let steep = saturate(1 - slope / slopes[0]);
  let steepness = 1 / sqrt(1 + slope * slope);
  let shallow = saturate((TILTS[0] - steepness) / (TILTS[0] - TILTS[1]));
  // Below the shallowest angle, the view stays about the same.
  let facing = vec3f(abs(direction.xy), max(-direction.z, length(direction.xy) / slopes[1]));
  var color = vec3f(0);
  var area = 0.0;
  for (var axis = 0u; axis < 3; axis++) {
    let at = sideFacing(local, axis);
    var side = mix(unpack4x8unorm(columns[index].tilted[0][at]),
                   unpack4x8unorm(columns[index].tilted[1][at]), shallow);
    if (axis == 2) {
      side = mix(side, vec4f(unpack4x8unorm(columns[index].above).xyz, side.w), steep);
    }
    let visible = side.w * facing[axis];
    color += visible * pow(side.xyz * lightOn(outerSide(direction, axis)), vec3f(2.2));
    area += visible;
  }
  return columnColor(pow(color / area, vec3f(1 / 2.2)));
}

fn columnColor(color: vec3f) -> u32 {
  return IS_COLUMN | pack4x8unorm(vec4f(color, 0));
}

fn intersectPlaced(ray: Ray, level: i32, index: u32, row: i32, noise: f32, span: Span,
                   nearest: ptr<function, Nearest>) {
  let bits = placed[index];
  let cell = cells[(bits >> 2) & 0xfff];
  let space = vec2f(startOf(index), startOfRow(row));
  let flip = vec2<bool>((bits & 1) != 0, (bits & 2) != 0);
  if (isNetAlone()) {
    onlyRails = railsInNet(index, row, flip.y);
    if (onlyRails == 0) { return; }
  }
  if (level >= 0) {
    intersectColumns(ray, cell, u32(level), index, row, space, flip, noise, span, nearest);
    return;
  }
  intersectShapes(ray, cell, space, flip, span, nearest);
  let rails = ((*nearest).surface / ON_LOW_RAIL) & 3;
  if (HAS_NET && rails != 0) {
    let isNet = (rails & railsInNet(index, row, flip.y)) != 0;
    // Without the rail, so that the next cell doesn't take it for its own.
    (*nearest).surface = ((*nearest).surface & 0xffff) | select(0, IS_NET, isNet);
  }
}

// Which rails of a placed cell are part of the highlighted net: 1 for the lower one, as the cell has it
// in the library, plus 2 for the upper one.
fn railsInNet(index: u32, row: i32, isFlipped: bool) -> u32 {
  let edge = (firstRow() + u32(row)) * 2;
  let lower = select(0u, 1u, isRailInNet(index, edge));
  let upper = select(0u, 1u, isRailInNet(index, edge + 1));
  return select(lower + 2 * upper, upper + 2 * lower, isFlipped);
}

fn isRailInNet(index: u32, edge: u32) -> bool {
  let list = block.rails + edge;
  // Find the last pair that starts at or before the cell.
  var found = rows[list];
  var count = (rows[list + 1] - found) / 2;
  if (count == 0) { return false; }
  while (count > 1) {
    let half = count / 2;
    let goRight = rows[found + half * 2] <= index;
    found = select(found, found + half * 2, goRight);
    count = select(half, count - half, goRight);
  }
  let end = rows[found + 1];
  let nets = select(looseLayers.nets, rowFrame.nets, HAS_GROUPS);
  return rows[found] <= index && index < extractBits(end, 0, ${RAIL_SHIFT})
    && ((nets >> (end >> ${RAIL_SHIFT})) & 1) != 0;
}

// How far things reach out of their cell. Columns never do.
fn overhangAt(level: i32) -> vec2f {
  return select(vec2f(0), block.overhang, level < 0);
}

// Visits the cells of a row that the span passes, closest first.
fn intersectRow(ray: Ray, level: i32, row: i32, noise: f32, span: Span,
                nearest: ptr<function, Nearest>) {
  let first = rows[firstRow() + u32(row)];
  let end = rows[firstRow() + u32(row) + 1];
  if (first == end) { return; }
  let toRight = ray.direction.x > 0;
  let overhang = overhangAt(level).x;
  let margin = select(overhang, -overhang, toRight);
  var i = findCell(first, end, ray.origin.x + span.near * ray.direction.x + margin);

  loop {
    let far = min(span.far, (*nearest).distance);
    intersectPlaced(ray, level, i, row, noise, Span(span.near, far), nearest);

    // Go on until the next cell is behind the end of the span or the closest hit.
    let reach = ray.origin.x + min(far, (*nearest).distance) * ray.direction.x;
    if (toRight) {
      i++;
      if (i == end || startOf(i) - overhang > reach) { break; }
    } else {
      if (i == first || startOf(i) + overhang < reach) { break; }
      i--;
    }
  }
}

fn rowCount() -> i32 {
  return select(i32(block.rows), rowFrame.rows, HAS_GROUPS);
}

// The number of the group's first row in all groups together.
fn firstRow() -> u32 {
  return select(0u, rowFrame.firstRow, HAS_GROUPS);
}

fn rowAt(y: f32) -> i32 {
  var row = floor(y / block.rowHeight) + camera.row;
  if (HAS_GROUPS) { row = floor((y + rowFrame.rest.y) / block.rowHeight) + rowFrame.row; }
  return clamp(i32(row), 0, rowCount() - 1);
}

// Which version of the cells to draw at a distance: -1 for the shapes, otherwise the one
// whose columns are one to two pixels wide. The more rays a pixel has got, the finer the
// details they can average, so the image approaches the real shapes while it is refined.
// The noise, from 0 to 1, mixes the versions around the distance where they change, so that
// no line shows there.
fn levelAt(distance: f32, noise: f32) -> i32 {
  let finest = block.rowHeight / ${FINEST_COLUMNS};
  let level = log2(max(COLUMN_PIXELS * widthAt(distance) / finest, 1e-9));
  return clamp(i32(floor(level + (noise - 0.5) * LEVEL_MIX)), -1, ${COLUMN_LEVELS - 1});
}

// Finds the closest surface in all rows, up to a distance. Cells have a fixed height, so the
// ray only passes over a short stretch of ground while it is among them.
fn intersectRows(ray: Ray, noise: f32, end: f32) -> Nearest {
  if (block.rows == 0) { return Nearest(0, 0); }
  let heights = clipToHeights(ray, block.bottom, block.top, Span(0, end));
  var nearest = Nearest(heights.far, 0);
  outerDirection = ray.direction;
  var local = ray;
  // Groups are found by going through the squares that the ray passes, closest first. There are few.
  let low = vec2f(block.corner - cameraCorner());
  let size = f32(1u << block.bits);
  var span = heights;
  if (HAS_GROUPS) { span = clipToRect(ray, low, low + vec2f(block.size) * size, heights); }
  if (span.near > span.far) { return Nearest(0, 0); }
  let forward = ray.direction.xy > vec2f(0);
  let step = select(vec2i(-1), vec2i(1), forward);
  let ahead = select(vec2f(0), vec2f(1), forward);
  let origin = ray.origin.xy - low;
  var square = clamp(vec2i(floor((origin + span.near * ray.direction.xy) / size)), vec2i(0),
                     max(block.size, vec2i(1)) - 1);
  var isOver = false;
  // The part of the ray in the square, and the groups that are left in it.
  var near = -1.0;
  var far = -1.0;
  var next = 0u;
  var last = 0u;
  loop {
    if (HAS_GROUPS) {
      if (next == last) {
        if (isOver || (nearest.surface != 0 && nearest.distance <= far)) { break; }
        let leave = ((vec2f(square) + ahead) * size - origin) * ray.inverse.xy;
        let first = block.starts + u32(square.y * block.size.x + square.x);
        next = rows[first];
        last = rows[first + 1];
        square += select(vec2i(0, step.y), vec2i(step.x, 0), leave.x < leave.y);
        isOver = min(leave.x, leave.y) >= span.far || any(square < vec2i(0))
          || any(square >= block.size);
        near = far;
        far = select(max(near, min(leave.x, leave.y)), 1e30, isOver);
        continue;
      }
      let place = block.places + rows[block.listed + next] * ${PLACE_NUMBERS};
      let group = block.groups + rows[place + 3] * ${GROUP_NUMBERS};
      next++;
      // The bits above it are for the net.
      let orientation = i32(rows[place + 2] & 7);
      local = turnRay(ray, orientation);
      let corner = vec2i(i32(rows[place]), i32(rows[place + 1]));
      let start = turnBack(orientation, cameraCorner() - corner);
      let unit = vec2i(vec2f(block.siteWidth, block.rowHeight));
      // Rounds down, also below 0.
      let first = vec2i(floor(vec2f(start) / vec2f(unit)));
      rowFrame = RowFrame(f32(first.x), f32(first.y), vec2f(start - first * unit), rows[group],
                          i32(rows[group + 1]), f32(rows[group + 2]), rows[place + 2] >> 8,
                          (orientation & 1) != 0);
    }
    let sites = select(block.sites, rowFrame.sites, HAS_GROUPS);
    let lowest = vec2f(startOfSite(0), startOfRow(0)) - block.overhang;
    let highest = vec2f(startOfSite(sites), startOfRow(rowCount())) + block.overhang;
    let bounds = clipToRect(local, lowest, highest, Span(span.near, min(span.far, nearest.distance)));
    // Several squares list the same group. Only search it in the one where the ray enters it.
    let isHere = !HAS_GROUPS || (bounds.near >= near && bounds.near < far);
    if (isHere && bounds.near <= bounds.far) {
      let found = intersectGroup(local, noise, bounds);
      if (found.surface != 0) { nearest = found; }
    }
    if (!HAS_GROUPS) { break; }
  }
  if (nearest.surface == 0) { return Nearest(0, 0); }
  return nearest;
}

// The same for one group. The rows that the ray passes follow from their fixed distance, and are visited
// closest first.
fn intersectGroup(ray: Ray, noise: f32, span: Span) -> Nearest {
  var nearest = Nearest(span.far, 0);
  let level = levelAt(span.near, noise);
  let step = select(-1, 1, ray.direction.y > 0);
  let overhang = overhangAt(level).y;
  let margin = f32(step) * overhang;
  let last = rowAt(ray.origin.y + span.far * ray.direction.y + margin);
  for (var row = rowAt(ray.origin.y + span.near * ray.direction.y - margin); ; row += step) {
    let y = startOfRow(row);
    let part = clipToAxis(ray, 1, y - overhang, y + block.rowHeight + overhang, span);
    if (part.near > nearest.distance) { break; }
    if (part.near <= part.far) { intersectRow(ray, level, row, noise, part, &nearest); }
    if (row == last) { break; }
  }
  return nearest;
}

// Whole numbers from the first site's corner to the one that x and y start at.
fn cameraCorner() -> vec2i {
  return vec2i(vec2f(camera.site, camera.row)) * vec2i(vec2f(block.siteWidth, block.rowHeight));
}

// Finds the closest shape outside the cells. Sets isIncomplete if a tile is missing.
fn intersectOutside(ray: Ray) -> Nearest {
  frame = Frame(cameraCorner(), looseLayers.firstTile, looseLayers.tileCount, 1,
                looseLayers.copies.ownLayers, looseLayers.nets);
  if (!HAS_MACROS) { return intersectLoose(ray, Span(0, 1e30)); }

  var nearest = Nearest(1e30, 0);
  // What to search next: first the design, and then all copies of macros that the ray hits.
  var local = ray;
  var within = Span(0, 1e30);
  var orientation = 0;
  // Copies are found by going through the squares that the ray passes, closest first.
  let copies = looseLayers.copies;
  let low = vec2f(copies.corner - cameraCorner());
  let size = f32(1u << copies.bits);
  let span = clipToRect(ray, low, low + vec2f(copies.size) * size,
                        clipToHeights(ray, copies.bottom, copies.top, Span(0, 1e30)));
  let forward = ray.direction.xy > vec2f(0);
  let step = select(vec2i(-1), vec2i(1), forward);
  let ahead = select(vec2f(0), vec2f(1), forward);
  let origin = ray.origin.xy - low;
  var square = clamp(vec2i(floor((origin + span.near * ray.direction.xy) / size)), vec2i(0),
                     copies.size - 1);
  var isOver = span.near > span.far || copies.size.x == 0;
  // The part of the ray in the square, and the copies that are left in it.
  var near = -1.0;
  var far = -1.0;
  var next = 0u;
  var end = 0u;
  loop {
    if (frame.layers != 0) {
      let hit = intersectLoose(local, within);
      if (hit.surface != 0 && hit.distance < nearest.distance) {
        nearest = Nearest(hit.distance, turnSurface(hit.surface, ray, orientation));
      }
    }
    var isFound = false;
    while (!isFound) {
      if (next == end) {
        if (isOver || nearest.distance <= far) { break; }
        let leave = ((vec2f(square) + ahead) * size - origin) * ray.inverse.xy;
        let first = copies.starts + u32(square.y * copies.size.x + square.x);
        next = loose[first];
        end = loose[first + 1];
        square += select(vec2i(0, step.y), vec2i(step.x, 0), leave.x < leave.y);
        isOver = min(leave.x, leave.y) >= span.far || any(square < vec2i(0))
          || any(square >= copies.size);
        near = far;
        far = select(max(near, min(leave.x, leave.y)), 1e30, isOver);
        continue;
      }
      let copy = copies.copies + loose[copies.listed + next] * ${COPY_NUMBERS + 1};
      let own = copies.macros + loose[copy + ${COPY_NUMBERS}] * ${MACRO_NUMBERS};
      next++;
      // The bits above it are for the net.
      let turned = loose[copy + 2];
      orientation = i32(turned & 7);
      local = turnRay(ray, orientation);
      let start = turnBack(orientation, cameraCorner() - pairAt(copy));
      // One unit more, so that rounding can't make the ray miss a shape that it only just touches.
      let bounds = clipToRect(local, vec2f(pairAt(own) - start) - 1,
                              vec2f(pairAt(own + 2) - start) + 1, span);
      // Several squares list the same copy. Only search it in the one where the ray enters it.
      isFound = bounds.near <= min(bounds.far, nearest.distance) && bounds.near >= near
        && bounds.near < far;
      within = Span(bounds.near, min(bounds.far, nearest.distance));
      frame = Frame(start, pairAt(own + 4), pairAt(own + 6), loose[own + 8], loose[own + 9],
                    turned >> 8);
    }
    if (!isFound) { break; }
  }
  return nearest;
}

fn pairAt(place: u32) -> vec2i {
  return vec2i(i32(loose[place]), i32(loose[place + 1]));
}

// The ray as seen from a macro that is turned around the point where x and y start.
fn turnRay(ray: Ray, orientation: i32) -> Ray {
  let isTurned = (orientation & 1) != 0;
  let signs = vec2f(turnBack(orientation, vec2i(1)));
  return Ray(vec3f(select(ray.origin.xy, ray.origin.yx, isTurned) * signs, ray.origin.z),
             vec3f(select(ray.direction.xy, ray.direction.yx, isTurned) * signs, ray.direction.z),
             vec3f(select(ray.inverse.xy, ray.inverse.yx, isTurned) * signs, ray.inverse.z));
}

// The surface that a ray hits in a macro, as seen from outside of it.
fn turnSurface(surface: u32, ray: Ray, orientation: i32) -> u32 {
  let axis = (surface >> 9) & 3;
  let isTurned = axis < 2 && (orientation & 1) != 0;
  return (surface & (IS_NET | 0xff))
    | (sideFacing(ray.direction, select(axis, 1 - axis, isTurned)) << 8);
}

// Finds the closest shape in the frame that the ray hits within a span. Some layers overlap in
// height, so a hit in one is not always the closest.
fn intersectLoose(ray: Ray, within: Span) -> Nearest {
  var nearest = Nearest(within.far, 0);
  for (var i = 0u; i < looseLayers.count; i++) {
    let index = select(i, looseLayers.count - 1 - i, ray.direction.z < 0);
    if (HAS_MACROS && ((frame.layers >> looseLayers.list[index].place) & 1) == 0) { continue; }
    let slab = clipToHeights(ray, looseLayers.list[index].bottom, looseLayers.list[index].top,
                             Span(within.near, nearest.distance));
    if (slab.near > slab.far) { continue; }
    let hit = intersectLooseLayer(ray, index, slab);
    if (hit.surface != 0 && hit.distance < nearest.distance) { nearest = hit; }
  }
  return nearest;
}

// Visits the bins that the ray passes while it is at the height of the layer, closest first.
fn intersectLooseLayer(ray: Ray, index: u32, slab: Span) -> Nearest {
  // Count tiles from the one at the camera, so that positions near it are exact.
  let cameraTile = frame.start >> vec2u(${TILE_BITS});
  let base = vec2f((cameraTile << vec2u(${TILE_BITS})) - frame.start);
  let first = frame.firstTile - cameraTile;
  let last = first + frame.tileCount - 1;
  let tileSize = f32(${TILE_SIZE});
  let span = clipToRect(ray, base + vec2f(first) * tileSize, base + vec2f(last + 1) * tileSize,
                        slab);
  if (span.near > span.far) { return Nearest(0, 0); }

  let forward = ray.direction.xy > vec2f(0);
  let step = select(vec2i(-1), vec2i(1), forward);
  let ahead = select(vec2f(0), vec2f(1), forward);
  var tile = clamp(vec2i(floor((ray.origin.xy - base + span.near * ray.direction.xy) / tileSize)),
                   first, last);
  var near = span.near;
  // If the camera is inside a box, how far that reaches. Look through its other pieces, too.
  var inside = 0.0;
  // What the ray needs to know about the tile that it is in.
  var isEntering = true;
  var lists: Lists;
  var has: vec2<bool>;
  var lastBin: vec2i;
  // Size of a bin.
  var size: vec2f;
  var corner: vec2i;
  var origin: vec2f;
  var bin: vec2i;
  loop {
    if (isEntering) {
      lists = listsOf(index, tile + cameraTile);
      has = vec2(lists.firstTrack != 0, lists.firstRow != 0);
      lastBin = vec2i(vec2u(1) << (${TILE_BITS} - lists.bins)) - 1;
      size = vec2f(vec2u(1) << lists.bins);
      // From the start of the camera's coordinates to the corner of the tile.
      corner = ((tile + cameraTile) << vec2u(${TILE_BITS})) - frame.start;
      origin = ray.origin.xy - vec2f(corner);
      bin = clamp(vec2i(floor((origin + near * ray.direction.xy) / size)), vec2i(0),
                  lastBin);
    }
    // Gather bins with wires that follow each other, to search their tracks only once.
    var part = Span(1e30, -1);
    var box = Nearest(0, 0);
    var isLeaving = false;
    if (!any(has)) {
      let leave = ((vec2f(tile) + ahead) * tileSize + base - ray.origin.xy) * ray.inverse.xy;
      near = max(near, min(leave.x, leave.y));
      bin = select(vec2i(0, step.y), vec2i(step.x, 0), leave.x < leave.y) * (lastBin + 1);
      isLeaving = true;
    }
    for (var i = 0; i < GATHERED_BINS && !isLeaving; i++) {
      // Where the ray leaves the bin, across x and across y.
      let leave = ((vec2f(bin) + ahead) * size - origin) * ray.inverse.xy;
      let far = min(span.far, max(near, min(leave.x, leave.y)));
      let marked = has & marksOf(lists.marks, all(has), lists.bins.x, bin);
      if (marked.x) {
        part = Span(min(part.near, near), far * SEAL);
      } else if (part.far >= 0) {
        break;
      }
      if (marked.y) {
        box = intersectPieces(ray, index, lists, bin,
                              vec2f(corner + (bin << lists.bins)), inside);
        if (box.surface != 0) { break; }
        inside = max(inside, box.distance);
      }
      bin += select(vec2i(0, step.y), vec2i(step.x, 0), leave.x < leave.y);
      isLeaving = far >= span.far || any(bin < vec2i(0)) || any(bin > lastBin);
      near = far;
    }

    var hit = Nearest(0, 0);
    if (part.far >= 0) { hit = intersectWires(ray, index, lists, tile + cameraTile, corner, part); }
    if (box.surface != 0 && (hit.surface == 0 || box.distance < hit.distance)) { hit = box; }
    if (hit.surface != 0) { return hit; }
    if (isLeaving) {
      tile += vec2i(bin > lastBin) - vec2i(bin < vec2i(0));
      if (near >= span.far || any(tile < first) || any(tile > last)) { break; }
    }
    isEntering = isLeaving;
  }
  return Nearest(0, 0);
}

// Finds the lists of a layer in a tile.
fn listsOf(index: u32, tile: vec2i) -> Lists {
  let place = tile - frame.firstTile;
  let start = loose[frame.table + u32(place.y * frame.tileCount.x + place.x)];
  if (start <= ${EMPTY}) {
    isIncomplete = isIncomplete || start == ${NOT_LOADED};
    return Lists();
  }
  let header = start + looseLayers.list[index].place * ${TILE_HEADER};
  return Lists(loose[header], loose[header + 1], loose[header + 2], loose[header + 3],
               loose[header + 4], i32(loose[header + 5]), i32(loose[header + 6]),
               i32(loose[header + 7]), vec2u(loose[header + 8], loose[header + 9]));
}

// Whether there are wires in a bin, and whether there are boxes. If the layer only has one of
// them, both are the same.
fn marksOf(first: u32, hasBoth: bool, widthBits: u32, bin: vec2i) -> vec2<bool> {
  let place = (u32(bin.y) << (${TILE_BITS} - widthBits)) + u32(bin.x);
  let maps = select(1u, 2u, hasBoth);
  let at = first + (place / 32) * maps;
  let marks = vec2u(loose[at], loose[at + maps - 1]);
  return ((marks >> vec2u(place % 32)) & vec2u(1)) != vec2u(0);
}

// Finds the closest box in a bin that starts at the given corner. If there is none, returns how
// far the ray looks through boxes. See intersectBox.
fn intersectPieces(ray: Ray, index: u32, lists: Lists, bin: vec2i, corner: vec2f,
                   inside: f32) -> Nearest {
  let row = lists.firstRow + u32(bin.y);
  let end = loose[row + 1];
  let firstPiece = lists.firstPiece;
  // A corner has at most 29 bits, so the first one is all in the lower number of a piece, and the
  // column in the higher one.
  let cornerBits = lists.bins.x + lists.bins.y;
  let masks = (vec2u(1) << lists.bins) - 1;
  let columnShift = 2 * cornerBits + 1 - 32;
  let columnMask = (1u << (${TILE_BITS} - lists.bins.x)) - 1;

  // Find the first piece in this column or a later one.
  var next = loose[row];
  var count = end - next;
  while (count > 0) {
    let half = count / 2;
    let column = (loose[firstPiece + (next + half) * 2 + 1] >> columnShift) & columnMask;
    if (column < u32(bin.x)) {
      next += half + 1;
      count -= half + 1;
    } else {
      count = half;
    }
  }

  var nearest = Nearest(1e30, 0);
  var reach = 0.0;
  for (; next < end; next++) {
    let piece = pieceAt(firstPiece, next);
    if (((piece.y >> columnShift) & columnMask) != u32(bin.x)) { break; }
    if (isNetAlone() && netBit(piece.y) == 0) { continue; }
    let second = (piece.x >> cornerBits) | (piece.y << (32 - cornerBits));
    let low = vec2u(piece.x, piece.x >> lists.bins.x) & masks;
    let high = (vec2u(second, second >> lists.bins.x) & masks) + 1;
    let hit = intersectBox(ray, index, corner + vec2f(low), corner + vec2f(high), inside);
    if (hit.surface == 0) {
      reach = max(reach, hit.distance);
    } else if (hit.distance < nearest.distance) {
      nearest = Nearest(hit.distance, hit.surface | netBit(piece.y));
    }
  }
  if (nearest.surface == 0) { return Nearest(reach, 0); }
  return nearest;
}

// Whether everything else has faded away, so that rays have to go through it.
fn isNetAlone() -> bool {
  return HAS_NET && camera.others == 0;
}

// IS_NET if the second number of a wire or piece says that it is part of the highlighted net.
fn netBit(second: u32) -> u32 {
  if (!HAS_NET) { return 0; }
  return select(0u, IS_NET, ((frame.nets >> extractBits(second, ${NET_SHIFT}, 3)) & 1) != 0);
}

fn pieceAt(firstPiece: u32, index: u32) -> vec2u {
  return vec2u(loose[firstPiece + index * 2], loose[firstPiece + index * 2 + 1]);
}

// Visits the tracks that the ray passes over within the span. The corner is that of the tile.
fn intersectWires(ray: Ray, index: u32, lists: Lists, tile: vec2i, corner: vec2i,
                  span: Span) -> Nearest {
  let along = looseLayers.list[index].along;
  let across = 1 - along;
  let period = looseLayers.list[index].period;
  let offsetCount = looseLayers.list[index].offsetCount;
  let trackCount = looseLayers.list[index].trackCount;
  let halfWidth = looseLayers.list[index].halfWidth;

  let base = corner[across] + phaseOf(tile[across], lists.origin, period);
  let forward = ray.direction[across] > 0;
  let step = select(-1, 1, forward);
  // One unit more, so that rounding can't make the ray miss a track it only just touches.
  let margin = f32(step) * (halfWidth + 1);
  let enter = ray.origin[across] + span.near * ray.direction[across] - margin;
  let leave = ray.origin[across] + span.far * ray.direction[across] + margin;
  let highest = f32((trackCount - 1) / offsetCount);
  let first = i32(clamp(floor((enter - f32(base)) / f32(period)), 0, highest));
  var track = first * offsetCount + select(offsetCount - 1, 0, forward);

  for (; track >= 0 && track < trackCount; track += step) {
    let offset = track % offsetCount;
    let center = f32(base + (track / offsetCount) * period
                     + looseLayers.list[index].offsets[offset / 4][offset % 4]);
    if ((center - leave) * f32(step) > 0) { break; }
    let part = clipToAxis(ray, across, center - halfWidth, center + halfWidth, span);
    if (part.near > part.far) { continue; }
    let hit = intersectTrack(ray, index, lists, u32(track), center, corner[along], part);
    if (hit.surface != 0) { return hit; }
  }
  return Nearest(0, 0);
}

// Finds the first wire that the ray hits while it is over a track. Wires count from the origin.
fn intersectTrack(ray: Ray, index: u32, lists: Lists, track: u32, center: f32, origin: i32,
                  span: Span) -> Nearest {
  let first = loose[lists.firstTrack + track];
  let end = loose[lists.firstTrack + track + 1];
  if (first == end) { return Nearest(0, 0); }

  let along = looseLayers.list[index].along;
  let firstWire = lists.firstWire;
  let a = ray.origin[along] + span.near * ray.direction[along];
  let b = ray.origin[along] + span.far * ray.direction[along];

  // Find the last wire that starts at or before a.
  var found = first;
  var count = end - first;
  while (count > 1) {
    let half = count / 2;
    let goRight = f32(startOfWire(firstWire + (found + half) * 2) + origin) <= a;
    found = select(found, found + half, goRight);
    count = select(half, count - half, goRight);
  }

  // The ray hits that wire, or else the next one in its direction. If the camera is inside
  // the first wire, look through it. There can be any number of wires that have faded away.
  let forward = ray.direction[along] > 0;
  let isAlone = isNetAlone();
  for (var i = 0; i < 2 || isAlone; i++) {
    let place = firstWire + found * 2;
    let second = loose[place + 1];
    let ends = vec2i(startOfWire(place), i32(second & ${WIRE_END})) + origin;
    let low = f32(ends.x);
    let high = f32(ends.y);
    let isNear = select(high >= b, low <= b, forward);
    if (isAlone && !isNear && i > 0) { break; }
    let isSeen = !isAlone || netBit(second) != 0;
    if (isSeen && isNear && select(low <= a, high >= a, forward)) {
      var hit = Nearest(0, 0);
      if (second >= 0x80000000) {
        hit = intersectRun(ray, index, lists, center, ends, a);
      } else {
        hit = intersectWire(ray, index, center, ends);
      }
      if (hit.surface != 0) { return Nearest(hit.distance, hit.surface | netBit(second)); }
    }
    if (forward) {
      found++;
      if (found == end) { break; }
    } else {
      if (found == first) { break; }
      found--;
    }
  }
  return Nearest(0, 0);
}

fn startOfWire(place: u32) -> i32 {
  return i32(loose[place] & 0x7fffffff);
}

// Hits the first shape of a run at or after the point a along the track.
fn intersectRun(ray: Ray, index: u32, lists: Lists, center: f32, ends: vec2i, a: f32) -> Nearest {
  let step = lists.repeatStep;
  let length = lists.repeatLength;
  let last = (ends.y - ends.x - length) / step;
  let forward = ray.direction[looseLayers.list[index].along] > 0;
  // Count shapes from the one next to the camera, so that positions near it are exact.
  let nearby = clamp(-ends.x / step, 0, last);
  let start = f32(ends.x + nearby * step);
  let steps = select(floor((a - start) / f32(step)), ceil((a - start - f32(length)) / f32(step)),
                     forward);
  let next = select(-1, 1, forward);
  let found = clamp(nearby + i32(clamp(steps, -1e9, 1e9)), 0, last);
  // If the camera is inside the first shape, look through it.
  for (var i = found; i >= 0 && i <= last && abs(i - found) < 2; i += next) {
    let low = ends.x + i * step;
    let hit = intersectWire(ray, index, center, vec2i(low, low + length));
    if (hit.surface != 0) { return hit; }
  }
  return Nearest(0, 0);
}

fn intersectWire(ray: Ray, index: u32, center: f32, ends: vec2i) -> Nearest {
  let along = looseLayers.list[index].along;
  let halfWidth = looseLayers.list[index].halfWidth;
  var low = vec2f(center - halfWidth);
  var high = vec2f(center + halfWidth);
  low[along] = f32(ends.x);
  high[along] = f32(ends.y);
  return intersectBox(ray, index, low, high, 0);
}

// Hits a box of a layer. The ray looks through it if it enters it no later than at the distance
// "inside". Then this returns no surface, but the distance where the ray leaves the box.
fn intersectBox(ray: Ray, index: u32, lowCorner: vec2f, highCorner: vec2f,
                inside: f32) -> Nearest {
  let low = vec3f(lowCorner, looseLayers.list[index].bottom);
  let high = vec3f(highCorner, looseLayers.list[index].top);
  let a = (low - ray.origin) * ray.inverse;
  let b = (high - ray.origin) * ray.inverse;
  let near = min(a, b);
  let far = max(a, b);
  let axis = lastAxis(near);
  let distance = near[axis];
  let end = min(far.x, min(far.y, far.z)) * SEAL;
  if (distance > end || end < 0) { return Nearest(0, 0); }
  if (distance <= inside) { return Nearest(end, 0); }
  let layer = looseLayers.list[index].layer;
  return Nearest(distance, (layer + 1) | (sideFacing(ray.direction, axis) << 8));
}

// The axis with the largest value. A ray enters a box through the side it reaches last.
fn lastAxis(near: vec3f) -> u32 {
  let axis = select(0u, 1u, near.y > near.x);
  return select(axis, 2u, near.z > near[axis]);
}

// How wide a ray of the image is at a distance. The more rays a pixel has got, the finer the
// details that they can average.
fn widthAt(distance: f32) -> f32 {
  return distance * camera.pixelWidth / sqrt(f32(1 + camera.samples));
}

// The average of what a wide ray sees of the shapes outside the cells, up to the closest cell. It
// blends the layers by how much of them is covered around the ray. That treats them as independent of
// each other.
fn blendLayers(ray: Ray, width: f32, level: u32, noise: f32) -> Nearest {
  let isDown = ray.direction.z < 0;
  let entrance = select(2u, 1u, isDown);

  // A ray's footprint gets longer the flatter it hits the ground. It is half as wide as a pixel,
  // because images are averages of several rays per pixel.
  let steepness = abs(ray.direction.z) / length(ray.direction);
  let sideways = length(ray.direction.xy);
  let forward = select(vec2f(1, 0), ray.direction.xy / sideways, sideways > 1e-6);
  let along = forward * width / 2 / steepness;
  let across = vec2f(-forward.y, forward.x) * width / 2;
  let square = select(coverage.square, nearMaps.finest * f32(1u << level), level < nearMaps.count);

  // How far the ray gets along x and y for each unit that it goes up or down.
  let slopes = abs(ray.direction.xy * ray.inverse.z);
  // How much of the ray is left, and what the rest has hit.
  var open = 1.0;
  var color = vec3f(0);
  var distance = 0.0;
  var lowest = 0.0;
  // Metal is above the cells, but blocks like SRAMs also have layers beside and below them. So the ray
  // looks for cells once it gets to their height, unless something hides them.
  var cell = Nearest(1e30, 0);
  var hasSearched = false;
  for (var i = 0u; open > 0.01; i++) {
    let isLast = i == coverage.count;
    let place = min(i, coverage.count - 1);
    let index = select(place, coverage.count - 1 - place, isDown);
    let layer = coverage.list[index];
    let isAtCells = select(layer.bottom > block.bottom - HEIGHT_MARGIN,
                           layer.top < block.top + HEIGHT_MARGIN, isDown);
    if (!hasSearched && (isLast || isAtCells)) {
      hasSearched = true;
      let found = intersectRows(ray, noise, 1e30);
      if (found.surface != 0) { cell = found; }
    }
    if (isLast) { break; }
    let number = layer.layer & 0xff;
    let height = layer.top - layer.bottom;
    let enter = (select(layer.bottom, layer.top, isDown) - ray.origin.z) * ray.inverse.z;
    let leave = (select(layer.top, layer.bottom, isDown) - ray.origin.z) * ray.inverse.z;
    if (enter >= cell.distance) { continue; }
    let steps = clamp(ceil(height * length(slopes) / max(width, square)), 1, MAP_STEPS);
    // The walls that the ray passes in a step where everything is covered.
    let walls = layer.walls * slopes * height / steps;
    let sideX = sideFacing(ray.direction, 0);
    let sideY = sideFacing(ray.direction, 1);
    let both = max(walls.x + walls.y, 1e-9);
    let wallColor = (walls.x * litColor(number, sideX) + walls.y * litColor(number, sideY)) / both;
    let wallLight = (walls.x * lightOn(sideX) + walls.y * lightOn(sideY)) / both;
    let before = open;
    // The highest share on the ray's way so far.
    let first = coveredShare(ray, enter, index, level, along, across);
    var reached = first.x;
    if ((layer.coveredEnds & entrance) == 0) {
      let side = sideFacing(ray.direction, 2);
      color += open * reached * highlighted(litColor(number, side), lightOn(side), first);
      open *= 1 - reached;
    }
    for (var step = 1.0; step <= steps && open > 0.01; step += 1) {
      let at = mix(enter, leave, step / steps);
      if (at > cell.distance) { break; }
      let shares = coveredShare(ray, at, index, level, along, across);
      let share = shares.x;
      // The ray is between the shapes here, so the walls of small ones are in the rest of the square.
      // If shapes are larger than squares, the ray goes through a wall where the share rises.
      let small = share * (walls.x + walls.y) / max(1 - share, 1e-3);
      let large = (share - reached) / max(1 - reached, 1e-3);
      let hit = clamp(max(small, large), 0, 1);
      color += open * hit * highlighted(wallColor, wallLight, shares);
      open *= 1 - hit;
      reached = max(reached, share);
    }
    if (before >= 0.5 && open < 0.5) { distance = enter; }
    lowest = enter;
  }

  if (open == 1) { return cell; }
  // Between sparse shapes, the last layer is as good as any. They are all close to each other.
  if (distance == 0) { distance = min(cell.distance, lowest); }
  // Average colors are already as dark as they should be.
  var cellColor = shade(cell.surface);
  if (HAS_NET && (cell.surface & IS_COLUMN) == 0) {
    cellColor = highlightedSurface(cellColor, cell.surface);
  }
  color += open * cellColor;
  return Nearest(distance, columnColor(pow(color, vec3f(1 / 2.2))));
}

// The color of a layer where it covers a share of the ground, and the highlighted net another.
fn highlighted(color: vec3f, light: f32, shares: vec2f) -> vec3f {
  if (!HAS_NET) { return color; }
  let net = saturate(shares.y / max(shares.x, 1e-3));
  return mix(faded(color, camera.others), brighten(color, light, camera.glow), net);
}
// Which of the maps near the camera fits to a pixel of this width. If none does, it is their number.
fn nearLevelAt(width: f32, noise: f32) -> u32 {
  let level = log2(width * f32(${NEAR_PIXELS}) / nearMaps.finest) + (noise - 0.5) * LEVEL_MIX;
  return u32(clamp(level, 0, f32(nearMaps.count)));
}

// Whether one of the maps near the camera has everything that a ray passes.
fn hasNearMap(ray: Ray, layers: Span, level: u32) -> bool {
  return level < nearMaps.count
    && nearSlot(level, ray.origin.xy + layers.near * ray.direction.xy) != ${MISSING_BLOCK}
    && nearSlot(level, ray.origin.xy + layers.far * ray.direction.xy) != ${MISSING_BLOCK};
}

// The share of a layer that is covered around the point where a ray is at a distance, and the share that
// the highlighted net covers. The ray's footprint there is given by its two axes. If the wanted map near
// the camera isn't there yet, this takes a coarser one.
fn coveredShare(ray: Ray, distance: f32, index: u32, firstLevel: u32, along: vec2f,
                across: vec2f) -> vec2f {
  let map = coverage.list[index].layer >> 16;
  let ofNet = (coverage.list[index].layer >> 8) & 0xff;
  let point = ray.origin.xy + distance * ray.direction.xy;
  for (var level = firstLevel; level < nearMaps.count; level++) {
    let shares = nearShares(level, point, map, ofNet, along, across);
    if (shares.x >= 0) { return select(shares, shares.yy, isNetAlone()); }
  }
  let place = (point + vec2f(cameraCorner() - coverage.list[index].corner)) / coverage.size;
  if (any(place < vec2f(0)) || any(place > vec2f(1))) { return vec2f(0); }
  var shares = vec2f(0);
  shares.x = textureSampleGrad(coverageMaps, smoothly, place, map, along / coverage.size,
                               across / coverage.size).x;
  if (HAS_NET && ofNet > 0) {
    shares.y = textureSampleGrad(coverageMaps, smoothly, place, ofNet - 1, along / coverage.size,
                                 across / coverage.size).x;
  }
  return select(shares, shares.yy, isNetAlone());
}
fn litColor(layer: u32, side: u32) -> vec3f {
  return shade((layer + 1) | (side << 8));
}

// Interleaved gradient noise: neighbors get very different values, and others in the next frame.
fn noiseAt(place: vec2f) -> f32 {
  let pattern = 52.9829189 * fract(dot(place, vec2f(0.06711056, 0.00583715)));
  return fract(pattern + f32(camera.frame % 1024) * 0.618034);
}

// Follows a ray through a point of the image.
fn trace(point: vec2f) -> Nearest {
  let noise = noiseAt(floor(point));
  let line = rayThrough(point);
  var hasMaps = false;
  var width = 0.0;
  var level = 0u;
  if (coverage.count > 0) {
    let layers = clipToHeights(line, coverage.bottom, coverage.top, Span(0, 1e30));
    width = widthAt(layers.near);
    // Not by the width of this ray, because only those maps are there for sure.
    level = nearLevelAt(layers.near * camera.pixelWidth, noise);
    // While the camera rests, the finest maps of the whole layout are there even farther away.
    if (camera.samples > 0) { level = min(level, nearMaps.count - 1); }
    // Noise mixes shapes and maps around the distance where they change. It is the same for all rays
    // of a workgroup, because the GPU traces them together, and takes the time for both otherwise.
    let mixing = exp2((noiseAt(floor(point / ${WORKGROUP_SIZE})) - 0.5) * LEVEL_MIX);
    if (camera.samples == 0 && width > nearMaps.leastWidth * mixing) {
      hasMaps = hasNearMap(line, layers, level);
      // A finer one is as good, but a coarser one would be blurred.
      if (!hasMaps && level > 0 && hasNearMap(line, layers, level - 1)) {
        hasMaps = true;
        level--;
      }
    }
    hasMaps = layers.near <= layers.far
      && (hasMaps || width > coverage.square / SQUARE_PIXELS * mixing);
  }
  if (!hasMaps) {
    // Wires hide most of the cells, so look for them first.
    isIncomplete = false;
    let above = intersectOutside(line);
    // Maps are always there. They may be blurred, but have no holes.
    if (!isIncomplete || coverage.count == 0) {
      let cell = intersectRows(line, noise, above.distance);
      if (cell.surface != 0) { return cell; }
      return above;
    }
  }
  // Call this in one place only. Every call is compiled in again, which makes all rays slower.
  return blendLayers(line, width, level, noise);
}

// ---- Pass 1: one ray per pixel. Stores the distance and the surface.

@group(3) @binding(0) var output: texture_storage_2d<r32uint, write>;

@compute @workgroup_size(${WORKGROUP_SIZE}, ${WORKGROUP_SIZE})
fn traceMain(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= textureDimensions(output))) { return; }
  let nearest = trace(vec2f(id.xy) + camera.offset);
  textureStore(output, id.xy, vec4u(packHit(nearest, id.xy)));
}

// Many frames are kept, so a hit has to fit into 32 bits. The upper half is the logarithm of the
// distance. The lower half is the surface, or for average colors 5 bits per channel. Those are
// rounded up or down at random, so that averages of many rays are exact.
fn packHit(nearest: Nearest, pixel: vec2u) -> u32 {
  if (nearest.surface == 0) { return 0; }
  let distance = u32(clamp(log2(nearest.distance) * DISTANCE_STEPS, 0, 65535));
  if ((nearest.surface & IS_COLUMN) == 0) {
    return (distance << 16) | (nearest.surface & (IS_NET | 0x7ff));
  }
  let pattern = 52.9829189 * fract(dot(vec2f(pixel), vec2f(0.00583715, 0.06711056)));
  let noise = fract(pattern + f32(camera.frame % 1024) * vec3f(0.8191725, 0.6710436, 0.5497005));
  let color = vec3u(unpack4x8unorm(nearest.surface).xyz * 31 + noise * 0.999);
  return (distance << 16) | IS_PACKED_COLOR | (color.x << 10) | (color.y << 5) | color.z;
}

// ---- Pass 2: turns the stored surfaces into colors, and averages those of several frames.

// What the rays of the latest frames hit.
@group(3) @binding(0) var traced: texture_2d_array<u32>;

const BACKGROUND = vec3f(14, 17, 22) / 255;
// A linear color, with some of the background showing through.
fn faded(color: vec3f, share: f32) -> vec3f {
  return mix(pow(BACKGROUND, vec3f(2.2)), color, share);
}
${LIGHT}
fn layerColor(surface: u32) -> vec3f {
  return unpack4x8unorm(layers[(surface & 0xff) - 1].color).zyx;
}

// The color of a surface. It is linear, for averaging.
fn shade(surface: u32) -> vec3f {
  var color = BACKGROUND;
  if ((surface & IS_COLUMN) != 0) {
    color = unpack4x8unorm(surface).xyz;
  } else if (surface != 0) {
    color = layerColor(surface) * lightOn((surface >> 8) & 7);
  }
  return pow(color, vec3f(2.2));
}

// The same for what packHit has stored.
fn shadeHit(hit: u32) -> vec3f {
  if ((hit & IS_PACKED_COLOR) != 0) {
    let color = vec3f((vec3u(hit) >> vec3u(10, 5, 0)) & vec3u(31)) / 31;
    return faded(pow(color, vec3f(2.2)), camera.averages);
  }
  let color = shade(hit & 0x7ff);
  if ((hit & IS_COVERED) != 0) { return camera.covered * color; }
  return highlightedSurface(color, hit);
}

// The color of a surface, given that without a highlight. The background is always the same.
fn highlightedSurface(color: vec3f, surface: u32) -> vec3f {
  if (surface == 0) { return color; }
  if ((surface & IS_NET) == 0) { return faded(color, camera.others); }
  return brighten(color, lightOn((surface >> 8) & 7), camera.glow);
}
@vertex
fn fullScreen(@builtin(vertex_index) index: u32) -> @builtin(position) vec4f {
  // One triangle that covers the whole screen.
  return vec4f(f32(index & 1) * 4 - 1, f32(index >> 1) * 4 - 1, 0, 1);
}

// While the camera rests, the average gets more precise with every frame.
@fragment
fn refineMain(@builtin(position) position: vec4f) -> @location(0) vec4f {
  return vec4f(shadeHit(textureLoad(traced, vec2i(position.xy), camera.image, 0).x), 1);
}

// How far around a pixel's center the points are that count, in pixels.
const PIXEL_REACH = 0.5;
// Points this much closer or farther than the closest and farthest ones around a pixel are hidden.
const DEPTH_MARGIN = 0.002;

// While it moves, this uses the rays of the frames before, too. In each of them, about one ray went
// through what a pixel covers now. Nothing in the scene moves, so what it hit is still there, but it
// can be hidden by now.
@fragment
fn followMain(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let pixel = vec2i(position.xy);
  let size = vec2i(textureDimensions(traced));
  // The closest and the farthest point around the pixel.
  var low = 1e30;
  var high = 0.0;
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let around = clamp(pixel + vec2i(x, y), vec2i(0), size - 1);
      let distance = distanceOf(textureLoad(traced, around, camera.image, 0).x);
      low = min(low, distance);
      high = max(high, distance);
    }
  }
  let own = textureLoad(traced, pixel, camera.image, 0).x;
  let direction = rayThrough(position.xy).direction;
  let right = camera.right / dot(camera.right, camera.right);
  let up = camera.up / dot(camera.up, camera.up);
  let imageSize = vec2f(size);

  var color = shadeHit(own);
  var count = 1.0;
  for (var i = 0u; i < camera.oldCount; i++) {
    let old = camera.old[i];
    let offset = vec2f(old.offsetX, old.offsetY);
    // At an edge, the pixel has things at several distances in it. Each has moved another way, so
    // look for all of them. What lands in the pixel counts, which is one ray on average.
    var found = array(vec2i(-1), vec2i(-1), vec2i(-1));
    let distances = array(low, high, distanceOf(own));
    for (var guess = 0; guess < 3; guess++) {
      let there = placeOf(direction * distances[guess] + old.moved, old.right, old.up, old.forward);
      let at = vec2i(floor(there.xy * imageSize - offset + 0.5));
      if (there.z <= 0 || any(at < vec2i(0)) || any(at >= size)) { continue; }
      if (all(at == found[0]) || all(at == found[1])) { continue; }
      found[guess] = at;
      let hit = textureLoad(traced, at, old.image, 0).x;
      // Where that is in the image now.
      let place = 2 * (vec2f(at) + offset) / imageSize - 1;
      let ray = old.forward + place.x * old.right / dot(old.right, old.right)
        - place.y * old.up / dot(old.up, old.up);
      let here = placeOf(ray * distanceOf(hit) - old.moved, right, up, camera.forward);
      if (here.z < low * (1 - DEPTH_MARGIN) || here.z > high * (1 + DEPTH_MARGIN)
          || any(abs(here.xy * imageSize - position.xy) > vec2f(PIXEL_REACH))) { continue; }
      color += shadeHit(hit);
      count += 1;
    }
  }
  return vec4f(color / count, 1);
}

// Where a camera sees a point, as a share of the image, and at which distance.
fn placeOf(point: vec3f, right: vec3f, up: vec3f, forward: vec3f) -> vec3f {
  let depth = dot(point, forward);
  let place = vec2f(dot(point, right), dot(point, up)) / depth;
  return vec3f(0.5 + vec2f(0.5, -0.5) * place, depth);
}

// ---- Pass 3: shows the image.

@group(0) @binding(0) var older: texture_2d<f32>;
@group(0) @binding(1) var newer: texture_2d<f32>;
struct Mix { share: f32 }
@group(0) @binding(2) var<uniform> mixed: Mix;

@fragment
fn showMain(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let pixel = vec2i(position.xy);
  let color = mix(textureLoad(older, pixel, 0).xyz, textureLoad(newer, pixel, 0).xyz, mixed.share);
  return vec4f(pow(color, vec3f(1 / 2.2)), 1);
}

// ---- When layers are shown or hidden: averages the visible shapes of every cell into columns.

@group(2) @binding(0) var<storage, read_write> baked: array<Column>;
struct Baking {
  // Shapes on these rails are part of the highlighted net: 1 for the lower one, plus 2 for the upper
  // one. Less of all others can show, or these can be brighter, as in Camera.
  rails: u32,
  others: f32,
  glow: f32,
}
@group(2) @binding(1) var<uniform> baking: Baking;

// Rays per column from straight above, as many from below, and rays from each of TILTS.
const STRAIGHT_RAYS = 32u;
const TILTED_RAYS = 128u;

// Spreads points evenly over a square.
fn spread(i: u32) -> vec2f {
  return fract(0.5 + f32(i) * vec2f(0.7548777, 0.5698403));
}

// Follows a ray through a cell and its neighbors. Those differ from place to place, so
// mirrored copies of the cell stand in for them.
fn traceAmongCopies(ray: Ray, cell: Cell) -> Nearest {
  let span = clipToHeights(ray, cell.bottom, cell.top, Span(0, 1e30));
  let a = ray.origin.xy + span.near * ray.direction.xy;
  let b = ray.origin.xy + span.far * ray.direction.xy;
  let overhang = max(max(-cell.offset, cell.offset + cell.size - cell.space), vec2f(0));
  let first = vec2i(floor((min(a, b) - overhang) / cell.space));
  let last = vec2i(floor((max(a, b) + overhang) / cell.space));
  var nearest = Nearest(span.far, 0);
  for (var x = first.x; x <= last.x; x++) {
    for (var y = first.y; y <= last.y; y++) {
      let copy = vec2i(x, y);
      intersectShapes(ray, cell, vec2f(copy) * cell.space, (copy & vec2i(1)) != vec2i(0),
                      Span(span.near, nearest.distance), &nearest);
    }
  }
  return nearest;
}

// Directions that go down at the same angle, spread evenly around a circle.
fn tilted(i: u32, tilt: f32) -> vec3f {
  let angle = 6.2831853 * fract((f32(i) + 0.5) * 0.618034);
  return vec3f(sqrt(1 - tilt * tilt) * vec2f(cos(angle), sin(angle)), -tilt);
}

// Packs an average color. The sum has the number of rays in w.
fn packAverage(sum: vec4f, area: f32) -> u32 {
  let color = pow(sum.xyz / max(sum.w, 1), vec3f(1 / 2.2));
  return pack4x8unorm(vec4f(color, area / MAX_AREA));
}

@compute @workgroup_size(64)
fn bakeMain(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= arrayLength(&baked)) { return; }
  // Find the cell, the version and the place in its grid.
  var cellIndex = 0u;
  var count = arrayLength(&cells);
  while (count > 1) {
    let half = count / 2;
    let goRight = cells[cellIndex + half].firstColumn <= id.x;
    cellIndex = select(cellIndex, cellIndex + half, goRight);
    count = select(half, count - half, goRight);
  }
  let cell = cells[cellIndex];
  var index = i32(id.x - cell.firstColumn);
  var level = 0u;
  var grid = gridOf(cell, 0);
  while (index >= grid.x * grid.y) {
    index -= grid.x * grid.y;
    level++;
    grid = gridOf(cell, level);
  }
  let size = cell.space / vec2f(grid);
  let corner = vec2f(vec2i(index % grid.x, index / grid.x)) * size;
  let thickness = cell.top - cell.bottom + 1;

  var above = vec4f(0);
  var below = vec4f(0);
  var height = 0.0;
  for (var i = 0u; i < STRAIGHT_RAYS; i++) {
    let point = corner + spread(i) * size;
    let hit = traceAmongCopies(rayFrom(vec3f(point, cell.top + 1), vec3f(0, 0, -1)), cell);
    height += select(cell.top + 1 - hit.distance, cell.bottom, hit.surface == 0);
    above += unlit(hit.surface, 4);
    let upwards = tilted(i, TILTS[0]) * vec3f(1, 1, -1);
    let under = traceAmongCopies(rayFrom(vec3f(point, cell.bottom - 1), upwards), cell);
    if (under.surface != 0) {
      let light = lightOn((under.surface >> 8) & 7);
      below += vec4f(bakedColor(shade(under.surface), light, under.surface, shade(0)), 1);
    }
  }
  height /= f32(STRAIGHT_RAYS);
  baked[id.x].top = height;
  baked[id.x].above = packAverage(above, 0);
  baked[id.x].below = packAverage(below, MAX_AREA * below.w / f32(STRAIGHT_RAYS));

  // Seen at an angle, walls show as well, and hide some of what lies between them.
  for (var tilt = 0u; tilt < 2; tilt++) {
    // The colors that rays find on each side. Also how many rays would hit it if each side
    // had the same area as the faces that point up.
    var sums = array<vec4f, 5>();
    var expected = array<f32, 5>();
    for (var i = 0u; i < TILTED_RAYS; i++) {
      let direction = tilted(i, TILTS[tilt]);
      let point = vec3f(corner + spread(i) * size, height);
      let start = point - direction * (thickness / TILTS[tilt]);
      let hit = traceAmongCopies(rayFrom(start, direction), cell);
      let side = select((hit.surface >> 8) & 7, 4, hit.surface == 0);
      sums[side] += unlit(hit.surface, side);
      if (side == 4) {
        expected[sideFacing(direction, 0)] += abs(direction.x / direction.z);
        expected[sideFacing(direction, 1)] += abs(direction.y / direction.z);
        expected[4] += 1;
      }
    }
    for (var side = 0u; side < 5; side++) {
      let area = sums[side].w / max(expected[side], 1e-3);
      baked[id.x].tilted[tilt][side] = packAverage(sums[side], area);
    }
  }
}

// The color of a surface without light, and a 1 to count it. The background shows through
// gaps. It gets no light either, so cancel the light that it will get.
fn unlit(surface: u32, side: u32) -> vec4f {
  let ground = pow(BACKGROUND / lightOn(side), vec3f(2.2));
  if (surface == 0) { return vec4f(ground, 1); }
  return vec4f(bakedColor(pow(layerColor(surface), vec3f(2.2)), 1, surface, ground), 1);
}

fn bakedColor(color: vec3f, light: f32, surface: u32, ground: vec3f) -> vec3f {
  if (((surface / ON_LOW_RAIL) & baking.rails) == 0) { return mix(ground, color, baking.others); }
  return brighten(color, light, baking.glow);
}
`;
