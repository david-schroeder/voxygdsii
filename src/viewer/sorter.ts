import { bitsFor, SITE_SHIFT, type Layout, type WireLayer } from "./layout";
import {
  BLOCK_SIZE,
  DISPATCH_WIDTH,
  MERGE_SHADER,
  RADIX_SHADER,
  ROWS_SHADER,
  scanShader,
} from "./sorter.wgsl";

const DIGIT_BITS = 4;
const DIGITS = 2 ** DIGIT_BITS;

/** The wires of a layer, sorted and merged. */
export interface SortedWires {
  /** Per track: its first wire. One more at the end has the number of wires. */
  starts: GPUBuffer;
  /** Per wire: where it starts and ends. The buffer can be longer than needed. */
  wires: GPUBuffer;
  wireCount: number;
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

  /** Sorts the shapes of a layer by track and start, and merges those that touch. */
  async sortWires(layer: WireLayer): Promise<SortedWires> {
    const { shapes, trackCount, lengthBits, startBits } = layer;
    const count = shapes.length / 2;
    const blocks = Math.ceil(count / BLOCK_SIZE);
    const job = new Job(this.device);
    const lastBit = lengthBits + startBits + bitsFor(trackCount - 1);
    const sorted = this.sort(job, shapes, lengthBits, lastBit);

    const sizes = job.createNumbers(count, blocks, trackCount, lengthBits, startBits);
    const reaches = job.createBuffer(blocks * 2);
    // One more, which will have the total.
    const begun = job.createBuffer(blocks + 1);
    const wires = job.createResult(count * 2);
    const starts = job.createResult(trackCount + 1);
    const createGroup = (pipeline: GPUComputePipeline, bindings: number[]) => {
      const buffers = [sizes, sorted, reaches, begun, wires, starts];
      return job.createGroup(pipeline, new Map(bindings.map((i) => [i, buffers[i]])));
    };
    job.runGroup(this.findReaches, createGroup(this.findReaches, [0, 1, 2]), blocks);
    this.scan(job, this.findFurthest, reaches, blocks, 2);
    job.runGroup(this.countWires, createGroup(this.countWires, [0, 1, 2, 3]), blocks);
    this.scan(job, this.sumUp, begun, blocks + 1, 1);
    job.runGroup(this.writeWires, createGroup(this.writeWires, [0, 1, 2, 3, 4, 5]), blocks);
    const wireCount = await job.submitAndRead(begun, blocks);
    job.dispose();
    return { starts, wires, wireCount };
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
    const { STORAGE, COPY_SRC, COPY_DST } = GPUBufferUsage;
    const buffer = this.device.createBuffer({
      // Bindings can't be smaller than what the shaders declare.
      size: Math.max(numbers, 4) * 4,
      usage: usage || STORAGE | COPY_SRC | COPY_DST,
    });
    this.temporary.push(buffer);
    return buffer;
  }

  /** Creates a buffer that stays. */
  createResult(numbers: number): GPUBuffer {
    this.createBuffer(numbers);
    return this.temporary.pop()!;
  }

  /** Creates a uniform buffer. */
  createNumbers(...numbers: number[]): GPUBuffer {
    const buffer = this.createBuffer(8, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    this.device.queue.writeBuffer(buffer, 0, new Uint32Array(numbers));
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

  /** Runs everything and returns one number from a buffer. */
  async submitAndRead(buffer: GPUBuffer, index: number): Promise<number> {
    this.pass.end();
    const copy = this.createBuffer(1, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
    this.encoder.copyBufferToBuffer(buffer, index * 4, copy, 0, 4);
    this.device.queue.submit([this.encoder.finish()]);
    await copy.mapAsync(GPUMapMode.READ);
    return new Uint32Array(copy.getMappedRange())[0];
  }

  dispose(): void {
    // Work that was submitted still finishes.
    this.temporary.forEach((buffer) => buffer.destroy());
  }
}
