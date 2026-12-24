import { Vector3, type PerspectiveCamera } from "three";

import { COLUMN_BYTES, type CellLibrary } from "./cell-library";
import type { CellRows } from "./cell-rows";
import { RAYTRACER_WGSL } from "./raytracer.wgsl";

const CAMERA_BYTES = 80;
const WORKGROUP_SIZE = 8;
const BAKE_WORKGROUP_SIZE = 64;
/** Extra rays for pixels on an edge in smoothed frames. */
const EDGE_RAYS = 4;
/** How many samples a smoothed frame counts as. */
const SMOOTHED_SAMPLES = 1 + EDGE_RAYS;

/** The rows that are being drawn. */
interface Scene {
  /** Buffers that belong to these rows only, not to the cell library. */
  buffers: GPUBuffer[];
  shapes: GPUBindGroup;
  group: GPUBindGroup;
  library: CellLibrary;
  center: Vector3;
}

/** A cell library in GPU memory. */
interface UploadedLibrary {
  shapes: GPUBindGroup;
  columns: GPUBuffer;
}

/** What depends on the image size. */
interface Image {
  textures: GPUTexture[];
  writeHits: GPUBindGroup;
  readHits: GPUBindGroup;
  average: GPUTextureView;
  readAverage: GPUBindGroup;
}

/**
 * Draws rows of standard cells by tracing a ray through every pixel.
 *
 * The first pass stores what each ray hits. The second turns that into colors and adds them
 * to an average of all frames since the last `restart`, and the third shows that average.
 * Post-processing effects belong after the first pass: it provides the distance for every
 * pixel, and for nearby cells the layer and the side of the box.
 */
export class Raytracer {
  private readonly context: GPUCanvasContext;
  private readonly cameraBuffer: GPUBuffer;
  private readonly cameraGroup: GPUBindGroup;
  private readonly shapesLayout: GPUBindGroupLayout;
  private readonly sceneLayout: GPUBindGroupLayout;
  private readonly bakePipeline: GPUComputePipeline;
  private readonly tracePipeline: GPUComputePipeline;
  private readonly smoothPipeline: GPURenderPipeline;
  private readonly plainPipeline: GPURenderPipeline;
  private readonly showPipeline: GPURenderPipeline;
  private readonly uploaded = new Map<CellLibrary, UploadedLibrary>();
  private image: Image | null = null;
  private scene: Scene | null = null;
  private sampleCount = 0;

