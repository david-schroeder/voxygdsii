import { Vector3, type PerspectiveCamera } from "three";

import type { CellLibrary } from "./cell-library";
import type { CellRows } from "./cell-rows";
import { RAYTRACER_WGSL } from "./raytracer.wgsl";

const CAMERA_BYTES = 64;
const WORKGROUP_SIZE = 8;
const BLOCK_BINDING = 4;

/** The rows that are being drawn. */
interface Scene {
  /** Buffers that belong to these rows only, not to the cell library. */
  buffers: GPUBuffer[];
  group: GPUBindGroup;
  library: CellLibrary;
  center: Vector3;
}

/**
 * Draws rows of standard cells by tracing a ray through every pixel.
 *
 * The first pass stores what each ray hits, and the second turns that into colors.
 * Post-processing effects belong after the first pass: it provides the distance,
 * the layer and the side of the box for every pixel.
 */
export class Raytracer {
  private readonly context: GPUCanvasContext;
  private readonly cameraBuffer: GPUBuffer;
  private readonly cameraGroup: GPUBindGroup;
  private readonly sceneLayout: GPUBindGroupLayout;
  private readonly tracePipeline: GPUComputePipeline;
  private readonly smoothPipeline: GPURenderPipeline;
  private readonly plainPipeline: GPURenderPipeline;
  /** Libraries that are in GPU memory. */
  private readonly uploaded = new Map<CellLibrary, GPUBuffer[]>();
  private hits: { texture: GPUTexture; write: GPUBindGroup; read: GPUBindGroup } | null = null;
  private scene: Scene | null = null;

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
    const cameraLayout = device.createBindGroupLayout({
      entries: [{ binding: 0, visibility, buffer: {} }],
    });
    this.sceneLayout = device.createBindGroupLayout({
      entries: [0, 1, 2, 3, 4, 5, 6].map((binding) => ({
        binding,
        visibility,
        buffer: { type: binding === BLOCK_BINDING ? "uniform" : "read-only-storage" },
      })),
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
    this.tracePipeline = device.createComputePipeline({
      layout: device.createPipelineLayout({
        bindGroupLayouts: [cameraLayout, this.sceneLayout, writeHits],
      }),
      compute: { module: shader, entryPoint: "traceMain" },
    });
    const shadeLayout = device.createPipelineLayout({
      bindGroupLayouts: [cameraLayout, this.sceneLayout, readHits],
    });
    const createShadePipeline = (constants?: Record<string, number>) =>
      device.createRenderPipeline({
        layout: shadeLayout,
        vertex: { module: shader, entryPoint: "fullScreen" },
        fragment: { module: shader, entryPoint: "shadeMain", targets: [{ format }], constants },
      });
    this.smoothPipeline = createShadePipeline();
    this.plainPipeline = createShadePipeline({ EDGE_RAYS: 0 });

    this.cameraBuffer = device.createBuffer({
      size: CAMERA_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.cameraGroup = device.createBindGroup({
      layout: cameraLayout,
      entries: [{ binding: 0, resource: { buffer: this.cameraBuffer } }],
    });
  }

  /**
   * Chooses the rows to draw. In the camera's space, lengths are in nm and the rows
   * are centered on the origin.
   */
  setRows({ library, blockData, rowData, placedData, min, max }: CellRows): void {
    this.scene?.buffers.forEach((buffer) => buffer.destroy());
    const buffers = [
      this.createBuffer("block", blockData, GPUBufferUsage.UNIFORM),
      this.createBuffer("rows", rowData),
      this.createBuffer("placed cells", placedData),
    ];
    this.scene = {
      buffers,
      library,
      center: new Vector3(...min).add(new Vector3(...max)).multiplyScalar(0.5),
      group: this.device.createBindGroup({
        layout: this.sceneLayout,
        entries: [...this.upload(library), ...buffers].map((buffer, binding) => ({
          binding,
          resource: { buffer },
        })),
      }),
    };
  }

  /** Sets the image size in pixels. */
  resize(width: number, height: number): void {
    this.canvas.width = width;
    this.canvas.height = height;
    this.hits?.texture.destroy();
    const texture = this.device.createTexture({
      size: [width, height],
      format: "rg32uint",
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
    });
    const entries = [{ binding: 0, resource: texture.createView() }];
    this.hits = {
      texture,
      write: this.device.createBindGroup({
        layout: this.tracePipeline.getBindGroupLayout(2),
        entries,
      }),
      read: this.device.createBindGroup({
        layout: this.smoothPipeline.getBindGroupLayout(2),
        entries,
      }),
    };
  }

  /**
   * Draws a frame. Smoothing the edges takes up to four extra rays per pixel, which can
   * take several times as long as the rest.
   */
  render(camera: PerspectiveCamera, smooth: boolean): void {
    if (!this.scene || !this.hits) return;
    this.writeCamera(camera, this.scene);
    const encoder = this.device.createCommandEncoder();

    const trace = encoder.beginComputePass();
    trace.setPipeline(this.tracePipeline);
    trace.setBindGroup(0, this.cameraGroup);
    trace.setBindGroup(1, this.scene.group);
    trace.setBindGroup(2, this.hits.write);
    trace.dispatchWorkgroups(
      Math.ceil(this.canvas.width / WORKGROUP_SIZE),
      Math.ceil(this.canvas.height / WORKGROUP_SIZE),
    );
    trace.end();

    const shade = encoder.beginRenderPass({
      colorAttachments: [
        { view: this.context.getCurrentTexture().createView(), loadOp: "clear", storeOp: "store" },
      ],
    });
    shade.setPipeline(smooth ? this.smoothPipeline : this.plainPipeline);
    shade.setBindGroup(0, this.cameraGroup);
    shade.setBindGroup(1, this.scene.group);
    shade.setBindGroup(2, this.hits.read);
    shade.draw(3);
    shade.end();

    this.device.queue.submit([encoder.finish()]);
  }

  /** Copies a library to GPU memory the first time it is used. */
  private upload(library: CellLibrary): GPUBuffer[] {
    let buffers = this.uploaded.get(library);
    if (!buffers) {
      const { layerData, cellData, runData, rectData } = library;
      buffers = [layerData, cellData, runData, rectData].map((data) =>
        this.createBuffer("cell library", data),
      );
      this.uploaded.set(library, buffers);
    }
    return buffers;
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
  private writeCamera(camera: PerspectiveCamera, { library, center }: Scene): void {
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
    this.device.queue.writeBuffer(this.cameraBuffer, 0, data);
  }
}
