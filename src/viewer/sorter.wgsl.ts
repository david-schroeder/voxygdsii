import { TILE_BITS } from "./loose-layers";

/** Elements per workgroup. Larger lists are split into blocks of this size. */
export const BLOCK_SIZE = 256;
/** Workgroups along x. Longer lists continue along y, because WebGPU limits both. */
export const DISPATCH_WIDTH = 16384;

/** Reads bits of a 64-bit number, like `bitsOf` in `loose-layers.ts`. */
export const BITS_OF = /* wgsl */ `
fn bitsOf(value: vec2u, first: u32, count: u32) -> u32 {
  var bits = value.x;
  if (first >= 32) {
    bits = value.y >> (first - 32);
  } else if (first > 0) {
    bits = (value.x >> first) | (value.y << (32 - first));
  }
  return select(bits & ((1u << (count & 31)) - 1), bits, count >= 32);
}
`;

/** Where the tracks of a tile are. The same as `firstPeriodOf` in `loose-layers.ts`. */
export const PHASE_OF = /* wgsl */ `
// Where the first period of a tile begins, from the edge of the tile. The tile and the origin of
// the tracks count from the corner of the first site.
fn phaseOf(tile: i32, origin: i32, period: i32) -> i32 {
  let distance = ((tile << ${TILE_BITS}) - origin) % period;
  return -select(distance, distance + period, distance < 0) - period;
}
`;

/** Mirrors and turns points. The same as `turn` and `turnBack` in `walk.ts`. */
export const TURN_BACK = /* wgsl */ `
// The lowest two bits of an orientation have the number of quarter turns, and the next one is set
// if the y axis is mirrored before that.
fn turn(orientation: i32, point: vec2i) -> vec2i {
  let mirrored = vec2i(point.x, select(point.y, -point.y, (orientation & 4) != 0));
  let turned = select(mirrored, vec2i(-mirrored.y, mirrored.x), (orientation & 1) != 0);
  return select(turned, -turned, (orientation & 2) != 0);
}

fn turnBack(orientation: i32, point: vec2i) -> vec2i {
  let half = select(point, -point, (orientation & 2) != 0);
  let turned = select(half, vec2i(half.y, -half.x), (orientation & 1) != 0);
  return vec2i(turned.x, select(turned.y, -turned.y, (orientation & 4) != 0));
}
`;

const BLOCK_INDEX = /* wgsl */ `
fn blockIndex(workgroup: vec3u) -> u32 { return workgroup.y * ${DISPATCH_WIDTH} + workgroup.x; }
`;

/**
 * Replaces every value of a list by the sum of the values before it. "Sum" can be anything
 * that combines two values, like a maximum. Lists that are too long for one workgroup are
 * summed up by blocks first ("up"), then the sums before each block are added ("down").
 */