  constructor(
    private readonly device: GPUDevice,
    private readonly canvas: HTMLCanvasElement,
  ) {
    const context = canvas.getContext("webgpu");
    if (!context) throw new Error("The browser could not set up the canvas for WebGPU.");
    this.context = context;
    const format = navigator.gpu.getPreferredCanvasFormat();
    context.configure({ device, format });

    const visibility = GPUShaderStage.COMPUTE | GPUShaderStage.FRAGMENT;
    const createLayout = (...buffers: GPUBufferBindingType[]) =>
      device.createBindGroupLayout({
        entries: buffers.map((type, binding) => ({ binding, visibility, buffer: { type } })),
      });
    const storage = "read-only-storage";
    const cameraLayout = createLayout("uniform");
    this.shapesLayout = createLayout(storage, storage, storage, storage);
    this.sceneLayout = createLayout("uniform", storage, storage, storage);
    const bakedLayout = device.createBindGroupLayout({
      entries: [{ binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } }],
    });
    const writeHits = device.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { format: "rg32uint" },
        },
      ],
    });
    const readHits = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "uint" } },
      ],
    });

    const shader = device.createShaderModule({ code: RAYTRACER_WGSL });
    this.bakePipeline = device.createComputePipeline({
      layout: device.createPipelineLayout({
        bindGroupLayouts: [null, this.shapesLayout, bakedLayout],
      }),
      compute: { module: shader, entryPoint: "bakeMain" },
    });
    this.tracePipeline = device.createComputePipeline({
      layout: device.createPipelineLayout({
        bindGroupLayouts: [cameraLayout, this.shapesLayout, this.sceneLayout, writeHits],
      }),
      compute: { module: shader, entryPoint: "traceMain" },
    });
    const vertex = { module: shader, entryPoint: "fullScreen" };
    const shadeLayout = device.createPipelineLayout({
      bindGroupLayouts: [cameraLayout, this.shapesLayout, this.sceneLayout, readHits],
    });
    // Mixes the new frame into the average, in proportion to the blend constant.
    const mix = { srcFactor: "constant", dstFactor: "one-minus-constant" } as const;
    const createShadePipeline = (edgeRays: number) =>
      device.createRenderPipeline({
        layout: shadeLayout,
        vertex,
        fragment: {
          module: shader,
          entryPoint: "shadeMain",
          targets: [{ format: "rgba16float", blend: { color: mix, alpha: mix } }],
          constants: { EDGE_RAYS: edgeRays },
        },
      });
    this.smoothPipeline = createShadePipeline(EDGE_RAYS);
    this.plainPipeline = createShadePipeline(0);
    this.showPipeline = device.createRenderPipeline({
      layout: "auto",
      vertex,
      fragment: { module: shader, entryPoint: "showMain", targets: [{ format }] },
    });

    this.cameraBuffer = device.createBuffer({
      size: CAMERA_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.cameraGroup = this.createGroup(cameraLayout, [this.cameraBuffer]);
  }

  /** Whether there are rows to draw and an image to draw them into. */
  get isReady(): boolean {
    return this.scene !== null && this.image !== null;
  }

  /** How many rays per pixel are in the image so far. */
  get samples(): number {
    return this.sampleCount;
  }

  /** Makes the next frame start a new image instead of refining the current one. */
  restart(): void {
    this.sampleCount = 0;
  }

  /**
   * Chooses the rows to draw. In the camera's space, lengths are in nm and the rows
   * are centered on the origin.
   */
  setRows({ library, blockData, rowData, placedData, min, max }: CellRows): void {
    this.scene?.buffers.forEach((buffer) => buffer.destroy());
    const { shapes, columns } = this.upload(library);
    const buffers = [
      this.createBuffer("block", blockData, GPUBufferUsage.UNIFORM),
      this.createBuffer("rows", rowData),
      this.createBuffer("placed cells", placedData),
    ];
    this.scene = {
      buffers,
      shapes,
      group: this.createGroup(this.sceneLayout, [...buffers, columns]),
      library,
      center: new Vector3(...min).add(new Vector3(...max)).multiplyScalar(0.5),
    };
    this.restart();
  }

  /** Sets the image size in pixels. */
  resize(width: number, height: number): void {
    this.canvas.width = width;
    this.canvas.height = height;
    this.image?.textures.forEach((texture) => texture.destroy());
    const createTexture = (format: GPUTextureFormat, usage: number) =>
      this.device.createTexture({
        size: [width, height],
        format,
        usage: usage | GPUTextureUsage.TEXTURE_BINDING,
      });
    const hits = createTexture("rg32uint", GPUTextureUsage.STORAGE_BINDING);
    const average = createTexture("rgba16float", GPUTextureUsage.RENDER_ATTACHMENT);
    const createGroup = (pipeline: GPUPipelineBase, index: number, texture: GPUTexture) =>
      this.device.createBindGroup({
        layout: pipeline.getBindGroupLayout(index),
        entries: [{ binding: 0, resource: texture.createView() }],
      });
    this.image = {
      textures: [hits, average],
      writeHits: createGroup(this.tracePipeline, 3, hits),
      readHits: createGroup(this.plainPipeline, 3, hits),
      average: average.createView(),
      readAverage: createGroup(this.showPipeline, 0, average),
    };
    this.restart();
  }

  /**
   * Draws a frame. Until the next `restart`, every frame refines the image by adding one ray
   * per pixel, each through a slightly different point.
   *
   * A smoothed frame adds more rays to pixels on an edge. That can take several times as
   * long, but looks better while the camera moves and there is no time to refine.
   */
  render(camera: PerspectiveCamera, smooth: boolean): void {
    const samples = smooth ? SMOOTHED_SAMPLES : 1;
    this.draw(camera, smooth, this.sampleCount, samples / (this.sampleCount + samples));
    this.sampleCount += samples;
  }

  /** Measures how long the first smoothed frame of a new image takes, in ms. Shows nothing. */
  async timeSmoothing(camera: PerspectiveCamera): Promise<number> {
    const start = performance.now();
    this.draw(camera, true, 0, 0);
    await this.device.queue.onSubmittedWorkDone();
    return performance.now() - start;
  }

  /** Adds a frame to the image that has the given samples already. It gets `share` of it. */
  private draw(camera: PerspectiveCamera, smooth: boolean, samples: number, share: number): void {
    const { scene, image } = this;
    if (!scene || !image) return;
    this.writeCamera(camera, scene, samples);
    const encoder = this.device.createCommandEncoder();
    const setGroups = (pass: GPUComputePassEncoder | GPURenderPassEncoder, hits: GPUBindGroup) =>
      [this.cameraGroup, scene.shapes, scene.group, hits].forEach((group, index) =>
        pass.setBindGroup(index, group),
      );

    const trace = encoder.beginComputePass();
    trace.setPipeline(this.tracePipeline);
    setGroups(trace, image.writeHits);
    trace.dispatchWorkgroups(
      Math.ceil(this.canvas.width / WORKGROUP_SIZE),
      Math.ceil(this.canvas.height / WORKGROUP_SIZE),
    );
    trace.end();

    const shade = encoder.beginRenderPass({
      colorAttachments: [{ view: image.average, loadOp: "load", storeOp: "store" }],
    });
    shade.setPipeline(smooth ? this.smoothPipeline : this.plainPipeline);
    setGroups(shade, image.readHits);
    shade.setBlendConstant([share, share, share, share]);
    shade.draw(3);
    shade.end();

    const show = encoder.beginRenderPass({
      colorAttachments: [
        { view: this.context.getCurrentTexture().createView(), loadOp: "clear", storeOp: "store" },
      ],
    });
    show.setPipeline(this.showPipeline);
    show.setBindGroup(0, image.readAverage);
    show.draw(3);
    show.end();

    this.device.queue.submit([encoder.finish()]);
  }

  /** Copies a library to GPU memory the first time it is used, and bakes its columns. */
  private upload(library: CellLibrary): UploadedLibrary {
    let uploaded = this.uploaded.get(library);
    if (!uploaded) {
      const { layerData, cellData, runData, rectData, columnCount } = library;
      const columns = this.device.createBuffer({
        label: "cell library",
        size: columnCount * COLUMN_BYTES,
        usage: GPUBufferUsage.STORAGE,
      });
      const shapes = this.createGroup(
        this.shapesLayout,
        [layerData, cellData, runData, rectData].map((data) =>
          this.createBuffer("cell library", data),
        ),
      );

      const encoder = this.device.createCommandEncoder();
      const bake = encoder.beginComputePass();
      bake.setPipeline(this.bakePipeline);
      bake.setBindGroup(1, shapes);
      bake.setBindGroup(2, this.createGroup(this.bakePipeline.getBindGroupLayout(2), [columns]));
      bake.dispatchWorkgroups(Math.ceil(columnCount / BAKE_WORKGROUP_SIZE));
      bake.end();
      this.device.queue.submit([encoder.finish()]);

      uploaded = { shapes, columns };
      this.uploaded.set(library, uploaded);
    }
    return uploaded;
  }

  private createGroup(layout: GPUBindGroupLayout, buffers: GPUBuffer[]): GPUBindGroup {
    const entries = buffers.map((buffer, binding) => ({ binding, resource: { buffer } }));
    return this.device.createBindGroup({ layout, entries });
  }

  private createBuffer(
    label: string,
    data: ArrayBuffer | ArrayBufferView<ArrayBuffer>,
    usage: number = GPUBufferUsage.STORAGE,
  ): GPUBuffer {
    const buffer = this.device.createBuffer({
      label,
      size: data.byteLength,
      usage: usage | GPUBufferUsage.COPY_DST,
    });
    this.device.queue.writeBuffer(buffer, 0, data);
    return buffer;
  }

  /** Writes the shader's `Camera` struct. */
  private writeCamera(camera: PerspectiveCamera, { library, center }: Scene, samples: number) {
    const { nmPerUnit, tech } = library;
    camera.updateMatrixWorld();
    const position = camera.position.clone().add(center);
    const site = Math.floor(position.x / tech.site.width);
    const row = Math.floor(position.y / tech.site.height);
    position.x -= site * tech.site.width;
    position.y -= row * tech.site.height;
    position.divideScalar(nmPerUnit);
    const [right, up, backward] = [new Vector3(), new Vector3(), new Vector3()];
    camera.matrixWorld.extractBasis(right, up, backward);
    const halfHeight = Math.tan((camera.fov * Math.PI) / 360);
    right.multiplyScalar(halfHeight * camera.aspect);
    up.multiplyScalar(halfHeight);

    const data = new Float32Array(CAMERA_BYTES / 4);
    data.set([...position, this.canvas.width, ...right, this.canvas.height], 0);
    data.set([...up, site, ...backward.negate(), row], 8);
    // The first ray goes through the center of the pixel, and the next ones spread out evenly.
    const offset = [0.7548777, 0.5698403].map((step) => (0.5 + samples * step) % 1);
    data.set([...offset, (2 * halfHeight) / this.canvas.height], 16);
    new Uint32Array(data.buffer)[19] = samples;
    this.device.queue.writeBuffer(this.cameraBuffer, 0, data);
  }
}
