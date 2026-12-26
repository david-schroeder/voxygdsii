import { SITE_SHIFT, type Layout } from "./layout";
import {
  bitsFor,
  LENGTH_BITS,
  splitRuns,
  START_BITS,
  TILE_BITS,
  type LayerGrid,
  type PackedBoxes,
  type ShapeBatch,
  type TileTracks,
} from "./loose-layers";
import { countRows } from "./rows";
import { compileShaders } from "./shaders";
import {
  BLOCK_SIZE,
  DISPATCH_WIDTH,
  GATHER_SHADER,
  MAP_SHADER,
  MERGE_SHADER,
  RADIX_SHADER,
  ROWS_SHADER,
  scanShader,
} from "./sorter.wgsl";

const DIGIT_BITS = 4;
const DIGITS = 2 ** DIGIT_BITS;

/**
 * What a layer has in some tiles, sorted so that rays can search it. The lists are numbers, in GPU
 * memory or in the page's memory.
 */
export interface SortedShapes<List> {
  wires: SortedWires<List> | null;
  boxes: SortedBoxes<List> | null;
}

/** Wires, sorted by tile, track and start, and merged. */
export interface SortedWires<List> {
  /**
   * One bit per bin, row by row and tile by tile, which is set if there is anything in it. Every
   * row starts with a new number.
   */
  marks: List;
  /** Per track: its first wire. One more at the end has the number of wires. */
  starts: List;
  /**
   * Per wire: where it starts and ends in the tile. The highest bit of the start is set unless
   * all of it is fill, and that of the end if it is a run. The bits below that one can have the number
   * of a net later, see `NET_SHIFT`.
   */
  wires: List;
}

/** The pieces of boxes, sorted by the row and column of their bin. */
export interface SortedBoxes<List> {
  /** As in `SortedWires`. */
  marks: List;
  /** Per row of bins: its first piece. One more at the end has the number of pieces. */
  starts: List;
  /** Two numbers per piece, as in `PackedBoxes`. */
  pieces: List;
}

/** Sorted shapes in GPU memory, without the marks. */
export interface ShapesOnGpu {
  /** The lists can be longer than needed. */
  onGpu: {
    wires: Omit<SortedWires<GPUBuffer>, "marks"> | null;
    boxes: Omit<SortedBoxes<GPUBuffer>, "marks"> | null;
  };
  /** As in `ShapeBatch`. */
  tiles: GPUBuffer;
  /** The buffer with the tiles can be larger than that. */
  tileCount: number;
  free: () => void;
}

/** A batch that has been sorted. */
export interface SortedBatch extends ShapesOnGpu {
  inPage: SortedShapes<Uint32Array>;
}

/** How many bins are side by side in a tile, and how many numbers a map of them has. */
export function binsPerTile({ binBits }: Pick<LayerGrid, "binBits">): {
  bins: number;
  marks: number;
} {
  const bins = 2 ** (TILE_BITS - binBits);
  return { bins, marks: (bins * bins) / 32 };
}

/** A running total or maximum over a list. */
interface Scan {
  up: GPUComputePipeline;
  down: GPUComputePipeline;
}

/**
 * Sorts the parts of a layout on the GPU, so that rays can find them by binary search. The result
 * comes back to the page, which decides what the GPU needs. This beats the CPU from about 25,000 shapes. A million take about 20 ms.
 */
export class Sorter {
  /** Done once the shaders are compiled. Nothing can be sorted before that. */
  readonly ready: Promise<void>;
  private shaders!: Awaited<ReturnType<typeof compileSorter>>;