export const scanShader = (type: string, zero: string, combine: string) => /* wgsl */ `
struct Size { count: u32 }
@group(0) @binding(0) var<uniform> size: Size;
@group(0) @binding(1) var<storage, read_write> values: array<${type}>;
@group(0) @binding(2) var<storage, read_write> blocks: array<${type}>;
${BLOCK_INDEX}
var<workgroup> sums: array<array<${type}, ${BLOCK_SIZE}>, 2>;

fn combine(a: ${type}, b: ${type}) -> ${type} { ${combine} }

// Replaces sums[0] by the running totals and returns this invocation's one.
fn runningTotal(i: u32) -> ${type} {
  var front = 0u;
  for (var step = 1u; step < ${BLOCK_SIZE}; step *= 2) {
    var sum = sums[front][i];
    if (i >= step) { sum = combine(sums[front][i - step], sum); }
    sums[1 - front][i] = sum;
    workgroupBarrier();
    front = 1 - front;
  }
  return sums[front][i];
}

@compute @workgroup_size(${BLOCK_SIZE})
fn up(@builtin(local_invocation_index) i: u32, @builtin(workgroup_id) workgroup: vec3u) {
  let block = blockIndex(workgroup);
  if (block * ${BLOCK_SIZE} >= size.count) { return; }
  let at = block * ${BLOCK_SIZE} + i;
  var value = ${zero};
  if (at < size.count) { value = values[at]; }
  sums[0][i] = value;
  workgroupBarrier();
  let total = runningTotal(i);
  if (i == ${BLOCK_SIZE - 1}) { blocks[block] = total; }
}

@compute @workgroup_size(${BLOCK_SIZE})
fn down(@builtin(local_invocation_index) i: u32, @builtin(workgroup_id) workgroup: vec3u) {
  let block = blockIndex(workgroup);
  if (block * ${BLOCK_SIZE} >= size.count) { return; }
  let at = block * ${BLOCK_SIZE} + i;
  var value = blocks[block];
  if (i > 0) {
    value = ${zero};
    if (at - 1 < size.count) { value = values[at - 1]; }
  }
  sums[0][i] = value;
  workgroupBarrier();
  let total = runningTotal(i);
  if (at < size.count) { values[at] = total; }
}
`;

/**
 * One round of a radix sort: moves 64-bit numbers so that they are sorted by four of their
 * bits. Numbers with the same bits keep their order, so sorting by the lowest bits first and
 * the highest last sorts by all of them.
 */
export const RADIX_SHADER = /* wgsl */ `
struct Round { count: u32, blocks: u32, shift: u32 }
@group(0) @binding(0) var<uniform> round: Round;
@group(0) @binding(1) var<storage, read> source: array<vec2u>;
@group(0) @binding(2) var<storage, read_write> sorted: array<vec2u>;
// For each digit, then each block: how many numbers have it. After summing up, where they go.
@group(0) @binding(3) var<storage, read_write> places: array<u32>;
${BLOCK_INDEX}
fn digitOf(value: vec2u) -> u32 {
  let shift = round.shift;
  if (shift >= 32) { return (value.y >> (shift - 32)) & 15; }
  if (shift <= 28) { return (value.x >> shift) & 15; }
  return ((value.x >> shift) | (value.y << (32 - shift))) & 15;
}

var<workgroup> counts: array<atomic<u32>, 16>;

@compute @workgroup_size(${BLOCK_SIZE})
fn count(@builtin(local_invocation_index) i: u32, @builtin(workgroup_id) workgroup: vec3u) {
  let block = blockIndex(workgroup);
  if (block >= round.blocks) { return; }
  let at = block * ${BLOCK_SIZE} + i;
  if (at < round.count) { atomicAdd(&counts[digitOf(source[at])], 1); }
  workgroupBarrier();
  if (i < 16) { places[i * round.blocks + block] = atomicLoad(&counts[i]); }
}

// How often each digit occurs before an element of the block, in 8 bits per digit.
var<workgroup> before: array<array<vec4u, ${BLOCK_SIZE}>, 2>;

@compute @workgroup_size(${BLOCK_SIZE})
fn scatter(@builtin(local_invocation_index) i: u32, @builtin(workgroup_id) workgroup: vec3u) {
  let block = blockIndex(workgroup);
  if (block >= round.blocks) { return; }
  let at = block * ${BLOCK_SIZE} + i;
  var value = vec2u(0);
  if (at < round.count) { value = source[at]; }
  let digit = digitOf(value);

  var one = vec4u(0);
  one[digit / 4] = 1u << (8 * (digit % 4));
  if (i < ${BLOCK_SIZE - 1}) { before[0][i + 1] = one; } else { before[0][0] = vec4u(0); }
  workgroupBarrier();
  var front = 0u;
  for (var step = 1u; step < ${BLOCK_SIZE}; step *= 2) {
    var sum = before[front][i];
    if (i >= step) { sum += before[front][i - step]; }
    before[1 - front][i] = sum;
    workgroupBarrier();
    front = 1 - front;
  }
  if (at < round.count) {
    let rank = (before[front][i][digit / 4] >> (8 * (digit % 4))) & 255;
    sorted[places[digit * round.blocks + block] + rank] = value;
  }
}
`;

