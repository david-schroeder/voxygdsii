import type { CoveragePlan } from "./coverage";
import { BLOCK } from "./coverage.wgsl";
import { BLOCK_SIDE, BLOCK_SQUARES, BORDER } from "./near-maps.wgsl";

/** Rows of data that the GPU copies have to start at multiples of this many bytes. */
export const ROW_BYTES = 256;

/** How the data of a single block and layer is arranged. */
export interface BlockFormat {
  /** Compressed textures come in rows of blocks, and others in rows of squares. */
  rows: number;
  rowBytes: number;
  /** The same in GPU buffers. */
  bytesPerRow: number;
}

export function blockFormatOf(isCompressed: boolean): BlockFormat {
  const rows = isCompressed ? BLOCK_SIDE / BLOCK : BLOCK_SIDE;
  const rowBytes = isCompressed ? (BLOCK_SIDE / BLOCK) * 8 : BLOCK_SIDE;
  return { rows, rowBytes, bytesPerRow: Math.ceil(rowBytes / ROW_BYTES) * ROW_BYTES };
}

/**
 * The finest version of a layer's map in the page's memory. It is cut into the same blocks as
 * `NearMaps` has them, with their borders, so that each can be copied at once.
 */
export interface MapBlocks extends BlockGrid {
  /** Where each block is in the data, counted in blocks, or -1 if nothing is covered there. */
  places: Int32Array;
  data: Uint8Array<ArrayBuffer>;
}

/** Which blocks a map has. x and y count them from the corner of the first site. */
export interface BlockGrid {
  x: number;
  y: number;
  columns: number;
  rows: number;
}

/** The part of a block that is on the map. */
interface BlockPart {
  /** Where it starts on the map, in squares. */
  from: [x: number, y: number];
  /** Where it starts in the block. */
  to: [x: number, y: number];
  size: [width: number, height: number];
}

export function blockGridOf({ corner, squareBits, width, height }: CoveragePlan): BlockGrid {
  const start = corner.map((v) => v / 2 ** squareBits);
  const [x, y] = start.map((v) => Math.floor(v / BLOCK_SQUARES));
  const [right, top] = [start[0] + width, start[1] + height].map((v) =>
    Math.ceil(v / BLOCK_SQUARES),
  );
  return { x, y, columns: right - x, rows: top - y };
}

/** Lists the blocks of a map, row by row. */
export function blockParts(plan: CoveragePlan): BlockPart[] {
  const { x, y, columns, rows } = blockGridOf(plan);
  const start = plan.corner.map((v) => v / 2 ** plan.squareBits);
  return Array.from({ length: columns * rows }, (_, i) => {
    const corner = [x + (i % columns), y + Math.floor(i / columns)].map(
      (v, axis) => v * BLOCK_SQUARES - BORDER - start[axis],
    );
    const from = corner.map((v) => Math.max(v, 0));
    const end = [plan.width, plan.height].map((v, axis) => Math.min(corner[axis] + BLOCK_SIDE, v));
    return {
      from: [from[0], from[1]],
      to: [from[0] - corner[0], from[1] - corner[1]],
      size: [end[0] - from[0], end[1] - from[1]],
    };
  });
}

/** Keeps those blocks that have anything. `all` has them as the GPU has copied them. */
export function keepBlocks(
  grid: BlockGrid,
  { rows, rowBytes, bytesPerRow }: BlockFormat,
  all: Uint8Array,
): MapBlocks {
  const count = grid.columns * grid.rows;
  const size = rows * bytesPerRow;
  const numbers = new Uint32Array(all.buffer, all.byteOffset, (count * size) / 4);
  const places = new Int32Array(count).fill(-1);
  let used = 0;
  for (let i = 0; i < count; i++) {
    const end = ((i + 1) * size) / 4;
    for (let k = (i * size) / 4; k < end; k++) {
      if (numbers[k] === 0) continue;
      places[i] = used++;
      break;
    }
  }
  const data = new Uint8Array(used * rows * rowBytes);
  for (const [i, place] of places.entries()) {
    if (place < 0) continue;
    const at = place * rows * rowBytes;
    if (rowBytes === bytesPerRow) {
      data.set(all.subarray(i * size, (i + 1) * size), at);
      continue;
    }
    for (let row = 0; row < rows; row++) {
      const start = i * size + row * bytesPerRow;
      data.set(all.subarray(start, start + rowBytes), at + row * rowBytes);
    }
  }
  return { ...grid, places, data };
}

/** The data of a block, or null if nothing is covered there. */
export function blockAt(
  { x, y, columns, rows, places, data }: MapBlocks,
  format: BlockFormat,
  column: number,
  row: number,
): Uint8Array | null {
  const [i, j] = [column - x, row - y];
  if (i < 0 || j < 0 || i >= columns || j >= rows) return null;
  const place = places[j * columns + i];
  const size = format.rows * format.rowBytes;
  return place < 0 ? null : data.subarray(place * size, (place + 1) * size);
}
