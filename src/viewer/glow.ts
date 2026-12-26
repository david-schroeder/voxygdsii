import { GLOW_WGSL } from "./glow.wgsl";
import { BOX_BUFFER, uploadBoxes, type NetLayer } from "./net-pass";
import { VIEW_BYTES, viewData, type EyeInUnits } from "./projection";
import { LatePipelines } from "./shaders";

/** Bytes per pixel: the color of the boxes, and their depth. */
const PIXEL_BYTES = 8;
const COLOR_FORMAT = "rgba8unorm";
const DEPTH_FORMAT = "depth32float";

/**
 * Brightens boxes in the image that is shown. The image itself stays as it is, so this is fast enough to
 * follow the mouse. Without any boxes, it takes no time.
 */
export class Glow {
  /** The first one draws the boxes, and the second one puts them over the image. */
  private readonly pipelines: LatePipelines;
  private readonly drawLayout: GPUBindGroupLayout;
  private readonly showLayout: GPUBindGroupLayout;
  private readonly view: GPUBuffer;
  private boxes: { buffer: GPUBuffer; count: number } | null = null;
  private size: [width: number, height: number] = [0, 0];
  /** What the rays of the latest frames have hit. */
  private hits: GPUTextureView[] = [];
  /** Kept until the image has another size, because the mouse often gets back to something. */
  private screen: { color: GPUTexture; depth: GPUTexture; show: GPUBindGroup } | null = null;

  constructor(
    private readonly device: GPUDevice,
    format: GPUTextureFormat,
  ) {
    const { VERTEX, FRAGMENT } = GPUShaderStage;
    this.drawLayout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: VERTEX | FRAGMENT, buffer: { type: "uniform" } },
        { binding: 1, visibility: FRAGMENT, texture: { sampleType: "uint" } },
      ],
    });
    this.showLayout = device.createBindGroupLayout({
      entries: [{ binding: 2, visibility: FRAGMENT, texture: {} }],
    });
    this.pipelines = new LatePipelines(device, () => {
      const shaders = device.createShaderModule({ code: GLOW_WGSL });
      const layoutOf = (own: GPUBindGroupLayout) =>
        device.createPipelineLayout({ bindGroupLayouts: [own] });
      const over = { srcFactor: "one", dstFactor: "one-minus-src-alpha" } as const;
      const keep = { srcFactor: "zero", dstFactor: "one" } as const;
      return [
        {
          layout: layoutOf(this.drawLayout),
          vertex: { module: shaders, entryPoint: "boxCorner", buffers: [BOX_BUFFER] },
          fragment: {
            module: shaders,
            entryPoint: "glowMain",
            targets: [{ format: COLOR_FORMAT }],
          },
          depthStencil: { format: DEPTH_FORMAT, depthWriteEnabled: true, depthCompare: "greater" },
        },
        {
          layout: layoutOf(this.showLayout),
          vertex: { module: shaders, entryPoint: "everywhere" },
          fragment: {
            ...{ module: shaders, entryPoint: "showMain" },
            targets: [{ format, blend: { color: over, alpha: keep } }],
          },
        },
      ];
    });
    const usage = GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST;
    this.view = device.createBuffer({ size: VIEW_BYTES, usage });
  }

  /** Compiles what draws boxes, so that the first ones don't have to wait for it. */
  prepare(): Promise<void> {
    return this.pipelines.prepare();
  }

  get bytes(): number {
    const pixels = this.screen ? this.size[0] * this.size[1] : 0;
    return pixels * PIXEL_BYTES + (this.boxes?.buffer.size ?? 0);
  }

  /** Chooses the boxes, or none. Returns whether that changes anything. */
  set(layers: NetLayer[]): boolean {
    const before = this.boxes;
    this.boxes = uploadBoxes(this.device, "glow", layers);
    before?.buffer.destroy();
    return before !== null || this.boxes !== null;
  }

  /** Takes the images with what rays have hit, whenever there are new ones. */
  setHits(hits: GPUTextureView[], width: number, height: number): void {
    this.hits = hits;
    this.size = [width, height];
    this.screen?.color.destroy();
    this.screen?.depth.destroy();
    this.screen = null;
  }

  /**
   * Draws the boxes, but not into the image yet. `image` is the index of what the rays have hit, and
   * `scale` tells how many pixels there are per CSS pixel. Returns whether there are any.
   */
  draw(
    encoder: GPUCommandEncoder,
    eye: EyeInUnits,
    image: number,
    scale: number,
    timestampWrites?: GPURenderPassTimestampWrites,
  ): boolean {
    const { boxes, device } = this;
    if (!boxes || this.hits.length === 0) return false;
    const { color, depth } = (this.screen ??= this.createScreen());
    device.queue.writeBuffer(this.view, 0, viewData(eye, this.size, { scale }));
    const pass = encoder.beginRenderPass({
      colorAttachments: [{ view: color.createView(), loadOp: "clear", storeOp: "store" }],
      timestampWrites,
      depthStencilAttachment: {
        ...{ view: depth.createView(), depthClearValue: 0 },
        ...{ depthLoadOp: "clear", depthStoreOp: "discard" },
      },
    });
    const resources = [{ buffer: this.view }, this.hits[image]];
    const entries = resources.map((resource, binding) => ({ binding, resource }));
    pass.setPipeline(this.pipelines.all[0]);
    pass.setBindGroup(0, device.createBindGroup({ layout: this.drawLayout, entries }));
    pass.setVertexBuffer(0, boxes.buffer);
    pass.draw(18, boxes.count);
    pass.end();
    return true;
  }

  /** Puts what `draw` has drawn over an image. */
  show(pass: GPURenderPassEncoder): void {
    pass.setPipeline(this.pipelines.all[1]);
    pass.setBindGroup(0, this.screen!.show);
    pass.draw(3);
  }

  private createScreen() {
    const { TEXTURE_BINDING, RENDER_ATTACHMENT } = GPUTextureUsage;
    const create = (format: GPUTextureFormat, usage: number) =>
      this.device.createTexture({ size: this.size, format, usage });
    const color = create(COLOR_FORMAT, RENDER_ATTACHMENT | TEXTURE_BINDING);
    const depth = create(DEPTH_FORMAT, RENDER_ATTACHMENT);
    const entries = [{ binding: 2, resource: color.createView() }];
    const show = this.device.createBindGroup({ layout: this.showLayout, entries });
    return { color, depth, show };
  }
}
