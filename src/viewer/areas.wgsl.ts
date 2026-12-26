import { TILE_BITS, WIRE_END } from "./loose-layers";
import { PHASE_OF, TURN_BACK } from "./sorter.wgsl";

/**
 * Measures how much of 4 x 4 squares the shapes of a layer cover that are in one tile. Positions count
 * from the corner of the tile. `layer` is a struct with what `Sizes` in the shader for maps has about
 * tracks.
 *
 * The shader has to set `shapes`, and needs these functions for the lists of the tile:
 * `startOfTrack` and `startOfRow` return the first wire of a track and the first piece in a row of bins,
 * and `wireAt` and `pieceAt` the shapes. SortedWires and SortedBoxes have the format. `isCounted` tells
 * from the second number of a shape whether it counts.
 */
export const measureAreas = (layer: string) => /* wgsl */ `
// What a layer has in the tile.
struct Shapes {
  hasWires: bool,
  hasBoxes: bool,
  // Bins are 2 ** x units wide and 2 ** y high.
  bins: vec2u,
  // Where the first period of tracks begins.
  phase: i32,
  // Runs are rows of equal shapes that are this long and one step apart.
  repeatLength: i32,
  repeatStep: i32,
}
var<private> shapes: Shapes;

// The squares that are being measured, and which area of each is covered, as covered[y][x].
var<private> corner: vec2i;
var<private> size: i32;
var<private> covered: mat4x4f;
${PHASE_OF}
${TURN_BACK}
// Measures the squares from this corner on, but only what is between two others.
fn measureSquares(squares: vec2i, width: i32, lowest: vec2i, highest: vec2i) {
  corner = squares;
  size = width;
  covered = mat4x4f();
  let low = max(corner, lowest);
  let high = min(corner + 4 * size, highest);
  if (any(low >= high)) { return; }
  if (shapes.hasWires) { addWires(low, high, 1); }
  if (shapes.hasBoxes) { addBoxes(low, high); }
}

// The same for squares of the design, as seen from a copy of a macro. They count from the copy's
// corner. squareInCopy tells which ones they are then.
fn measureCopy(squares: vec2i, width: i32, orientation: i32, box: vec4i, tileCorner: vec2i) {
  let a = turnBack(orientation, squares);
  let b = turnBack(orientation, squares + 4 * width);
  measureSquares(min(a, b) - tileCorner, width, box.xy, box.zw);
}

fn squareInCopy(orientation: i32, square: vec2u) -> vec2u {
  // Turns around the middle of the squares, in halves of them.
  return vec2u((turnBack(orientation, 2 * vec2i(square) - 3) + 3) / 2);
}

// Where the squares start or end along an axis, cut to an area. The first one starts at place 0.
fn edgesFrom(place: i32, axis: u32, low: vec2i, high: vec2i) -> vec4i {
  let edges = vec4i(corner[axis]) + size * (vec4i(0, 1, 2, 3) + place);
  return clamp(edges, vec4i(low[axis]), vec4i(high[axis]));
}

fn startOfWire(i: u32) -> i32 { return i32(wireAt(i).x & 0x7fffffff); }

// How much of a run is covered from its start to some points.
fn coveredUpTo(points: vec4i) -> vec4i {
  let steps = points / shapes.repeatStep;
  return steps * shapes.repeatLength
    + min(points - steps * shapes.repeatStep, vec4i(shapes.repeatLength));
}

// How much of a track is covered between these places. They are in ascending order.
fn coveredOnTrack(track: u32, starts: vec4i, ends: vec4i) -> vec4i {
  let end = startOfTrack(track + 1);
  // Find the last wire that starts at or before the first place.
  var found = startOfTrack(track);
  var count = end - found;
  while (count > 1) {
    let half = count / 2;
    let goRight = startOfWire(found + half) <= starts.x;
    found = select(found, found + half, goRight);
    count = select(half, count - half, goRight);
  }
  var sum = vec4i(0);
  for (; found < end; found++) {
    let wire = wireAt(found);
    let start = i32(wire.x & 0x7fffffff);
    if (start >= ends.w) { break; }
    if (!isCounted(wire.y)) { continue; }
    let length = vec4i(i32(wire.y & ${WIRE_END}) - start);
    let first = clamp(starts - start, vec4i(0), length);
    let last = clamp(ends - start, vec4i(0), length);
    let isRun = wire.y >= 0x80000000;
    sum += select(last - first, coveredUpTo(last) - coveredUpTo(first), isRun);
  }
  return sum;
}

// Adds what wires cover of an area, or takes it away if the sign is -1.
fn addWires(low: vec2i, high: vec2i, sign: f32) {
  let along = ${layer}.along;
  let across = 1 - along;
  let starts = edgesFrom(0, along, low, high);
  let ends = edgesFrom(1, along, low, high);
  let bottoms = edgesFrom(0, across, low, high);
  let tops = edgesFrom(1, across, low, high);
  let start = low[across] - shapes.phase - ${layer}.edges[0].x - ${layer}.width;
  let firstPeriod = max(start, 0) / ${layer}.period;
  // The last tracks of the period before can reach into this one.
  var track = u32(max(firstPeriod - 1, 0)) * ${layer}.offsetCount;
  for (; track < ${layer}.tracksPerTile; track++) {
    let offset = track % ${layer}.offsetCount;
    let edge = shapes.phase + i32(track / ${layer}.offsetCount) * ${layer}.period
      + ${layer}.edges[offset / 4][offset % 4];
    if (edge >= high[across]) { break; }
    if (edge + ${layer}.width <= low[across]) { continue; }
    let widths = sign * vec4f(max(min(tops, vec4i(edge + ${layer}.width))
                                    - max(bottoms, vec4i(edge)), vec4i(0)));
    let lengths = vec4f(coveredOnTrack(track, starts, ends));
    if (along == 0) {
      for (var y = 0; y < 4; y++) { covered[y] += widths[y] * lengths; }
    } else {
      for (var y = 0; y < 4; y++) { covered[y] += lengths[y] * widths; }
    }
  }
}

// Adds what boxes cover of an area, without what wires cover, too. Boxes don't overlap each other.
fn addBoxes(low: vec2i, high: vec2i) {
  let hasBoth = any(covered[0] + covered[1] + covered[2] + covered[3] > vec4f(0));
  // A corner has at most 29 bits, so the first one is all in the lower number of a piece, and the
  // column in the higher one.
  let bits = shapes.bins;
  let cornerBits = bits.x + bits.y;
  let masks = (vec2u(1) << bits) - 1;
  let columnShift = 2 * cornerBits + 1 - 32;
  let columnMask = (1u << (${TILE_BITS} - bits.x)) - 1;
  let firstBin = vec2u(low) >> bits;
  let lastBin = vec2u(high - 1) >> bits;
  for (var row = firstBin.y; row <= lastBin.y; row++) {
    let end = startOfRow(row + 1);
    // Find the first piece in this column or a later one.
    var next = startOfRow(row);
    var count = end - next;
    while (count > 0) {
      let half = count / 2;
      if (((pieceAt(next + half).y >> columnShift) & columnMask) < firstBin.x) {
        next += half + 1;
        count -= half + 1;
      } else {
        count = half;
      }
    }
    for (; next < end; next++) {
      let piece = pieceAt(next);
      let column = (piece.y >> columnShift) & columnMask;
      if (column > lastBin.x) { break; }
      if (!isCounted(piece.y)) { continue; }
      let bin = vec2i(vec2u(column, row) << bits);
      let second = (piece.x >> cornerBits) | (piece.y << (32 - cornerBits));
      let first = vec2u(piece.x, piece.x >> bits.x) & masks;
      let last = vec2u(second, second >> bits.x) & masks;
      let lowest = max(bin + vec2i(first), low);
      let highest = min(bin + vec2i(last) + 1, high);
      if (any(lowest >= highest)) { continue; }
      let widths = vec4f(edgesFrom(1, 0, lowest, highest) - edgesFrom(0, 0, lowest, highest));
      let heights = vec4f(edgesFrom(1, 1, lowest, highest) - edgesFrom(0, 1, lowest, highest));
      for (var y = 0; y < 4; y++) { covered[y] += heights[y] * widths; }
      if (hasBoth) { addWires(lowest, highest, -1); }
    }
  }
}
`;

