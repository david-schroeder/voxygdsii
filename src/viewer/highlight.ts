import type { Vector3 } from "three";

import type { Box } from "./drawings";
import { HIGHLIGHT_WGSL } from "./highlight.wgsl";
import { outlineOf } from "./outline";

/** What to highlight. Lengths are in grid units, from the corner of the first site. */
export interface HighlightedShape {
  /** Index into `Tech.layers`. */
  layer: number;
  /** They don't overlap. */
  boxes: Box[];
  bottom: number;
  top: number;
}

/** What the camera sees, as in `Eye`, but in grid units. */
interface EyeInUnits {
  position: Vector3;
  right: Vector3;
  up: Vector3;
  forward: Vector3;
}

/** Bytes per line or face: two points in halves of a grid unit, and two heights. */
const PART_BYTES = 24;
const VIEW_BYTES = 80;

/** Draws a shape over the image, with lines around it. It costs nothing while there is none. */
export class Highlight {
  private readonly faces: GPURenderPipeline;
  private readonly seams: GPURenderPipeline;
  private readonly lines: GPURenderPipeline;
  private readonly layout: GPUBindGroupLayout;
  private readonly view: GPUBuffer;
  private group: GPUBindGroup | null = null;
  /** The faces come first, and then the edges. */
  private parts: { buffer: GPUBuffer; faceCount: number; edgeCount: number } | null = null;
  private layer = 0;

  constructor(
    private readonly device: GPUDevice,
    format: GPUTextureFormat,
  ) {
    const { VERTEX, FRAGMENT } = GPUShaderStage;
    this.layout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: VERTEX | FRAGMENT, buffer: { type: "uniform" } },
        {
          ...{ binding: 1, visibility: FRAGMENT },
          texture: { sampleType: "uint", viewDimension: "2d-array" },
        },
      ],
    });
    const layout = device.createPipelineLayout({ bindGroupLayouts: [this.layout] });
    const shader = device.createShaderModule({ code: HIGHLIGHT_WGSL });
    const mix = { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha" } as const;
    const keep = { srcFactor: "zero", dstFactor: "one" } as const;
    const createPipeline = (corner: string, entryPoint: string) =>
      device.createRenderPipeline({
        layout,
        vertex: {
          ...{ module: shader, entryPoint: corner },
          buffers: [
            {
              ...{ arrayStride: PART_BYTES, stepMode: "instance" },
              attributes: [
                { shaderLocation: 0, offset: 0, format: "sint32x2" },
                { shaderLocation: 1, offset: 8, format: "sint32x2" },
                { shaderLocation: 2, offset: 16, format: "float32x2" },
              ],
            },
          ],
        },
        fragment: {
          ...{ module: shader, entryPoint },
          targets: [{ format, blend: { color: mix, alpha: keep } }],
        },
        primitive: { topology: "triangle-strip" },
      });
    this.faces = createPipeline("faceCorner", "faceMain");
    this.seams = createPipeline("lineCorner", "seamMain");
    this.lines = createPipeline("lineCorner", "lineMain");
    const usage = GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST;
    this.view = device.createBuffer({ size: VIEW_BYTES, usage });
  }

  get bytes(): number {
    return this.parts?.buffer.size ?? 0;
  }

  /** Chooses the shape, or none. */
  set(shape: HighlightedShape | null): void {
    this.parts?.buffer.destroy();
    this.parts = null;
    if (!shape) return;
    const { boxes, bottom, top, layer } = shape;
    const { edges, corners } = outlineOf(boxes);
    const faces = [
      ...boxes.flatMap((box) => [
        [...box, bottom, bottom],
        [...box, top, top],
      ]),
      ...edges.map((edge) => [...edge, bottom, top]),
    ];
    const lines = [
      ...edges.flatMap((edge) => [
        [...edge, bottom, bottom],
        [...edge, top, top],
      ]),
      ...corners.map(([x, y]) => [x, y, x, y, bottom, top]),
    ];
    const data = new Int32Array(((faces.length + lines.length) * PART_BYTES) / 4);
    const heights = new Float32Array(data.buffer);
    [...faces, ...lines].forEach((numbers, i) => {
      const at = (i * PART_BYTES) / 4;
      for (let k = 0; k < 4; k++) data[at + k] = Math.round(numbers[k] * 2);
      heights.set(numbers.slice(4), at + 4);
    });
    const buffer = this.device.createBuffer({
      ...{ label: "highlight", size: data.byteLength },
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
    this.device.queue.writeBuffer(buffer, 0, data);
    this.parts = { buffer, faceCount: faces.length, edgeCount: lines.length };
    this.layer = layer;
  }

  /** Takes the images with what rays have hit, whenever there are new ones. */
  setHits(hits: GPUTexture): void {
    const resources = [{ buffer: this.view }, hits.createView({ dimension: "2d-array" })];
    this.group = this.device.createBindGroup({
      layout: this.layout,
      entries: resources.map((resource, binding) => ({ binding, resource })),
    });
  }

  /**
   * Draws the shape over an image with this size in pixels. `image` is the index of what the rays have
   * hit, and `scale` tells how many pixels there are per CSS pixel.
   */
  draw(
    pass: GPURenderPassEncoder,
    { position, right, up, forward }: EyeInUnits,
    [width, height]: [number, number],
    image: number,
    scale: number,
  ): void {
    const { parts, group } = this;
    if (!parts || !group) return;
    const corner = [position.x, position.y].map((v) => Math.floor(v * 2));
    const data = new Float32Array(VIEW_BYTES / 4);
    const numbers = new Int32Array(data.buffer);
    data.set([...right, width, ...up, height, ...forward, scale], 0);
    data.set([position.x - corner[0] / 2, position.y - corner[1] / 2, position.z], 12);
    numbers.set([this.layer, ...corner, image], 15);
    this.device.queue.writeBuffer(this.view, 0, data);
    pass.setBindGroup(0, group);
    pass.setVertexBuffer(0, parts.buffer);
    pass.setPipeline(this.faces);
    pass.draw(4, parts.faceCount);
    for (const pipeline of [this.seams, this.lines]) {
      pass.setPipeline(pipeline);
      pass.draw(4, parts.edgeCount, 0, parts.faceCount);
    }
  }
}