  constructor(private readonly device: GPUDevice) {
    this.ready = compileSorter(device).then((shaders) => void (this.shaders = shaders));
  }
  /**
   * Sorts cells by row and site, one group of rows after the other. Returns the start of every row, and the
   * cells.
   */
  async sortCells({
    cells,
    groups,
  }: Pick<Layout, "cells" | "groups">): Promise<{ starts: Uint32Array; placed: Uint32Array }> {
    if (cells.length === 0) return { starts: new Uint32Array(1), placed: new Uint32Array(1) };
    const starts = new Uint32Array(countRows(groups) + 1);
    const placed = new Uint32Array(cells.length / 2);
    let first = 0;
    for (const { firstRow, rowCount, cellCount } of groups) {
      const own = cells.subarray(first * 2, (first + cellCount) * 2);
      const sorted = await this.sortRows(own, rowCount);
      placed.set(sorted.placed, first);
      for (let row = 0; row <= rowCount; row++) starts[firstRow + row] = first + sorted.starts[row];
      first += cellCount;
    }
    return { starts, placed };
  }

  private async sortRows(
    cells: Layout["cells"],
    rowCount: number,
  ): Promise<{ starts: Uint32Array; placed: Uint32Array }> {
    const count = cells.length / 2;
    const job = new Job(this.device);
    const sorted = this.sort(job, cells, SITE_SHIFT, 32 + bitsFor(rowCount - 1));
    const placed = job.createBuffer(count);
    const starts = job.createBuffer(rowCount + 1);
    const blocks = Math.ceil(count / BLOCK_SIZE);
    const sizes = job.createNumbers(count, blocks, rowCount);
    job.run(this.shaders.findRows, [sizes, sorted, placed, starts], blocks);
    const numbers = await job.submitAndRead([starts, rowCount + 1], [placed, count]);
    const result = { starts: numbers[0].slice(), placed: numbers[1].slice() };
    job.dispose();
    return result;
  }

  /** Sorts what a layer has in some tiles. Call `free` on the result. */
  async sortBatch(grid: LayerGrid, { tiles, wires, boxes }: ShapeBatch): Promise<SortedBatch> {
    const tileCount = tiles.length / 2;
    const job = new Job(this.device);
    const forTiles = job.createResult(tiles.length);
    this.device.queue.writeBuffer(forTiles, 0, tiles);
    const { bins, marks } = binsPerTile(grid);
    const [trackCount, rowCount] = [tileCount * (grid.tracks?.perTile ?? 0), tileCount * bins];
    const sortedWires = wires && this.sortWires(job, wires, grid, forTiles, tileCount);
    const sortedBoxes = boxes && this.sortBoxes(job, boxes, grid, tileCount);
    const onGpu = {
      wires: sortedWires && sortedWires.lists,
      boxes: sortedBoxes,
    };
    const free = () => {
      const lists = [onGpu.wires, onGpu.boxes].flatMap((lists) => Object.values(lists ?? {}));
      [forTiles, ...lists].forEach((buffer) => buffer.destroy());
    };

    const [conflicts, total, wireMarks, trackStarts, allWires, boxMarks, rowStarts, pieces] =
      await job.submitAndRead(
        sortedWires && [sortedWires.conflicts, Math.ceil(trackCount / 32)],
        sortedWires && [sortedWires.begun, 1, sortedWires.begun.size / 4 - 1],
        sortedWires && [sortedWires.lists.marks, tileCount * marks],
        sortedWires && [sortedWires.lists.starts, trackCount + 1],
        wires && sortedWires && [sortedWires.lists.wires, wires.length],
        sortedBoxes && [sortedBoxes.marks, tileCount * marks],
        sortedBoxes && [sortedBoxes.starts, rowCount + 1],
        boxes && sortedBoxes && [sortedBoxes.pieces, boxes.pieces.length],
      );
    if (wires && conflicts.some((bits) => bits !== 0)) {
      const split = splitRuns(wires, grid.tracks!.repeat!, conflicts);
      job.dispose();
      free();
      return this.sortBatch(grid, { tiles, wires: split, boxes });
    }
    const inPage = {
      wires: wires && {
        ...{ marks: wireMarks.slice(), starts: trackStarts.slice() },
        wires: allWires.slice(0, total[0] * 2),
      },
      boxes: boxes && {
        ...{ marks: boxMarks.slice(), starts: rowStarts.slice(), pieces: pieces.slice() },
      },
    };
    job.dispose();
    return { onGpu, tiles: forTiles, tileCount, inPage, free };
  }