/**
 * Finds out where each row starts in a sorted list of cells. The list has two numbers per
 * cell, of which the second is the row.
 */
export const ROWS_SHADER = /* wgsl */ `
struct Sizes { count: u32, blocks: u32, rows: u32 }
@group(0) @binding(0) var<uniform> sizes: Sizes;
@group(0) @binding(1) var<storage, read> sorted: array<vec2u>;
@group(0) @binding(2) var<storage, read_write> placed: array<u32>;
@group(0) @binding(3) var<storage, read_write> starts: array<u32>;
${BLOCK_INDEX}
@compute @workgroup_size(${BLOCK_SIZE})
fn findRows(@builtin(local_invocation_index) i: u32, @builtin(workgroup_id) workgroup: vec3u) {
  let at = blockIndex(workgroup) * ${BLOCK_SIZE} + i;
  if (at >= sizes.count) { return; }
  placed[at] = sorted[at].x;
  let row = sorted[at].y;
  // Rows without cells start where the next row does.
  var next = 0u;
  if (at > 0) { next = sorted[at - 1].y + 1; }
  for (; next <= row; next++) { starts[next] = at; }
  if (at == sizes.count - 1) {
    for (next = row + 1; next <= sizes.rows; next++) { starts[next] = sizes.count; }
  }
}
`;

/**
 * Turns the sorted shapes of a layer into wires, by merging those that touch or overlap, and
 * finds out where each track starts in the list of wires. `PackedWires` describes the shapes.
 *
 * A shape begins a new wire if it starts after the end of all shapes before it on its track.
 * How far those reach is a running maximum, and the number of a wire is a running total.
 *
 * Runs are merged if the next one goes on at the same step. If a run overlaps anything else, the
 * result can't hold both, so this notes the tracks where that happens.
 */
