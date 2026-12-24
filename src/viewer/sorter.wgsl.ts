/** Elements per workgroup. Larger lists are split into blocks of this size. */
export const BLOCK_SIZE = 256;
/** Workgroups along x. Longer lists continue along y, because WebGPU limits both. */
export const DISPATCH_WIDTH = 16384;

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
  let at = workgroup.x * ${BLOCK_SIZE} + i;
  var value = ${zero};
  if (at < size.count) { value = values[at]; }
  sums[0][i] = value;
  workgroupBarrier();
  let total = runningTotal(i);
  if (i == ${BLOCK_SIZE - 1}) { blocks[workgroup.x] = total; }
}

@compute @workgroup_size(${BLOCK_SIZE})
fn down(@builtin(local_invocation_index) i: u32, @builtin(workgroup_id) workgroup: vec3u) {
  let at = workgroup.x * ${BLOCK_SIZE} + i;
  var value = blocks[workgroup.x];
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
 * finds out where each track starts in the list of wires.
 *
 * A shape begins a new wire if it starts after the end of all shapes before it on its track.
 * How far those reach is a running maximum, and the number of a wire is a running total.
 */
export const MERGE_SHADER = /* wgsl */ `
struct Sizes { count: u32, blocks: u32, tracks: u32, lengthBits: u32, startBits: u32 }
@group(0) @binding(0) var<uniform> sizes: Sizes;
@group(0) @binding(1) var<storage, read> sorted: array<vec2u>;
// Per block: how far the shapes before it reach. See Reach.
@group(0) @binding(2) var<storage, read_write> reaches: array<vec2u>;
// Per block: how many wires begin before it.
@group(0) @binding(3) var<storage, read_write> begun: array<u32>;
@group(0) @binding(4) var<storage, read_write> wires: array<vec2u>;
@group(0) @binding(5) var<storage, read_write> starts: array<u32>;
${BLOCK_INDEX}
// Bits of a 64-bit number.
fn bitsOf(value: vec2u, first: u32, count: u32) -> u32 {
  var bits = value.x;
  if (first >= 32) {
    bits = value.y >> (first - 32);
  } else if (first > 0) {
    bits = (value.x >> first) | (value.y << (32 - first));
  }
  return select(bits & ((1u << (count & 31)) - 1), bits, count >= 32);
}

struct Shape { track: u32, start: u32, end: u32 }

fn shapeAt(at: u32) -> Shape {
  let start = bitsOf(sorted[at], sizes.lengthBits, sizes.startBits);
  let trackBits = 64 - sizes.lengthBits - sizes.startBits;
  let track = bitsOf(sorted[at], sizes.lengthBits + sizes.startBits, trackBits);
  return Shape(track, start, start + bitsOf(sorted[at], 0, sizes.lengthBits));
}

// How far shapes reach: the number of the last track + 1, and the furthest end on it. Zero
// means that there are none.
fn reachOf(shape: Shape) -> vec2u { return vec2u(shape.track + 1, shape.end); }

fn furthest(a: vec2u, b: vec2u) -> vec2u {
  if (a.x != b.x) { return select(a, b, b.x > a.x); }
  return vec2u(a.x, max(a.y, b.y));
}

fn beginsWire(shape: Shape, before: vec2u) -> bool {
  return before.x != shape.track + 1 || shape.start > before.y;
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
  if (at < sizes.count && beginsWire(shapeAt(at), before)) { atomicAdd(&total, 1); }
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
    wires[wire].x = shape.start;
    // The first wire of a track. Tracks without wires start where the next one does.
    for (var next = before.x; next <= shape.track; next++) { starts[next] = wire; }
  }
  let after = furthest(before, reachOf(shape));
  let isLast = at == sizes.count - 1;
  if (isLast || beginsWire(shapeAt(at + 1), after)) { wires[wire].y = after.y; }
  if (isLast) {
    for (var next = shape.track + 1; next <= sizes.tracks; next++) { starts[next] = wire + 1; }
  }
}
`;
