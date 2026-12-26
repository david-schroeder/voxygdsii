import type { Box } from "./drawings";
import { NET_PASS_WGSL } from "./net-pass.wgsl";
import { VIEW_BYTES, viewData, type EyeInUnits } from "./projection";
import { LatePipelines } from "./shaders";
/** What a net covers on a layer. Lengths are in grid units, from the corner of the first site. */
export interface NetLayer {
  /** Index into `Tech.layers`. */
  layer: number;
  boxes: Box[];
  bottom: number;
  top: number;
  /** As a number, with red in the highest of three bytes. */
  color: number;
}

/** Bytes per box: two corners in halves of a grid unit, two heights, the layer, and its color. */
const BOX_BYTES = 32;
/** The WGSL struct `Box`. */
export const BOX_BUFFER: GPUVertexBufferLayout = {
  ...{ arrayStride: BOX_BYTES, stepMode: "instance" },
  attributes: [
    { shaderLocation: 0, offset: 0, format: "sint32x2" },
    { shaderLocation: 1, offset: 8, format: "sint32x2" },
    { shaderLocation: 2, offset: 16, format: "float32x2" },
    { shaderLocation: 3, offset: 24, format: "uint32" },
    { shaderLocation: 4, offset: 28, format: "uint32" },
  ],
};

