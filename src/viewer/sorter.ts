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
export function binsPerTile({ binBits }: LayerGrid): { bins: number; marks: number } {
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
  private readonly count: GPUComputePipeline;
  private readonly scatter: GPUComputePipeline;
  private readonly findRows: GPUComputePipeline;
  private readonly findReaches: GPUComputePipeline;
  private readonly countWires: GPUComputePipeline;
  private readonly writeWires: GPUComputePipeline;
  private readonly gather: GPUComputePipeline;
  private readonly markWires: GPUComputePipeline;
  private readonly markBoxes: GPUComputePipeline;
  private readonly sumUp: Scan;
  private readonly findFurthest: Scan;

  constructor(private readonly device: GPUDevice) {
    const createPipelines = (code: string, ...entryPoints: string[]) => {
      const shader = device.createShaderModule({ code });
      return entryPoints.map((entryPoint) =>
        device.createComputePipeline({
          layout: "auto",
          compute: { module: shader, entryPoint },
        }),
      );
    };
    const createScan = (...definition: Parameters<typeof scanShader>): Scan => {
      const [up, down] = createPipelines(scanShader(...definition), "up", "down");
      return { up, down };
    };
    [this.count, this.scatter] = createPipelines(RADIX_SHADER, "count", "scatter");
    [this.findRows] = createPipelines(ROWS_SHADER, "findRows");
    [this.findReaches, this.countWires, this.writeWires] = createPipelines(
      MERGE_SHADER,
      ...["findReaches", "countWires", "writeWires"],
    );
    [this.gather] = createPipelines(GATHER_SHADER, "gather");
    [this.markWires, this.markBoxes] = createPipelines(MAP_SHADER, "markWires", "markBoxes");
    this.sumUp = createScan("u32", "0u", "return a + b;");
    this.findFurthest = createScan(
      "vec2u",
      "vec2u(0)",
      "if (a.x != b.x) { return select(a, b, b.x > a.x); } return vec2u(a.x, max(a.y, b.y));",
    );
  }

  /** Sorts cells by row and site. Returns the start of every row, and the cells. */
  async sortCells({
    cells,
    rowCount,
  }: Pick<Layout, "cells" | "rowCount">): Promise<{ starts: Uint32Array; placed: Uint32Array }> {
    const count = cells.length / 2;
    if (count === 0) return { starts: new Uint32Array(1), placed: new Uint32Array(1) };
    const job = new Job(this.device);
    const sorted = this.sort(job, cells, SITE_SHIFT, 32 + bitsFor(rowCount - 1));
    const placed = job.createBuffer(count);
    const starts = job.createBuffer(rowCount + 1);
    const blocks = Math.ceil(count / BLOCK_SIZE);
    const sizes = job.createNumbers(count, blocks, rowCount);
    job.run(this.findRows, [sizes, sorted, placed, starts], blocks);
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
    job.runGroup(this.findReaches, createGroup(this.findReaches, [0, 1, 2]), blocks);
    this.scan(job, this.findFurthest, reaches, blocks, 2);
    job.runGroup(this.countWires, createGroup(this.countWires, [0, 1, 2, 3, 6]), blocks);
    this.scan(job, this.sumUp, begun, begun.size / 4, 1);
    job.runGroup(this.writeWires, createGroup(this.writeWires, [0, 1, 2, 3, 4, 5]), blocks);

    const marks = job.createResult(tileCount * binsPerTile(grid).marks);
    const forMarks = job.createNumbers(
      ...[count, blocks, grid.binBits, firstBit, START_BITS],
      ...trackNumbers({ tracks, origin, perTile, repeat }),
      ...[0, ...edgesOf(tracks)],
    );
    job.run(this.markWires, [forMarks, sorted, marks, tiles], blocks);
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
    job.run(this.gather, [sizes, sorted, unsorted, gathered, starts], blocks);
    const marks = job.createResult(tileCount * marksPerTile);
    const forMarks = job.createNumbers(count, blocks, grid.binBits, indexBits, columnBits);
    job.run(this.markBoxes, [forMarks, sorted, marks], blocks);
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
    const places = job.createBuffer(blocks * DIGITS);
    let source = job.createBuffer(count * 2);
    let target = job.createBuffer(count * 2);
    this.device.queue.writeBuffer(source, 0, numbers);
    for (let shift = firstBit; shift < lastBit; shift += DIGIT_BITS) {
      const round = job.createNumbers(count, blocks, shift);
      const buffers = [round, source, target, places];
      const forCount = job.createGroup(
        this.count,
        new Map([0, 1, 3].map((binding) => [binding, buffers[binding]])),
      );
      job.runGroup(this.count, forCount, blocks);
      this.scan(job, this.sumUp, places, blocks * DIGITS, 1);
      job.run(this.scatter, buffers, blocks);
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