  /** Sorts shapes by track and start, merges those that touch, and marks them on the maps. */
  private sortWires(
    job: Job,
    shapes: Uint32Array<ArrayBuffer>,
    grid: LayerGrid,
    tiles: GPUBuffer,
    tileCount: number,
  ): { lists: SortedWires<GPUBuffer>; begun: GPUBuffer; conflicts: GPUBuffer } {
    const { tracks, origin, perTile, repeat } = grid.tracks!;
    const trackCount = tileCount * perTile;
    const count = shapes.length / 2;
    const blocks = Math.ceil(count / BLOCK_SIZE);
    const firstBit = 2 + LENGTH_BITS;
    const lastBit = firstBit + START_BITS + bitsFor(trackCount - 1);
    const sorted = this.sort(job, shapes, firstBit, lastBit);

    const sizes = job.createNumbers(
      ...[count, blocks, trackCount, LENGTH_BITS, START_BITS],
      ...[repeat?.length ?? 0, repeat?.step ?? 0],
    );
    const reaches = job.createBuffer(blocks * 2);
    // One more, which will have the total.
    const begun = job.createBuffer(Math.max(blocks + 1, 4));
    const wires = job.createResult(count * 2);
    const starts = job.createResult(trackCount + 1);
    const conflicts = job.createBuffer(Math.ceil(trackCount / 32));
    const createGroup = (pipeline: GPUComputePipeline, bindings: number[]) => {
      const buffers = [sizes, sorted, reaches, begun, wires, starts, conflicts];
      return job.createGroup(pipeline, new Map(bindings.map((i) => [i, buffers[i]])));
    };
    const { findReaches, countWires, writeWires, sumUp, findFurthest, markWires } = this.shaders;
    job.runGroup(findReaches, createGroup(findReaches, [0, 1, 2]), blocks);
    this.scan(job, findFurthest, reaches, blocks, 2);
    job.runGroup(countWires, createGroup(countWires, [0, 1, 2, 3, 6]), blocks);
    this.scan(job, sumUp, begun, begun.size / 4, 1);
    job.runGroup(writeWires, createGroup(writeWires, [0, 1, 2, 3, 4, 5]), blocks);
    const marks = job.createResult(tileCount * binsPerTile(grid).marks);
    const forMarks = job.createNumbers(
      ...[count, blocks, grid.binBits, firstBit, START_BITS],
      ...trackNumbers({ tracks, origin, perTile, repeat }),
      ...[0, ...edgesOf(tracks)],
    );
    job.run(markWires, [forMarks, sorted, marks, tiles], blocks);
    return { lists: { marks, starts, wires }, begun, conflicts };
  }

  /** Sorts pieces by the row and column of their bin, and marks them on the maps. */
  private sortBoxes(
    job: Job,
    { pieces, keys, indexBits }: PackedBoxes,
    grid: LayerGrid,
    tileCount: number,
  ): SortedBoxes<GPUBuffer> {
    const { bins, marks: marksPerTile } = binsPerTile(grid);
    const rowCount = tileCount * bins;
    const columnBits = TILE_BITS - grid.binBits;
    const count = pieces.length / 2;
    const blocks = Math.ceil(count / BLOCK_SIZE);
    const sorted = this.sort(job, keys, indexBits, indexBits + columnBits + bitsFor(rowCount - 1));
    const unsorted = job.createBuffer(count * 2);
    this.device.queue.writeBuffer(unsorted, 0, pieces);
    const gathered = job.createResult(count * 2);
    const starts = job.createResult(rowCount + 1);
    const sizes = job.createNumbers(count, blocks, rowCount, indexBits, columnBits);
    job.run(this.shaders.gather, [sizes, sorted, unsorted, gathered, starts], blocks);
    const marks = job.createResult(tileCount * marksPerTile);
    const forMarks = job.createNumbers(count, blocks, grid.binBits, indexBits, columnBits);
    job.run(this.shaders.markBoxes, [forMarks, sorted, marks], blocks);
    return { marks, starts, pieces: gathered };
  }