/** Packs shares of squares, from 0 to 1, for textures. */
export const COMPRESS = /* wgsl */ `
// Packs 16 values in the format BC4: the highest and lowest one with 8 bits, and then 3 bits per
// value, which choose one of these or of six values between them.
fn compress(shares: ptr<function, array<f32, 16>>) -> vec2u {
  var low = 1.0;
  var high = 0.0;
  for (var i = 0u; i < 16; i++) {
    low = min(low, (*shares)[i]);
    high = max(high, (*shares)[i]);
  }
  let ends = vec2u(round(vec2f(high, low) * 255));
  var packed = vec2u(ends.x | (ends.y << 8), 0);
  if (ends.x == ends.y) { return packed; }
  let exact = vec2f(ends) / 255;
  for (var i = 0u; i < 16; i++) {
    let step = u32(round(saturate((exact.x - (*shares)[i]) / (exact.x - exact.y)) * 7));
    // 0 is the highest value, 1 the lowest, and those from 2 on go down from the highest.
    let choice = select(select(step + 1, 1u, step == 7), 0u, step == 0);
    let bit = 16 + i * 3;
    if (bit < 32) {
      packed.x |= choice << bit;
      if (bit > 29) { packed.y |= choice >> (32 - bit); }
    } else {
      packed.y |= choice << (bit - 32);
    }
  }
  return packed;
}
`;