export const MERGE_SHADER = /* wgsl */ `
struct Sizes {
  count: u32,
  blocks: u32,
  tracks: u32,
  lengthBits: u32,
  startBits: u32,
  // What runs repeat.
  repeatLength: u32,
  repeatStep: u32,
}
@group(0) @binding(0) var<uniform> sizes: Sizes;
@group(0) @binding(1) var<storage, read> sorted: array<vec2u>;
// Per block: how far the shapes before it reach. See Reach.
@group(0) @binding(2) var<storage, read_write> reaches: array<vec2u>;
// Per block: how many wires begin before it.
@group(0) @binding(3) var<storage, read_write> begun: array<u32>;
// Per wire: its start and end. The highest bit of the start is set unless all of it is fill,
// and that of the end if it is a run.
@group(0) @binding(4) var<storage, read_write> wires: array<atomic<u32>>;
@group(0) @binding(5) var<storage, read_write> starts: array<u32>;
// One bit per track, for those where a run overlaps something else.
@group(0) @binding(6) var<storage, read_write> conflicts: array<atomic<u32>>;
${BLOCK_INDEX}
${BITS_OF}
struct Shape { track: u32, start: u32, end: u32, isFill: bool, isRun: bool }

fn shapeAt(at: u32) -> Shape {
  let firstStart = 2 + sizes.lengthBits;
  let firstTrack = firstStart + sizes.startBits;
  let value = sorted[at];
  let start = bitsOf(value, firstStart, sizes.startBits);
  return Shape(bitsOf(value, firstTrack, 64 - firstTrack), start,
               start + bitsOf(value, 2, sizes.lengthBits), (value.x & 1) != 0,
               (value.x & 2) != 0);
}

// How far shapes reach: the number of the last track + 1, and the furthest end on it * 2, plus 1
// if that belongs to a run. Zero means that there are none.
fn reachOf(shape: Shape) -> vec2u {
  return vec2u(shape.track + 1, shape.end * 2 + select(0u, 1u, shape.isRun));
}

fn furthest(a: vec2u, b: vec2u) -> vec2u {
  if (a.x != b.x) { return select(a, b, b.x > a.x); }
  return vec2u(a.x, max(a.y, b.y));
}

fn beginsWire(shape: Shape, before: vec2u) -> bool {
  if (before.x != shape.track + 1) { return true; }
  let end = before.y / 2;
  if (!shape.isRun && !isRun(before)) { return shape.start > end; }
  // Runs go on after a gap, if the step is right.
  let gap = sizes.repeatStep - sizes.repeatLength;
  return shape.start >= end && !(shape.start <= end + gap && isInStep(shape, before));
}

fn isRun(before: vec2u) -> bool { return before.y % 2 == 1; }

// Whether two runs have their shapes in the same places. The second one must not start later
// than one step after the end of the first.
fn isInStep(shape: Shape, before: vec2u) -> bool {
  if (!shape.isRun || !isRun(before)) { return false; }
  let distance = before.y / 2 + sizes.repeatStep - sizes.repeatLength - shape.start;
  return distance % sizes.repeatStep == 0;
}

// Whether a shape overlaps the ones before it, but can't be merged with them.
fn isConflict(shape: Shape, before: vec2u) -> bool {
  return !beginsWire(shape, before) && (shape.isRun || isRun(before)) && !isInStep(shape, before);
}

var<workgroup> reach: array<array<vec2u, ${BLOCK_SIZE}>, 2>;
var<workgroup> begins: array<array<u32, ${BLOCK_SIZE}>, 2>;
var<workgroup> total: atomic<u32>;

fn runningReach(i: u32) -> vec2u {
  var front = 0u;
  for (var step = 1u; step < ${BLOCK_SIZE}; step *= 2) {
    var value = reach[front][i];
    if (i >= step) { value = furthest(reach[front][i - step], value); }
    reach[1 - front][i] = value;
    workgroupBarrier();
    front = 1 - front;
  }
  return reach[front][i];
}

fn runningBegins(i: u32) -> u32 {
  var front = 0u;
  for (var step = 1u; step < ${BLOCK_SIZE}; step *= 2) {
    var value = begins[front][i];
    if (i >= step) { value += begins[front][i - step]; }
    begins[1 - front][i] = value;
    workgroupBarrier();
    front = 1 - front;
  }
  return begins[front][i];
}

@compute @workgroup_size(${BLOCK_SIZE})
fn findReaches(@builtin(local_invocation_index) i: u32, @builtin(workgroup_id) workgroup: vec3u) {
  let block = blockIndex(workgroup);
  if (block >= sizes.blocks) { return; }
  let at = block * ${BLOCK_SIZE} + i;
  var value = vec2u(0);
  if (at < sizes.count) { value = reachOf(shapeAt(at)); }
  reach[0][i] = value;
  workgroupBarrier();
  let furthestInBlock = runningReach(i);
  if (i == ${BLOCK_SIZE - 1}) { reaches[block] = furthestInBlock; }
}

// How far the shapes before an element of the block reach.
fn reachBefore(i: u32, block: u32) -> vec2u {
  let at = block * ${BLOCK_SIZE} + i;
  var value = reaches[block];
  if (i > 0) {
    value = vec2u(0);
    if (at - 1 < sizes.count) { value = reachOf(shapeAt(at - 1)); }
  }
  reach[0][i] = value;
  workgroupBarrier();
  return runningReach(i);
}

@compute @workgroup_size(${BLOCK_SIZE})
fn countWires(@builtin(local_invocation_index) i: u32, @builtin(workgroup_id) workgroup: vec3u) {
  let block = blockIndex(workgroup);
  if (block >= sizes.blocks) { return; }
  let before = reachBefore(i, block);
  let at = block * ${BLOCK_SIZE} + i;
  if (at < sizes.count) {
    let shape = shapeAt(at);
    if (beginsWire(shape, before)) { atomicAdd(&total, 1); }
    if (isConflict(shape, before)) {
      atomicOr(&conflicts[shape.track / 32], 1u << (shape.track % 32));
    }
  }
  workgroupBarrier();
  if (i == 0) { begun[block] = atomicLoad(&total); }
}

@compute @workgroup_size(${BLOCK_SIZE})
fn writeWires(@builtin(local_invocation_index) i: u32, @builtin(workgroup_id) workgroup: vec3u) {
  let block = blockIndex(workgroup);
  if (block >= sizes.blocks) { return; }
  let before = reachBefore(i, block);
  let at = block * ${BLOCK_SIZE} + i;
  var shape = Shape();
  var isFirst = false;
  if (at < sizes.count) {
    shape = shapeAt(at);
    isFirst = beginsWire(shape, before);
  }
  begins[0][i] = select(0u, 1u, isFirst);
  workgroupBarrier();
  let wire = begun[block] + runningBegins(i) - 1;
  if (at >= sizes.count) { return; }

  if (isFirst) {
    atomicOr(&wires[wire * 2], shape.start);
    // The first wire of a track. Tracks without wires start where the next one does.
    for (var next = before.x; next <= shape.track; next++) { starts[next] = wire; }
  }
  if (!shape.isFill) { atomicOr(&wires[wire * 2], 0x80000000); }
  let after = furthest(before, reachOf(shape));
  let isLast = at == sizes.count - 1;
  if (isLast || beginsWire(shapeAt(at + 1), after)) {
    atomicOr(&wires[wire * 2 + 1], (after.y / 2) | (after.y << 31));
  }
  if (isLast) {
    for (var next = shape.track + 1; next <= sizes.tracks; next++) { starts[next] = wire + 1; }
  }
}
`;

