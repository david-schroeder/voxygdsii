/** Frames that can be measured at once. Results take a few frames to come back. */
const FRAMES = 4;
/** Every timestamp is a 64-bit number of ns. */
const TIMESTAMP_BYTES = 8;

/** Measures how long each pass of a frame takes on the GPU. */
export class GpuTimer {
  private readonly queries: GPUQuerySet;
  private readonly resolved: GPUBuffer;
  /** Buffers that no frame is using. */
  private readonly free: GPUBuffer[];

  /** Returns null if the GPU or the browser can't measure time. */
  static create(device: GPUDevice, passes: number): GpuTimer | null {
    return device.features.has("timestamp-query") ? new GpuTimer(device, passes) : null;
  }

  private constructor(device: GPUDevice, passes: number) {
    const count = passes * 2;
    const size = count * TIMESTAMP_BYTES;
    const { QUERY_RESOLVE, COPY_SRC, COPY_DST, MAP_READ } = GPUBufferUsage;
    this.queries = device.createQuerySet({ type: "timestamp", count });
    this.resolved = device.createBuffer({ size, usage: QUERY_RESOLVE | COPY_SRC });
    this.free = Array.from({ length: FRAMES }, () =>
      device.createBuffer({ size, usage: COPY_DST | MAP_READ }),
    );
  }

  /** Starts to measure a frame. Returns null if too many others haven't come back yet. */
  start(): FrameTimer | null {
    const buffer = this.free.pop();
    if (!buffer) return null;
    return new FrameTimer(this.queries, this.resolved, buffer, () => this.free.push(buffer));
  }
}

/** Measures a single frame. */
class FrameTimer {
  constructor(
    private readonly queries: GPUQuerySet,
    private readonly resolved: GPUBuffer,
    private readonly buffer: GPUBuffer,
    private readonly release: () => void,
  ) {}

  /** What to pass as `timestampWrites` to a pass. */
  pass(index: number): GPUComputePassTimestampWrites & GPURenderPassTimestampWrites {
    return {
      querySet: this.queries,
      beginningOfPassWriteIndex: index * 2,
      endOfPassWriteIndex: index * 2 + 1,
    };
  }

  /** The same for several passes in a row, which are measured as one. */
  passes(
    index: number,
    { isFirst, isLast }: { isFirst: boolean; isLast: boolean },
  ): GPUComputePassTimestampWrites | undefined {
    if (!isFirst && !isLast) return undefined;
    return {
      querySet: this.queries,
      ...(isFirst ? { beginningOfPassWriteIndex: index * 2 } : {}),
      ...(isLast ? { endOfPassWriteIndex: index * 2 + 1 } : {}),
    };
  }

  /** Call this after the last pass. */
  finish(encoder: GPUCommandEncoder): void {
    encoder.resolveQuerySet(this.queries, 0, this.queries.count, this.resolved, 0);
    encoder.copyBufferToBuffer(this.resolved, this.buffer);
  }

  /** The time of each pass in ms, once the GPU is done. Null if the GPU is gone. */
  async read(): Promise<number[] | null> {
    const { buffer } = this;
    try {
      await buffer.mapAsync(GPUMapMode.READ);
    } catch {
      return null;
    }
    const stamps = new BigUint64Array(buffer.getMappedRange());
    const times = Array.from({ length: stamps.length / 2 }, (_, i) =>
      // Some GPUs reset their clock at times.
      Math.max(Number(stamps[i * 2 + 1] - stamps[i * 2]) / 1e6, 0),
    );
    buffer.unmap();
    this.release();
    return times;
  }
}