  /** Sorts 64-bit numbers by the given bits. */
  private sort(
    job: Job,
    numbers: Uint32Array<ArrayBuffer>,
    firstBit: number,
    lastBit: number,
  ): GPUBuffer {
    const count = numbers.length / 2;
    const blocks = Math.ceil(count / BLOCK_SIZE);
    const { count: countDigits, scatter, sumUp } = this.shaders;
    const places = job.createBuffer(blocks * DIGITS);
    let source = job.createBuffer(count * 2);
    let target = job.createBuffer(count * 2);
    this.device.queue.writeBuffer(source, 0, numbers);
    for (let shift = firstBit; shift < lastBit; shift += DIGIT_BITS) {
      const round = job.createNumbers(count, blocks, shift);
      const buffers = [round, source, target, places];
      const forCount = job.createGroup(
        countDigits,
        new Map([0, 1, 3].map((binding) => [binding, buffers[binding]])),
      );
      job.runGroup(countDigits, forCount, blocks);
      this.scan(job, sumUp, places, blocks * DIGITS, 1);
      job.run(scatter, buffers, blocks);
      [source, target] = [target, source];
    }
    return source;
  }

  /** Replaces every value by the sum of those before it. Values have one or two numbers. */
  private scan(job: Job, { up, down }: Scan, values: GPUBuffer, count: number, numbers: 1 | 2) {
    const blocks = Math.ceil(count / BLOCK_SIZE);
    const sums = job.createBuffer(blocks * numbers);
    const buffers = [job.createNumbers(count), values, sums];
    // With a single block, the sum before it stays at zero.
    if (blocks > 1) {
      job.run(up, buffers, blocks);
      this.scan(job, { up, down }, sums, blocks, numbers);
    }
    job.run(down, buffers, blocks);
  }
}

async function compileSorter(device: GPUDevice) {
  const compileScan = (...definition: Parameters<typeof scanShader>): Promise<Scan> =>
    compileShaders(device, scanShader(...definition), ["up", "down"]);
  const [radix, rows, merge, gather, marks, sumUp, findFurthest] = await Promise.all([
    compileShaders(device, RADIX_SHADER, ["count", "scatter"]),
    compileShaders(device, ROWS_SHADER, ["findRows"]),
    compileShaders(device, MERGE_SHADER, ["findReaches", "countWires", "writeWires"]),
    compileShaders(device, GATHER_SHADER, ["gather"]),
    compileShaders(device, MAP_SHADER, ["markWires", "markBoxes"]),
    compileScan("u32", "0u", "return a + b;"),
    compileScan(
      "vec2u",
      "vec2u(0)",
      "if (a.x != b.x) { return select(a, b, b.x > a.x); } return vec2u(a.x, max(a.y, b.y));",
    ),
  ]);
  return { ...radix, ...rows, ...merge, ...gather, ...marks, sumUp, findFurthest };
}

/** Collects GPU work, and frees the buffers that were only needed for it. */
class Job {
  private readonly encoder: GPUCommandEncoder;
  private readonly pass: GPUComputePassEncoder;
  private readonly temporary: GPUBuffer[] = [];

  constructor(private readonly device: GPUDevice) {
    this.encoder = device.createCommandEncoder();
    this.pass = this.encoder.beginComputePass();
  }

  /** Creates a buffer that is freed at the end. */
  createBuffer(numbers: number, usage: number = 0): GPUBuffer {
    const buffer = createStorage(this.device, numbers, usage);
    this.temporary.push(buffer);
    return buffer;
  }