/**
 * Puts the pieces of boxes in the order of their sorted keys, and finds out where each row of
 * bins starts. `PackedBoxes` describes both.
 */
export const GATHER_SHADER = /* wgsl */ `
struct Sizes { count: u32, blocks: u32, rows: u32, indexBits: u32, columnBits: u32 }
@group(0) @binding(0) var<uniform> sizes: Sizes;
@group(0) @binding(1) var<storage, read> keys: array<vec2u>;
@group(0) @binding(2) var<storage, read> pieces: array<vec2u>;
@group(0) @binding(3) var<storage, read_write> gathered: array<vec2u>;
@group(0) @binding(4) var<storage, read_write> starts: array<u32>;
${BLOCK_INDEX}
${BITS_OF}
fn rowOf(key: vec2u) -> u32 {
  let first = sizes.indexBits + sizes.columnBits;
  return bitsOf(key, first, 64 - first);
}

@compute @workgroup_size(${BLOCK_SIZE})
fn gather(@builtin(local_invocation_index) i: u32, @builtin(workgroup_id) workgroup: vec3u) {
  let at = blockIndex(workgroup) * ${BLOCK_SIZE} + i;
  if (at >= sizes.count) { return; }
  gathered[at] = pieces[bitsOf(keys[at], 0, sizes.indexBits)];
  let row = rowOf(keys[at]);
  // Rows without pieces start where the next row does.
  var next = 0u;
  if (at > 0) { next = rowOf(keys[at - 1]) + 1; }
  for (; next <= row; next++) { starts[next] = at; }
  if (at == sizes.count - 1) {
    for (next = row + 1; next <= sizes.rows; next++) { starts[next] = sizes.count; }
  }
}
`;

/**
 * Draws maps of tiles, with one bit per bin that tells whether there is anything in it. The maps
 * of all tiles follow each other.
 */
