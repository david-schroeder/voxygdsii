import { SITE_SHIFT, type Layout } from "./layout";
import {
  bitsFor,
  splitRuns,
  type LooseLayer,
  type PackedBoxes,
  type PackedWires,
  type Repeat,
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

/** A layer in GPU memory, sorted so that rays can search it. */
export interface SortedLayer {
  /**
   * One bit per bin, row by row, which is set if there is anything in it. With both wires and
   * boxes, the numbers of their two maps take turns.
   */
  map: GPUBuffer;
  wires: SortedWires | null;
  boxes: SortedBoxes | null;
}

/** The wires of a layer, sorted and merged. */
export interface SortedWires {
  /** Per track: its first wire. One more at the end has the number of wires. */
  starts: GPUBuffer;
  /**
   * Per wire: where it starts and ends. The highest bit of the start is set unless all of it
   * is fill, and that of the end if it is a run. The buffer can be longer than needed.
   */
  wires: GPUBuffer;
  wireCount: number;
  /** What runs repeat, if there are any. */
  repeat: Repeat | null;
}

/** The pieces of a layer's boxes, sorted by the row and column of their bin. */
export interface SortedBoxes {
  /** Per row of bins: its first piece. One more at the end has the number of pieces. */
  starts: GPUBuffer;
  /** Two numbers per piece, as in `PackedBoxes`. */
  pieces: GPUBuffer;
  pieceCount: number;
}

/** Size of a layer's map: numbers per row, number of maps, and all numbers together. */
export function mapSize({ bins, wires, boxes }: LooseLayer) {
  const words = Math.ceil(bins.columns / 32);
  const maps = wires && boxes ? 2 : 1;
  return { words, maps, numbers: words * bins.rows * maps };
}

/** A running total or maximum over a list. */
interface Scan {
  up: GPUComputePipeline;
  down: GPUComputePipeline;
}

/**
 * Sorts the parts of a layout on the GPU, so that rays can find them by binary search.
 * This beats the CPU from about 25,000 shapes. A million take about 20 ms.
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
  sortCells({ cells, rowCount }: Layout): { starts: GPUBuffer; placed: GPUBuffer } {
    const count = cells.length / 2;
    if (count === 0) {
      return { starts: createStorage(this.device, 1), placed: createStorage(this.device, 1) };
    }
    const job = new Job(this.device);
    const sorted = this.sort(job, cells, SITE_SHIFT, 32 + bitsFor(rowCount - 1));
    const placed = job.createResult(count);
    const starts = job.createResult(rowCount + 1);
    const blocks = Math.ceil(count / BLOCK_SIZE);
    const sizes = job.createNumbers(count, blocks, rowCount);
    job.run(this.findRows, [sizes, sorted, placed, starts], blocks);
    job.submit();
    job.dispose();
    return { starts, placed };
  }

  /** Sorts everything that a layer has outside the cells. */
  async sortLayer(layer: LooseLayer): Promise<SortedLayer> {
    const { wires, boxes } = layer;
    const map = createStorage(this.device, mapSize(layer).numbers);
    return {
      map,
      wires: wires && (await this.sortWires(wires, layer, map)),
      boxes: boxes && this.sortBoxes(boxes, layer, map),
    };
  }

  /** Sorts shapes by track and start, merges those that touch, and marks them on the map. */
  private async sortWires(
    packed: PackedWires,
    layer: LooseLayer,
    map: GPUBuffer,
  ): Promise<SortedWires> {
    const { shapes, trackCount, lengthBits, startBits, repeat } = packed;
    const count = shapes.length / 2;
    const blocks = Math.ceil(count / BLOCK_SIZE);
    const job = new Job(this.device);
    const firstBit = 2 + lengthBits;
    const lastBit = firstBit + startBits + bitsFor(trackCount - 1);
    const sorted = this.sort(job, shapes, firstBit, lastBit);

    const sizes = job.createNumbers(
      ...[count, blocks, trackCount, lengthBits, startBits],
      ...[repeat?.length ?? 0, repeat?.step ?? 0],
    );
    const reaches = job.createBuffer(blocks * 2);
    // One more, which will have the total.
    const begun = job.createBuffer(blocks + 1);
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
    this.scan(job, this.sumUp, begun, blocks + 1, 1);
    job.runGroup(this.writeWires, createGroup(this.writeWires, [0, 1, 2, 3, 4, 5]), blocks);
    const { tracks, origin } = packed;
    const { bins } = layer;
    const { words, maps } = mapSize(layer);
    const along = tracks.direction === "horizontal" ? 0 : 1;
    const [x, y] = along === 0 ? [origin.along, origin.across] : [origin.across, origin.along];
    const [fromLeft, fromBottom] = [x - bins.x, y - bins.y];
    const [start, across] = along === 0 ? [fromLeft, fromBottom] : [fromBottom, fromLeft];
    const grid = job.createNumbers(
      ...[count, blocks, words, bins.bits, firstBit, startBits],
      ...[along, start, tracks.period, tracks.width, tracks.offsets.length, maps],
      ...tracks.offsets.map((offset) => across + offset - tracks.width / 2),
    );
    job.run(this.markWires, [grid, sorted, map], blocks);
    const [[wireCount], conflictTracks] = await job.submitAndRead(
      { buffer: begun, first: blocks, count: 1 },
      { buffer: conflicts, first: 0, count: Math.ceil(trackCount / 32) },
    );
    job.dispose();
    if (conflictTracks.some((bits) => bits !== 0)) {
      starts.destroy();
      wires.destroy();
      return this.sortWires(splitRuns(packed, conflictTracks), layer, map);
    }
    return { starts, wires, wireCount, repeat };
  }

  /** Sorts pieces by the row and column of their bin, and marks them on the map. */
  private sortBoxes(packed: PackedBoxes, layer: LooseLayer, map: GPUBuffer): SortedBoxes {
    const { pieces, keys, indexBits, columnBits } = packed;
    const { bins } = layer;
    const { words, maps } = mapSize(layer);
    const count = pieces.length / 2;
    const blocks = Math.ceil(count / BLOCK_SIZE);
    const job = new Job(this.device);
    const sorted = this.sort(job, keys, indexBits, indexBits + columnBits + bitsFor(bins.rows - 1));
    const unsorted = job.createBuffer(count * 2);
    this.device.queue.writeBuffer(unsorted, 0, pieces);
    const gathered = job.createResult(count * 2);
    const starts = job.createResult(bins.rows + 1);
    const sizes = job.createNumbers(count, blocks, bins.rows, indexBits, columnBits);
    job.run(this.gather, [sizes, sorted, unsorted, gathered, starts], blocks);
    const grid = job.createNumbers(
      ...[count, blocks, words, bins.bits, indexBits, columnBits],
      ...[0, 0, 0, 0, 0, maps],
    );
    job.run(this.markBoxes, [grid, sorted, map], blocks);
    job.submit();
    job.dispose();
    return { starts, pieces: gathered, pieceCount: count };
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

  submit(): void {
    this.pass.end();
    this.device.queue.submit([this.encoder.finish()]);
  }

  /** Runs everything and returns some stretches of numbers from buffers. */
  async submitAndRead(
    ...parts: { buffer: GPUBuffer; first: number; count: number }[]
  ): Promise<Uint32Array[]> {
    this.pass.end();
    const usage = GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST;
    const copy = this.createBuffer(
      parts.reduce((sum, { count }) => sum + count, 0),
      usage,
    );
    let next = 0;
    for (const { buffer, first, count } of parts) {
      this.encoder.copyBufferToBuffer(buffer, first * 4, copy, next * 4, count * 4);
      next += count;
    }
    this.device.queue.submit([this.encoder.finish()]);
    await copy.mapAsync(GPUMapMode.READ);
    const numbers = new Uint32Array(copy.getMappedRange()).slice();
    next = 0;
    return parts.map(({ count }) => numbers.subarray(next, (next += count)));
  }

  dispose(): void {
    // Work that was submitted still finishes.
    this.temporary.forEach((buffer) => buffer.destroy());
  }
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
