import { TILE_BITS } from "./loose-layers";
import { BITS_OF, PHASE_OF, TURN_BACK } from "./sorter.wgsl";

/** Side of the blocks of squares that compressed textures consist of. */
export const BLOCK = 4;
/** Side of a workgroup, in blocks. */
export const WORKGROUP_BLOCKS = 8;

/**
 * Measures which share of every square of a map is covered. `measure` draws some tiles on the
 * finest version of a map, from their sorted shapes, and `halve` makes each coarser version from the
 * one before.
 */
export const COVERAGE_WGSL = /* wgsl */ `
// Whether the texture is compressed to 4 bits per square. Otherwise a square takes 8.
override COMPRESSED = true;

// Most boxes per bin to look at. Bins are about 16 wires wide, so they have at most about 64,
// unless many overlap.
const MAX_BOXES = 256u;

// Lengths are in grid units, and positions count from the corner of the tile.
struct Sizes {
  // Size of this version of the map, in blocks of ${BLOCK} x ${BLOCK} squares.
  blocks: vec2u,
  // Numbers per row of the texture's data.
  stride: u32,
  // Squares are 2 ** squareBits units wide, and bins 2 ** binBits.
  squareBits: u32,
  // Where the map starts, in blocks from the corner of the first site.
  corner: vec2i,
  binBits: u32,
  hasWires: u32,
  hasBoxes: u32,
  // The axis that the wires run along, and where their tracks are.
  along: u32,
  origin: i32,
  period: i32,
  width: i32,
  offsetCount: u32,
  tracksPerTile: u32,
  repeatLength: i32,
  repeatStep: i32,
  // The lower edges of the tracks in a period.
  @align(16) edges: array<vec4i, 4>,
  // The squares that are being added up: the first one, from the map's corner, and how many there are.
  region: vec4i,
}
@group(0) @binding(0) var<uniform> sizes: Sizes;
// The sorted wires and boxes of the tiles. SortedWires and SortedBoxes have the format.
@group(0) @binding(1) var<storage, read> tracks: array<u32>;
@group(0) @binding(2) var<storage, read> wires: array<vec2u>;
@group(0) @binding(3) var<storage, read> binRows: array<u32>;
@group(0) @binding(4) var<storage, read> pieces: array<vec2u>;
// Versions of the map with 16 bits per square, row by row: the one before, and the next one.
@group(0) @binding(5) var<storage, read> finer: array<u32>;
@group(0) @binding(6) var<storage, read_write> coarser: array<u32>;
@group(0) @binding(7) var<storage, read_write> texture: array<u32>;
@group(0) @binding(8) var<storage, read> tiles: array<vec2i>;
// Which share of each square in the region is covered, where FULL is all of it.
@group(0) @binding(9) var<storage, read_write> sums: array<atomic<u32>>;
const FULL = 16777216.0;
// For addTiles and pack: where each tile is, and its number in the lists. For addCopies, two for each
// tile of a copy: where the macro's corner is, how it is turned and the number of the tile, and then
// the box that the macro has in the tile, from the macro's corner.
@group(0) @binding(10) var<storage, read> places: array<vec4i>;
${BITS_OF}
${PHASE_OF}
${TURN_BACK}
// The tile that is being drawn: its number, and where its first period of tracks begins.
var<private> tile: u32;
var<private> phase: i32;

fn startOfWire(i: u32) -> i32 { return i32(wires[i].x & 0x7fffffff); }

// How much of a run is covered from its start to a point.
fn coveredUpTo(point: i32) -> i32 {
  let steps = point / sizes.repeatStep;
  return steps * sizes.repeatLength + min(point - steps * sizes.repeatStep, sizes.repeatLength);
}

// How much of a track is covered between two points.
fn coveredOnTrack(track: u32, low: i32, high: i32) -> i32 {
  let end = tracks[track + 1];
  // Find the last wire that starts at or before the first point.
  var found = tracks[track];
  var count = end - found;
  while (count > 1) {
    let half = count / 2;
    let goRight = startOfWire(found + half) <= low;
    found = select(found, found + half, goRight);
    count = select(half, count - half, goRight);
  }
  var sum = 0;
  for (; found < end; found++) {
    let start = startOfWire(found);
    if (start >= high) { break; }
    let first = max(low, start) - start;
    let last = min(high, i32(wires[found].y & 0x7fffffff)) - start;
    if (first >= last) { continue; }
    let isRun = wires[found].y >= 0x80000000;
    sum += select(last - first, coveredUpTo(last) - coveredUpTo(first), isRun);
  }
  return sum;
}

fn areaOfWires(low: vec2i, high: vec2i) -> f32 {
  if (sizes.hasWires == 0) { return 0; }
  let across = 1 - sizes.along;
  var area = 0.0;
  let firstPeriod = max(low[across] - phase - sizes.edges[0].x - sizes.width, 0) / sizes.period;
  let firstTrack = tile * sizes.tracksPerTile;
  // The last tracks of the period before can reach into this one.
  var track = u32(max(firstPeriod - 1, 0)) * sizes.offsetCount;
  for (; track < sizes.tracksPerTile; track++) {
    let offset = track % sizes.offsetCount;
    let edge = phase + i32(track / sizes.offsetCount) * sizes.period
      + sizes.edges[offset / 4][offset % 4];
    if (edge >= high[across]) { break; }
    let width = min(high[across], edge + sizes.width) - max(low[across], edge);
    if (width <= 0) { continue; }
    let covered = coveredOnTrack(firstTrack + track, low[sizes.along], high[sizes.along]);
    area += f32(width) * f32(covered);
  }
  return area;
}

// The boxes in the bin that is being looked at, as their lower and upper corners.
var<private> boxes: array<vec4i, MAX_BOXES>;

// Finds the boxes of a bin, cut to an area. Returns how many there are.
fn findBoxes(bin: vec2u, low: vec2i, high: vec2i) -> u32 {
  let bits = sizes.binBits;
  let firstColumnBit = 4 * bits + 1;
  let row = (tile << (${TILE_BITS} - bits)) + bin.y;
  let end = binRows[row + 1];
  // Find the first piece in this column or a later one.
  var next = binRows[row];
  var count = end - next;
  while (count > 0) {
    let half = count / 2;
    if (bitsOf(pieces[next + half], firstColumnBit, 64 - firstColumnBit) < bin.x) {
      next += half + 1;
      count -= half + 1;
    } else {
      count = half;
    }
  }
  let corner = vec2i(bin << vec2u(bits));
  var found = 0u;
  for (; next < end && found < MAX_BOXES; next++) {
    let piece = pieces[next];
    if (bitsOf(piece, firstColumnBit, 64 - firstColumnBit) != bin.x) { break; }
    let first = vec2u(bitsOf(piece, 0, bits), bitsOf(piece, bits, bits));
    let last = vec2u(bitsOf(piece, 2 * bits, bits), bitsOf(piece, 3 * bits, bits));
    let box = vec4i(max(corner + vec2i(first), low), min(corner + vec2i(last) + 1, high));
    if (all(box.xy < box.zw)) {
      boxes[found] = box;
      found++;
    }
  }
  return found;
}

// The area of a square's boxes, without what wires cover, too. Boxes can overlap each other, so
// this goes through the area from edge to edge.
fn areaOfBoxes(low: vec2i, high: vec2i) -> f32 {
  if (sizes.hasBoxes == 0) { return 0; }
  let bits = vec2u(sizes.binBits);
  let lastBin = vec2u(high - 1) >> bits;
  let firstBin = vec2u(low) >> bits;
  var area = 0.0;
  for (var row = firstBin.y; row <= lastBin.y; row++) {
    for (var column = firstBin.x; column <= lastBin.x; column++) {
      let count = findBoxes(vec2u(column, row), low, high);
      var y = low.y;
      while (count > 0 && y < high.y) {
        // The same boxes reach across this strip from its bottom to its top.
        var top = high.y;
        for (var i = 0u; i < count; i++) {
          if (boxes[i].y > y) { top = min(top, boxes[i].y); }
          if (boxes[i].w > y) { top = min(top, boxes[i].w); }
        }
        var x = low.x;
        while (x < high.x) {
          var reach = x;
          var next = high.x;
          for (var i = 0u; i < count; i++) {
            if (boxes[i].y > y || boxes[i].w <= y) { continue; }
            if (boxes[i].x <= x) { reach = max(reach, boxes[i].z); }
            else { next = min(next, boxes[i].x); }
          }
          if (reach > x) {
            area += f32(reach - x) * f32(top - y) - areaOfWires(vec2i(x, y), vec2i(reach, top));
            x = reach;
          } else {
            x = next;
          }
        }
        y = top;
      }
    }
  }
  return area;
}

// Draws the blocks of one tile, whose number is z.
@compute @workgroup_size(${WORKGROUP_BLOCKS}, ${WORKGROUP_BLOCKS})
fn measure(@builtin(global_invocation_id) id: vec3u) {
  let blockBits = ${TILE_BITS - Math.log2(BLOCK)} - sizes.squareBits;
  let block = (tiles[id.z] << vec2u(blockBits)) - sizes.corner + vec2i(id.xy);
  if (any(id.xy >= vec2u(1u << blockBits)) || any(block < vec2i(0))
      || any(vec2u(block) >= sizes.blocks)) { return; }
  startTile(id.z);
  var shares: array<f32, 16>;
  for (var i = 0u; i < 16; i++) {
    let square = id.xy * ${BLOCK} + vec2u(i % ${BLOCK}, i / ${BLOCK});
    let low = vec2i(square << vec2u(sizes.squareBits));
    let high = low + (1i << sizes.squareBits);
    shares[i] = min(shareOf(low, high), 1);
  }
  store(vec2u(block), &shares);
}

fn startTile(number: u32) {
  tile = number;
  if (sizes.hasWires != 0) {
    phase = phaseOf(tiles[tile][1 - sizes.along], sizes.origin, sizes.period);
  }
}

// How much of a square the shapes cover that are in a part of it.
fn shareOf(low: vec2i, high: vec2i) -> f32 {
  let size = f32(1u << sizes.squareBits);
  return (areaOfWires(low, high) + areaOfBoxes(low, high)) / (size * size);
}

fn addShare(square: vec2i, share: f32) {
  let at = square - sizes.region.xy;
  if (any(at < vec2i(0)) || any(at >= sizes.region.zw)) { return; }
  atomicAdd(&sums[at.y * sizes.region.z + at.x], u32(share * FULL + 0.5));
}

// Adds what the design has in some tiles. The number of the place is z.
@compute @workgroup_size(${WORKGROUP_BLOCKS}, ${WORKGROUP_BLOCKS})
fn addTiles(@builtin(global_invocation_id) id: vec3u) {
  let tileBits = vec2u(${TILE_BITS} - sizes.squareBits);
  if (any(id.xy >= vec2u(1) << tileBits)) { return; }
  let place = places[id.z];
  startTile(u32(place.z));
  let low = vec2i(id.xy << vec2u(sizes.squareBits));
  let square = (place.xy << tileBits) - sizes.corner * ${BLOCK} + vec2i(id.xy);
  addShare(square, shareOf(low, low + (1i << sizes.squareBits)));
}

// Adds what copies of a macro have in some of its tiles. The number of the place is z.
@compute @workgroup_size(${WORKGROUP_BLOCKS}, ${WORKGROUP_BLOCKS})
fn addCopies(@builtin(global_invocation_id) id: vec3u) {
  let copy = places[id.z * 2];
  let part = places[id.z * 2 + 1];
  let bits = vec2u(sizes.squareBits);
  let mapCorner = (sizes.corner * ${BLOCK}) << bits;
  // The box in the design.
  let a = turn(copy.z, part.xy) + copy.xy;
  let b = turn(copy.z, part.zw) + copy.xy;
  let square = ((min(a, b) - mapCorner) >> bits) + vec2i(id.xy);
  let corner = mapCorner + (square << bits);
  if (any(corner >= max(a, b))) { return; }
  // The square, as seen from the macro.
  let c = turnBack(copy.z, corner - copy.xy);
  let d = turnBack(copy.z, corner + (1i << sizes.squareBits) - copy.xy);
  startTile(u32(copy.w));
  let tileCorner = tiles[tile] << vec2u(${TILE_BITS});
  let low = max(min(c, d), part.xy) - tileCorner;
  let high = min(max(c, d), part.zw) - tileCorner;
  if (any(low >= high)) { return; }
  addShare(square, shareOf(low, high));
}

// Stores the sums as the blocks of some tiles. The number of the place is z.
@compute @workgroup_size(${WORKGROUP_BLOCKS}, ${WORKGROUP_BLOCKS})
fn pack(@builtin(global_invocation_id) id: vec3u) {
  let blockBits = ${TILE_BITS - Math.log2(BLOCK)} - sizes.squareBits;
  let block = (places[id.z].xy << vec2u(blockBits)) - sizes.corner + vec2i(id.xy);
  if (any(id.xy >= vec2u(1u << blockBits)) || any(block < vec2i(0))
      || any(vec2u(block) >= sizes.blocks)) { return; }
  var shares: array<f32, 16>;
  for (var i = 0; i < 16; i++) {
    let at = block * ${BLOCK} + vec2i(i % ${BLOCK}, i / ${BLOCK}) - sizes.region.xy;
    shares[i] = min(f32(atomicLoad(&sums[at.y * sizes.region.z + at.x])) / FULL, 1);
  }
  store(vec2u(block), &shares);
}

@compute @workgroup_size(${WORKGROUP_BLOCKS}, ${WORKGROUP_BLOCKS})
fn halve(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= sizes.blocks)) { return; }
  var shares: array<f32, 16>;
  for (var i = 0u; i < 16; i++) {
    let square = id.xy * ${BLOCK} + vec2u(i % ${BLOCK}, i / ${BLOCK});
    let pair = finer[square.y * sizes.blocks.x * ${BLOCK / 2} + square.x / 2];
    shares[i] = unpack2x16unorm(pair)[square.x % 2];
  }
  store(id.xy, &shares);
}

fn store(block: vec2u, shares: ptr<function, array<f32, 16>>) {
  for (var row = 0u; row < 2; row++) {
    var pair = vec2f(0);
    for (var i = 0u; i < 2; i++) {
      let first = row * 8 + i * 2;
      pair[i] = ((*shares)[first] + (*shares)[first + 1] + (*shares)[first + 4]
                 + (*shares)[first + 5]) / 4;
    }
    coarser[(block.y * 2 + row) * sizes.blocks.x + block.x] = pack2x16unorm(pair);
  }
  if (COMPRESSED) {
    let packed = compress(shares);
    let at = block.y * sizes.stride + block.x * 2;
    texture[at] = packed.x;
    texture[at + 1] = packed.y;
    return;
  }
  for (var row = 0u; row < ${BLOCK}; row++) {
    let first = row * ${BLOCK};
    texture[(block.y * ${BLOCK} + row) * sizes.stride + block.x] = pack4x8unorm(
      vec4f((*shares)[first], (*shares)[first + 1], (*shares)[first + 2], (*shares)[first + 3]));
  }
}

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
