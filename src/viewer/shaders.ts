/**
 * Compiles compute shaders. The browser does that with several threads. Creating pipelines the simple
 * way compiles them one after the other, and everything else for the GPU waits until all are done.
 */
export function compileShaders<Name extends string>(
  device: GPUDevice,
  code: string,
  names: Name[],
  constants?: Record<string, number>,
): Promise<Record<Name, GPUComputePipeline>> {
  const shader = device.createShaderModule({ code });
  const compile = async (entryPoint: Name) => {
    const compute = { module: shader, entryPoint, constants };
    return [entryPoint, await device.createComputePipelineAsync({ layout: "auto", compute })];
  };
  return Promise.all(names.map(compile)).then(
    (compiled) => Object.fromEntries(compiled) as Record<Name, GPUComputePipeline>,
  );
}

/** Render pipelines that the first images don't need. */
export class LatePipelines {
  private compiled: GPURenderPipeline[] | null = null;

  constructor(
    private readonly device: GPUDevice,
    private readonly describe: () => GPURenderPipelineDescriptor[],
  ) {}

  /** Compiles them in the background, so that nothing has to wait for them later. */
  async prepare(): Promise<void> {
    const compiled = await Promise.all(
      this.describe().map((descriptor) => this.device.createRenderPipelineAsync(descriptor)),
    );
    this.compiled ??= compiled;
  }

  /** If they aren't there yet, the GPU waits for them. */
  get all(): GPURenderPipeline[] {
    this.compiled ??= this.describe().map((descriptor) =>
      this.device.createRenderPipeline(descriptor),
    );
    return this.compiled;
  }
}
