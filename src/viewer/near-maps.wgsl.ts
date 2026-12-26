import { COMPRESS, measureAreas } from "./areas.wgsl";
import { BLOCK, WORKGROUP_BLOCKS } from "./coverage.wgsl";
import { NET_SHIFT, TILE_BITS } from "./loose-layers";
import { TILE_HEADER } from "./tile-cache";

/**
 * Number of squares side by side in a block, without its border. With it, a compressed row has 256
 * bytes, which is what copies to textures need.
 */
export const BLOCK_SQUARES = 120;
/** Every block repeats so many squares of its neighbors on each side, because filtering needs them. */
export const BORDER = 4;
/** Width of a block with its border. */
export const BLOCK_SIDE = BLOCK_SQUARES + 2 * BORDER;
/** The most widths of squares. */
export const NEAR_LEVELS = 8;
/** Rays switch to the next finer squares, if there are any, before one is more pixels wide. */
export const NEAR_PIXELS = 1;
/** For each width of squares, rays find blocks in a window of this many in both directions. */
export const WINDOW = 128;
/** What the window has for blocks that aren't drawn, and for those without shapes. */
export const MISSING_BLOCK = 0;
export const EMPTY_BLOCK = 1;
/** The most layers. Those that the highlighted net has count twice. */
export const MAX_MAPPED_LAYERS = 64;

/** Draws blocks of the maps near the camera, from the tiles in GPU memory. */
export const NEAR_MAPS_WGSL = /* wgsl */ `
// Whether the texture is compressed to 4 bits per square. Otherwise a square takes 8.
override COMPRESSED = true;
// Whether a large net is highlighted, like one of power.
override HAS_NET = false;

struct MappedLayer {
  // The number of the layer in every tile.
  place: u32,
  // Whether this map only has the highlighted net.
  isNet: u32,
  // The axis that the wires run along, and where their tracks are. The tile has its own origin.
  along: u32,
  origin: i32,
  period: i32,
  width: i32,
  offsetCount: u32,
  tracksPerTile: u32,
  // The lower edges of the tracks in a period.
  @align(16) edges: array<vec4i, 4>,
}
struct Layers {
  count: u32,
  // Numbers per row of the texture's data, and per layer of a block.
  stride: u32,
  layerSize: u32,
  @align(16) list: array<MappedLayer, ${MAX_MAPPED_LAYERS}>,
}
struct Block {
  // The corner of its border, in grid units from the corner of the first site.
  corner: vec2i,
  // Its squares are 2 ** squareBits units wide.
  squareBits: u32,
  // Which parts are in it.
  firstPart: u32,
  partCount: u32,
}
// A tile of the design or of a copy of a macro.
struct Part {
  // Where the macro's corner is and how it is turned. Both are 0 for the design.
  corner: vec2i,
  orientation: i32,
  // Where the tile is in the buffer, and in the grid of tiles of the design or macro.
  start: u32,
  tile: vec2i,
  // One bit for each number of a net that stands for the highlighted one here.
  nets: u32,
  // What to take from it, from the corner of the design or macro.
  @align(16) box: vec4i,
}
@group(0) @binding(0) var<uniform> layers: Layers;
@group(0) @binding(1) var<storage, read> loose: array<u32>;
@group(0) @binding(2) var<storage, read> blocks: array<Block>;
@group(0) @binding(3) var<storage, read> parts: array<Part>;
@group(0) @binding(4) var<storage, read_write> texture: array<u32>;

// The layer that is being drawn, and where its lists are in the tile.
var<private> own: u32;
var<private> firstTrack: u32;
var<private> firstWire: u32;
var<private> firstRow: u32;
var<private> firstPiece: u32;

fn startOfTrack(track: u32) -> u32 { return loose[firstTrack + track]; }
fn wireAt(i: u32) -> vec2u { return vec2u(loose[firstWire + i * 2], loose[firstWire + i * 2 + 1]); }
fn startOfRow(row: u32) -> u32 { return loose[firstRow + row]; }
fn pieceAt(i: u32) -> vec2u {
  return vec2u(loose[firstPiece + i * 2], loose[firstPiece + i * 2 + 1]);
}
// One bit for each number of a net whose shapes count.
var<private> counted: u32;

fn isCounted(second: u32) -> bool {
  return !HAS_NET || ((counted >> extractBits(second, ${NET_SHIFT}, 3)) & 1) != 0;
}

${measureAreas("layers.list[own]")}
// Draws one layer of a block. The rest of z by the number of layers is the layer.
@compute @workgroup_size(${WORKGROUP_BLOCKS}, ${WORKGROUP_BLOCKS})
fn draw(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= vec2u(${BLOCK_SIDE / BLOCK}))) { return; }
  own = id.z % layers.count;
  let block = blocks[id.z / layers.count];
  let width = 1i << block.squareBits;
  var shares = array<f32, 16>();
  for (var i = block.firstPart; i < block.firstPart + block.partCount; i++) {
    let part = parts[i];
    let header = part.start + layers.list[own].place * ${TILE_HEADER};
    firstTrack = loose[header + 1];
    firstWire = loose[header + 2];
    firstRow = loose[header + 3];
    firstPiece = loose[header + 4];
    counted = select(0xffu, part.nets, layers.list[own].isNet != 0);
    if ((firstTrack == 0 && firstRow == 0) || counted == 0) { continue; }
    shapes = Shapes(firstTrack != 0, firstRow != 0, vec2u(loose[header + 8], loose[header + 9]), 0,
                    i32(loose[header + 6]),
                    max(i32(loose[header + 7]), 1));
    if (shapes.hasWires) {
      shapes.phase = phaseOf(part.tile[1 - layers.list[own].along], i32(loose[header + 5]),
                             layers.list[own].period);
    }
    let tileCorner = part.tile << vec2u(${TILE_BITS});
    let first = block.corner + vec2i((id.xy * ${BLOCK}) << vec2u(block.squareBits)) - part.corner;
    measureCopy(first, width, part.orientation, part.box - tileCorner.xyxy, tileCorner);
    for (var k = 0u; k < 16; k++) {
      let square = squareInCopy(part.orientation, vec2u(k % ${BLOCK}, k / ${BLOCK}));
      shares[k] += covered[square.y][square.x];
    }
  }
  for (var k = 0u; k < 16; k++) { shares[k] = min(shares[k] / (f32(width) * f32(width)), 1); }

  let start = id.z * layers.layerSize;
  if (COMPRESSED) {
    let packed = compress(&shares);
    let at = start + id.y * layers.stride + id.x * 2;
    texture[at] = packed.x;
    texture[at + 1] = packed.y;
    return;
  }
  for (var row = 0u; row < ${BLOCK}; row++) {
    let first = row * ${BLOCK};
    texture[start + (id.y * ${BLOCK} + row) * layers.stride + id.x] = pack4x8unorm(
      vec4f(shares[first], shares[first + 1], shares[first + 2], shares[first + 3]));
  }
}
${COMPRESS}
`;