/** Copies boxes to the GPU. Returns null if there are none. */
export function uploadBoxes(device: GPUDevice, label: string, layers: NetLayer[]) {
  const count = layers.reduce((sum, { boxes }) => sum + boxes.length, 0);
  if (count === 0) return null;
  const data = new Int32Array((count * BOX_BYTES) / 4);
  const heights = new Float32Array(data.buffer);
  let at = 0;
  for (const { layer, boxes, bottom, top, color } of layers) {
    for (const box of boxes) {
      for (let k = 0; k < 4; k++) data[at + k] = Math.round(box[k] * 2);
      heights[at + 4] = bottom;
      heights[at + 5] = top;
      data[at + 6] = layer;
      data[at + 7] = color;
      at += BOX_BYTES / 4;
    }
  }
  const buffer = device.createBuffer({
    ...{ label, size: data.byteLength },
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(buffer, 0, data);
  return { buffer, count };
}
/** Bytes per pixel: what the rays have hit, and the depth of the boxes. */
const PIXEL_BYTES = 8;
const DEPTH_FORMAT = "depth32float";

/**
 * Draws a net into what the rays of a frame have hit, as if they had hit it. So its edges get as smooth
 * as those of everything else. It shines through what covers it. Without a net, this takes no time and
 * no memory.
 */
export class NetPass {
  /** The first one copies what the rays have hit, and the second one draws boxes. */
  private readonly pipelines: LatePipelines;
  private readonly layout: GPUBindGroupLayout;
  private readonly view: GPUBuffer;
  private boxes: { buffer: GPUBuffer; count: number } | null = null;
  private size: [width: number, height: number] = [0, 0];
  private screen: {
    textures: GPUTexture[];
    write: GPUBindGroup;
    read: GPUBindGroup;
    depth: GPUTextureView;
  } | null = null;

  /** `writeLayout` is for the texture that the trace pass writes to. */
  constructor(
    private readonly device: GPUDevice,
    private readonly writeLayout: GPUBindGroupLayout,
  ) {
    const { VERTEX, FRAGMENT } = GPUShaderStage;
    this.layout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: VERTEX | FRAGMENT, buffer: { type: "uniform" } },
        { binding: 1, visibility: FRAGMENT, texture: { sampleType: "uint" } },
      ],
    });
    this.pipelines = new LatePipelines(device, () => {
      const layout = device.createPipelineLayout({ bindGroupLayouts: [this.layout] });
      const shader = device.createShaderModule({ code: NET_PASS_WGSL });
      const targets = [{ format: "r32uint" as const }];
      return [
        {
          layout,
          vertex: { module: shader, entryPoint: "everywhere" },
          fragment: { module: shader, entryPoint: "copyMain", targets },
          depthStencil: { format: DEPTH_FORMAT, depthWriteEnabled: false, depthCompare: "always" },
        },
        {
          layout,
          vertex: {
            ...{ module: shader, entryPoint: "boxCorner" },
            buffers: [BOX_BUFFER],
          },
          fragment: { module: shader, entryPoint: "boxMain", targets },
          depthStencil: { format: DEPTH_FORMAT, depthWriteEnabled: true, depthCompare: "greater" },
        },
      ];
    });
    const usage = GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST;
    this.view = device.createBuffer({ size: VIEW_BYTES, usage });
  }

  /** Compiles what draws nets, so that the first one doesn't have to wait for it. */
  prepare(): Promise<void> {
    return this.pipelines.prepare();
  }

  get bytes(): number {
    const pixels = this.screen ? this.size[0] * this.size[1] : 0;
    return pixels * PIXEL_BYTES + (this.boxes?.buffer.size ?? 0);
  }

  /** Where the trace pass has to write what rays hit, or null if there is no net to draw. */
  get writeHits(): GPUBindGroup | null {
    return this.screen?.write ?? null;
  }

  /** Chooses the net, or none. Returns whether that changes anything. */
  set(layers: NetLayer[] | null): boolean {
    const before = this.boxes;
    this.boxes = uploadBoxes(this.device, "net", layers ?? []);
    before?.buffer.destroy();
    if (!before && !this.boxes) return false;
    this.createScreen();
    return true;
  }

  /** Sets the image size in pixels. */
  resize(width: number, height: number): void {
    this.size = [width, height];
    this.screen?.textures.forEach((texture) => texture.destroy());
    this.screen = null;
    this.createScreen();
  }

  /** Copies what the rays have hit to `hits`, and draws the net into it. */
  draw(encoder: GPUCommandEncoder, hits: GPUTextureView, view: EyeInUnits, options: DrawOptions) {
    const { boxes, screen } = this;
    if (!boxes || !screen) return;
    this.device.queue.writeBuffer(this.view, 0, viewData(view, this.size, options));
    const pass = encoder.beginRenderPass({
      colorAttachments: [{ view: hits, loadOp: "clear", storeOp: "store" }],
      timestampWrites: options.timestampWrites,
      depthStencilAttachment: {
        ...{ view: screen.depth, depthClearValue: 0 },
        ...{ depthLoadOp: "clear", depthStoreOp: "discard" },
      },
    });
    pass.setBindGroup(0, screen.read);
    const [copy, draw] = this.pipelines.all;
    pass.setPipeline(copy);
    pass.draw(3);
    pass.setPipeline(draw);
    pass.setVertexBuffer(0, boxes.buffer);
    pass.draw(18, boxes.count);
    pass.end();
  }

  /** Creates the textures if there is a net, and frees them if not. */
  private createScreen(): void {
    if (!this.boxes) {
      this.screen?.textures.forEach((texture) => texture.destroy());
      this.screen = null;
      return;
    }
    if (this.screen || this.size[0] === 0) return;
    const { STORAGE_BINDING, TEXTURE_BINDING, RENDER_ATTACHMENT } = GPUTextureUsage;
    const create = (format: GPUTextureFormat, usage: number) =>
      this.device.createTexture({ size: this.size, format, usage });
    const traced = create("r32uint", STORAGE_BINDING | TEXTURE_BINDING);
    const depth = create(DEPTH_FORMAT, RENDER_ATTACHMENT);
    const group = (layout: GPUBindGroupLayout, resources: GPUBindingResource[]) =>
      this.device.createBindGroup({
        layout,
        entries: resources.map((resource, binding) => ({ binding, resource })),
      });
    this.screen = {
      textures: [traced, depth],
      write: group(this.writeLayout, [traced.createView()]),
      read: group(this.layout, [{ buffer: this.view }, traced.createView()]),
      depth: depth.createView(),
    };
  }
}

interface DrawOptions {
  /** Where rays pass in each pixel. */
  offset: number[];
  /** Pixels of the image per CSS pixel. */
  scale: number;
  timestampWrites?: GPURenderPassTimestampWrites;
}