  /** Creates a buffer that stays. */
  createResult(numbers: number): GPUBuffer {
    return createStorage(this.device, numbers);
  }

  /** Creates a uniform buffer. */
  createNumbers(...numbers: number[]): GPUBuffer {
    // Long enough for the largest struct, `Grid`.
    const buffer = this.createBuffer(28, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    // Negative numbers keep their bits.
    this.device.queue.writeBuffer(buffer, 0, new Int32Array(numbers));
    return buffer;
  }

  createGroup(pipeline: GPUComputePipeline, buffers: Map<number, GPUBuffer>): GPUBindGroup {
    return this.device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [...buffers].map(([binding, buffer]) => ({ binding, resource: { buffer } })),
    });
  }

  run(pipeline: GPUComputePipeline, buffers: GPUBuffer[], workgroups: number): void {
    this.runGroup(pipeline, this.createGroup(pipeline, new Map(buffers.entries())), workgroups);
  }

  runGroup(pipeline: GPUComputePipeline, group: GPUBindGroup, workgroups: number): void {
    this.pass.setPipeline(pipeline);
    this.pass.setBindGroup(0, group);
    const lines = Math.ceil(workgroups / DISPATCH_WIDTH);
    this.pass.dispatchWorkgroups(lines > 1 ? DISPATCH_WIDTH : workgroups, lines);
  }

  /**
   * Runs everything and returns numbers from buffers: a certain count of each, from the start or
   * from the given place on. The lists are gone after `dispose`, and empty where the part is null.
   */
  async submitAndRead(
    ...parts: ([buffer: GPUBuffer, count: number, first?: number] | null)[]
  ): Promise<Uint32Array[]> {
    this.pass.end();
    const total = parts.reduce((sum, part) => sum + (part?.[1] ?? 0), 0);
    const copy = this.createBuffer(total, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
    let next = 0;
    for (const [buffer, count, first = 0] of parts.filter((part) => part !== null)) {
      this.encoder.copyBufferToBuffer(buffer, first * 4, copy, next * 4, count * 4);
      next += count;
    }
    this.device.queue.submit([this.encoder.finish()]);
    await copy.mapAsync(GPUMapMode.READ);
    const numbers = new Uint32Array(copy.getMappedRange());
    next = 0;
    return parts.map((part) => numbers.subarray(next, (next += part?.[1] ?? 0)));
  }

  dispose(): void {
    // Work that was submitted still finishes.
    this.temporary.forEach((buffer) => buffer.destroy());
  }
}

/** Where tracks are, as the shaders have it. */
export function trackNumbers({ tracks, origin, perTile }: TileTracks): number[] {
  const { direction, period, width, offsets } = tracks;
  const along = direction === "horizontal" ? 0 : 1;
  return [along, origin, period, width, offsets.length, perTile];
}

/** The lower edges of the tracks in a period. */
export function edgesOf({ offsets, width }: TileTracks["tracks"]): number[] {
  return offsets.map((offset) => offset - width / 2);
}

/** Creates a buffer that is filled with zeros. */
function createStorage(device: GPUDevice, numbers: number, usage: number = 0): GPUBuffer {
  const { STORAGE, COPY_SRC, COPY_DST } = GPUBufferUsage;
  // Bindings can't be smaller than what the shaders declare.
  const size = Math.max(numbers, 4) * 4;
  checkSize(device, size);
  return device.createBuffer({ size, usage: usage || STORAGE | COPY_SRC | COPY_DST });
}

/** Throws an error if the GPU can't handle a buffer of this size. */
export function checkSize({ limits }: GPUDevice, bytes: number): void {
  const most = Math.min(limits.maxStorageBufferBindingSize, limits.maxBufferSize);
  if (bytes <= most) return;
  const [needed, allowed] = [bytes, most].map((v) => (v / 1e9).toFixed(1));
  throw new Error(
    `The layout is too large. It needs ${needed} GB in one piece, and this GPU allows ${allowed} GB.`,
  );
}