/**
 * How rays find the blocks and read them. `nearWindow` tells for each width of squares where in the
 * texture the blocks are. `smoothly` is a sampler
 * that takes many samples.
 */
export const NEAR_MAPS_LOOKUP = /* wgsl */ `
struct NearLevel {
  // From the corner of the window to where x and y of rays start.
  origin: vec2f,
  // Width of a block.
  size: f32,
}
// The maps near the camera, which are finer than those of the whole layout. They have several widths
// of squares, and each is twice as wide as the one before.
struct NearMaps {
  count: u32,
  // Width of the finest squares.
  finest: f32,
  // How many blocks are side by side in the texture.
  across: u32,
  // Narrower rays look for shapes instead.
  leastWidth: f32,
  @align(16) levels: array<NearLevel, ${NEAR_LEVELS}>,
}

// What the window has for the block at a point.
fn nearSlot(level: u32, point: vec2f) -> u32 {
  let place = (point + nearMaps.levels[level].origin) / nearMaps.levels[level].size;
  if (any(place < vec2f(0)) || any(place >= vec2f(${WINDOW}))) { return ${MISSING_BLOCK}; }
  return textureLoad(nearWindow, vec2u(place), level, 0).x;
}

// The shares of a layer that are covered around a point, by anything and by the highlighted net, or -1 if
// there is no block. The net has a map of its own, whose number plus 1 is "ofNet". The footprint is given
// by its two axes.
fn nearShares(level: u32, point: vec2f, map: u32, ofNet: u32, along: vec2f, across: vec2f) -> vec2f {
  let slot = nearSlot(level, point);
  if (slot == ${MISSING_BLOCK}) { return vec2f(-1); }
  if (slot == ${EMPTY_BLOCK}) { return vec2f(0); }
  let size = nearMaps.levels[level].size;
  let place = (point + nearMaps.levels[level].origin) / size;
  let number = slot - ${EMPTY_BLOCK + 1};
  let corner = vec2f(vec2u(number % nearMaps.across, number / nearMaps.across) * ${BLOCK_SIDE} + ${BORDER});
  let width = f32(nearMaps.across * ${BLOCK_SIDE});
  // Don't read over the border, even if the footprint is very long.
  let scale = ${BLOCK_SQUARES} / size;
  let longest = min(1, ${BORDER * 1.5} / max(length(along) * scale, 1e-3));
  let center = (corner + fract(place) * ${BLOCK_SQUARES}) / width;
  let longer = along * scale * longest / width;
  let shorter = across * scale / width;
  var shares = vec2f(0);
  shares.x = textureSampleGrad(nearTexture, smoothly, center, map, longer, shorter).x;
  if (HAS_NET && ofNet > 0) {
    shares.y = textureSampleGrad(nearTexture, smoothly, center, ofNet - 1, longer, shorter).x;
  }
  return shares;
}
`;