export const MAP_SHADER = /* wgsl */ `
struct Grid {
  count: u32,
  blocks: u32,
  // Bins are 2 ** x units wide and 2 ** y high.
  bins: vec2u,
  // How the shapes are packed: the bits before the start or column, and its own number of bits.
  firstBit: u32,
  bitCount: u32,
  // For wires: the axis they run along, and where they are.
  along: u32,
  origin: i32,
  period: i32,
  width: i32,
  offsetCount: u32,
  tracksPerTile: u32,
  // The lower edges of the tracks in a period.
  @align(16) edges: array<vec4i, 4>,
}
@group(0) @binding(0) var<uniform> grid: Grid;
@group(0) @binding(1) var<storage, read> shapes: array<vec2u>;
@group(0) @binding(2) var<storage, read_write> map: array<atomic<u32>>;
@group(0) @binding(3) var<storage, read> tiles: array<vec2i>;
${BLOCK_INDEX}
${BITS_OF}
${PHASE_OF}
@compute @workgroup_size(${BLOCK_SIZE})
fn markWires(@builtin(local_invocation_index) i: u32, @builtin(workgroup_id) workgroup: vec3u) {
  let at = blockIndex(workgroup) * ${BLOCK_SIZE} + i;
  if (at >= grid.count) { return; }
  let shape = shapes[at];
  let firstTrack = grid.firstBit + grid.bitCount;
  let number = bitsOf(shape, firstTrack, 64 - firstTrack);
  let tile = number / grid.tracksPerTile;
  let track = number % grid.tracksPerTile;
  let offset = track % grid.offsetCount;
  let edge = phaseOf(tiles[tile][1 - grid.along], grid.origin, grid.period)
    + i32(track / grid.offsetCount) * grid.period + grid.edges[offset / 4][offset % 4];
  let start = i32(bitsOf(shape, grid.firstBit, grid.bitCount));
  let end = start + i32(bitsOf(shape, 2, grid.firstBit - 2));

  // Wires on the edge of the tile reach out of it.
  var low = vec2i(start, max(edge, 0));
  var high = vec2i(end, min(edge + grid.width, ${2 ** TILE_BITS})) - 1;
  if (grid.along == 1) {
    low = low.yx;
    high = high.yx;
  }
  let map0 = tile << (${2 * TILE_BITS - 5} - grid.bins.x - grid.bins.y);
  let firstBin = vec2u(low) >> grid.bins;
  let lastBin = vec2u(high) >> grid.bins;
  for (var row = firstBin.y; row <= lastBin.y; row++) {
    let first = (row << columnBits()) + firstBin.x;
    let last = (row << columnBits()) + lastBin.x;
    for (var word = first / 32; word <= last / 32; word++) {
      var marks = 0xffffffffu;
      if (word == first / 32) { marks &= 0xffffffffu << (first % 32); }
      if (word == last / 32) { marks &= 0xffffffffu >> (31 - last % 32); }
      atomicOr(&map[map0 + word], marks);
    }
  }
}

fn columnBits() -> u32 { return ${TILE_BITS} - grid.bins.x; }

@compute @workgroup_size(${BLOCK_SIZE})
fn markBoxes(@builtin(local_invocation_index) i: u32, @builtin(workgroup_id) workgroup: vec3u) {
  let at = blockIndex(workgroup) * ${BLOCK_SIZE} + i;
  if (at >= grid.count) { return; }
  let column = bitsOf(shapes[at], grid.firstBit, grid.bitCount);
  let firstRow = grid.firstBit + grid.bitCount;
  // Rows count on from tile to tile, so all bins together can be too many for 32 bits.
  let row = bitsOf(shapes[at], firstRow, 64 - firstRow);
  let rowBits = ${TILE_BITS} - grid.bins.y;
  let bin = ((row & ((1u << rowBits) - 1)) << columnBits()) + column;
  let map0 = (row >> rowBits) << (rowBits + columnBits() - 5);
  atomicOr(&map[map0 + bin / 32], 1u << (bin % 32));
}
`;
