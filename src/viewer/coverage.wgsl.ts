import { COMPRESS, measureAreas } from "./areas.wgsl";
import { TILE_BITS, TILE_SIZE } from "./loose-layers";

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

// Lengths are in grid units, and positions count from the corner of the tile.
struct Sizes {
  // Size of this version of the map, in blocks of ${BLOCK} x ${BLOCK} squares.
  blocks: vec2u,
  // Numbers per row of the texture's data.
  stride: u32,
  // Squares are 2 ** squareBits units wide.
  squareBits: u32,
  // Where the map starts, in blocks from the corner of the first site.
  corner: vec2i,
  // Bins are 2 ** x units wide and 2 ** y high.
  bins: vec2u,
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
  // The number of the first tile or place that this pass is about. There can be too many for one.
  first: u32,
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
// The first track and row of bins in the lists of the tile that is being measured.
var<private> firstTrack: u32;
var<private> firstRow: u32;

fn startOfTrack(track: u32) -> u32 { return tracks[firstTrack + track]; }
fn wireAt(i: u32) -> vec2u { return wires[i]; }
fn startOfRow(row: u32) -> u32 { return binRows[firstRow + row]; }
fn pieceAt(i: u32) -> vec2u { return pieces[i]; }
fn isCounted(second: u32) -> bool { return true; }

${measureAreas("sizes")}
// Draws the blocks of one tile. Its number is z, from the first one of the pass.
@compute @workgroup_size(${WORKGROUP_BLOCKS}, ${WORKGROUP_BLOCKS})
fn measure(@builtin(global_invocation_id) id: vec3u) {
  let blockBits = ${TILE_BITS - Math.log2(BLOCK)} - sizes.squareBits;
  let tile = sizes.first + id.z;
  let block = (tiles[tile] << vec2u(blockBits)) - sizes.corner + vec2i(id.xy);
  if (any(id.xy >= vec2u(1u << blockBits)) || any(block < vec2i(0))
      || any(vec2u(block) >= sizes.blocks)) { return; }
  startTile(tile);
  let low = vec2i((id.xy * ${BLOCK}) << vec2u(sizes.squareBits));
  measureSquares(low, 1i << sizes.squareBits, vec2i(0), vec2i(${TILE_SIZE}));
  var shares: array<f32, 16>;
  for (var i = 0u; i < 16; i++) { shares[i] = shareOf(vec2u(i % ${BLOCK}, i / ${BLOCK})); }
  store(vec2u(block), &shares);
}

fn startTile(number: u32) {
  firstTrack = number * sizes.tracksPerTile;
  firstRow = number << (${TILE_BITS} - sizes.bins.y);
  shapes = Shapes(sizes.hasWires != 0, sizes.hasBoxes != 0, sizes.bins, 0, sizes.repeatLength,
                  sizes.repeatStep);
  if (shapes.hasWires) {
    shapes.phase = phaseOf(tiles[number][1 - sizes.along], sizes.origin, sizes.period);
  }
}

// How much of one of the 4 x 4 squares is covered that measureSquares has measured.
fn shareOf(place: vec2u) -> f32 {
  let width = f32(1u << sizes.squareBits);
  return min(covered[place.y][place.x] / (width * width), 1);
}

fn addShare(square: vec2i, share: f32) {
  let at = square - sizes.region.xy;
  if (any(at < vec2i(0)) || any(at >= sizes.region.zw)) { return; }
  atomicAdd(&sums[at.y * sizes.region.z + at.x], u32(share * FULL + 0.5));
}

// Adds what the design has in some tiles. The number of the place is z.
@compute @workgroup_size(${WORKGROUP_BLOCKS}, ${WORKGROUP_BLOCKS})
fn addTiles(@builtin(global_invocation_id) id: vec3u) {
  let blockBits = ${TILE_BITS - Math.log2(BLOCK)} - sizes.squareBits;
  if (any(id.xy >= vec2u(1u << blockBits))) { return; }
  let place = places[sizes.first + id.z];
  startTile(u32(place.z));
  let low = vec2i((id.xy * ${BLOCK}) << vec2u(sizes.squareBits));
  measureSquares(low, 1i << sizes.squareBits, vec2i(0), vec2i(${TILE_SIZE}));
  let first = ((place.xy << vec2u(blockBits)) - sizes.corner + vec2i(id.xy)) * ${BLOCK};
  for (var i = 0u; i < 16; i++) {
    let at = vec2u(i % ${BLOCK}, i / ${BLOCK});
    addShare(first + vec2i(at), shareOf(at));
  }
}

// Adds what copies of a macro have in some of its tiles. The number of the place is z.
@compute @workgroup_size(${WORKGROUP_BLOCKS}, ${WORKGROUP_BLOCKS})
fn addCopies(@builtin(global_invocation_id) id: vec3u) {
  let index = (sizes.first + id.z) * 2;
  let copy = places[index];
  let part = places[index + 1];
  let bits = vec2u(sizes.squareBits);
  let mapCorner = (sizes.corner * ${BLOCK}) << bits;
  // The box in the design.
  let a = turn(copy.z, part.xy) + copy.xy;
  let b = turn(copy.z, part.zw) + copy.xy;
  let first = ((min(a, b) - mapCorner) >> bits) + vec2i(id.xy) * ${BLOCK};
  let low = mapCorner + (first << bits);
  if (any(low >= max(a, b))) { return; }
  startTile(u32(copy.w));
  let tileCorner = tiles[copy.w] << vec2u(${TILE_BITS});
  measureCopy(low - copy.xy, 1i << sizes.squareBits, copy.z, part - tileCorner.xyxy, tileCorner);
  for (var i = 0u; i < 16; i++) {
    let at = vec2u(i % ${BLOCK}, i / ${BLOCK});
    addShare(first + vec2i(at), shareOf(squareInCopy(copy.z, at)));
  }
}

// Stores the sums as the blocks of some tiles. The number of the place is z.
@compute @workgroup_size(${WORKGROUP_BLOCKS}, ${WORKGROUP_BLOCKS})
fn pack(@builtin(global_invocation_id) id: vec3u) {
  let blockBits = ${TILE_BITS - Math.log2(BLOCK)} - sizes.squareBits;
  let block = (places[sizes.first + id.z].xy << vec2u(blockBits)) - sizes.corner + vec2i(id.xy);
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

${COMPRESS}
`;
