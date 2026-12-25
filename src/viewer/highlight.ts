import type { Box } from "./drawings";
import { HIGHLIGHT_WGSL } from "./highlight.wgsl";
import { outlineOf } from "./outline";
import { VIEW_BYTES, viewData, type EyeInUnits } from "./projection";
import { LatePipelines } from "./shaders";
/** What to highlight. Lengths are in grid units, from the corner of the first site. */
export interface HighlightedShape {
  /** Index into `Tech.layers`. */
  layer: number;
  /** They don't overlap. */
  boxes: Box[];
  bottom: number;
  top: number;
}

/** Bytes per line or face: two points in halves of a grid unit, two heights, and the layer. */
const PART_BYTES = 28;

/** Draws shapes over the image, with lines around them. It costs nothing while there are none. */
export class Highlight {
  /** For the faces, the seams and the lines. */
  private readonly pipelines: LatePipelines;
  private readonly layout: GPUBindGroupLayout;
  private readonly view: GPUBuffer;
  private group: GPUBindGroup | null = null;
  /** The faces come first, and then the edges. */
  private parts: { buffer: GPUBuffer; faceCount: number; edgeCount: number } | null = null;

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
    this.pipelines = new LatePipelines(device, () => {
      const layout = device.createPipelineLayout({ bindGroupLayouts: [this.layout] });
      const shader = device.createShaderModule({ code: HIGHLIGHT_WGSL });
      const mix = { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha" } as const;
      const keep = { srcFactor: "zero", dstFactor: "one" } as const;
      const describe = (corner: string, entryPoint: string): GPURenderPipelineDescriptor => ({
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
                { shaderLocation: 3, offset: 24, format: "uint32" },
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
      return [
        describe("faceCorner", "faceMain"),
        describe("lineCorner", "seamMain"),
        describe("lineCorner", "lineMain"),
      ];
    });
    const usage = GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST;
    this.view = device.createBuffer({ size: VIEW_BYTES, usage });
  }

  get bytes(): number {
    return this.parts?.buffer.size ?? 0;
  }

  /** Compiles what draws shapes, so that the first one doesn't have to wait for it. */
  prepare(): Promise<void> {
    return this.pipelines.prepare();
  }

  /** Chooses the shapes, or none. */
  set(shapes: HighlightedShape[]): void {
    this.parts?.buffer.destroy();
    this.parts = null;
    if (shapes.length === 0) return;
    const parts = shapes.map(partsOf);
    const [faces, lines] = [
      parts.flatMap(({ faces }) => faces),
      parts.flatMap(({ lines }) => lines),
    ];
    const data = new Int32Array(((faces.length + lines.length) * PART_BYTES) / 4);
    const heights = new Float32Array(data.buffer);
    [...faces, ...lines].forEach((numbers, i) => {
      const at = (i * PART_BYTES) / 4;
      for (let k = 0; k < 4; k++) data[at + k] = Math.round(numbers[k] * 2);
      heights.set(numbers.slice(4, 6), at + 4);
      data[at + 6] = numbers[6];
    });
    const buffer = this.device.createBuffer({
      ...{ label: "highlight", size: data.byteLength },
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
    this.device.queue.writeBuffer(buffer, 0, data);
    this.parts = { buffer, faceCount: faces.length, edgeCount: lines.length };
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
   * Draws the shapes over an image with this size in pixels. `image` is the index of what the rays have
   * hit, and `scale` tells how many pixels there are per CSS pixel.
   */
  draw(
    pass: GPURenderPassEncoder,
    eye: EyeInUnits,
    size: [width: number, height: number],
    image: number,
    scale: number,
  ): void {
    const { parts, group } = this;
    if (!parts || !group) return;
    this.device.queue.writeBuffer(this.view, 0, viewData(eye, size, { scale, image }));
    pass.setBindGroup(0, group);
    pass.setVertexBuffer(0, parts.buffer);
    const [faces, ...edges] = this.pipelines.all;
    pass.setPipeline(faces);
    pass.draw(4, parts.faceCount);
    for (const pipeline of edges) {
      pass.setPipeline(pipeline);
      pass.draw(4, parts.edgeCount, 0, parts.faceCount);
    }
  }
}

/** The faces and edges of a shape: two points, their heights, and the layer. */
function partsOf({ boxes, bottom, top, layer }: HighlightedShape) {
  const { edges, corners } = outlineOf(boxes);
  const faces = [
    ...boxes.flatMap((box) => [
      [...box, bottom, bottom, layer],
      [...box, top, top, layer],
    ]),
    ...edges.map((edge) => [...edge, bottom, top, layer]),
  ];
  const lines = [
    ...edges.flatMap((edge) => [
      [...edge, bottom, bottom, layer],
      [...edge, top, top, layer],
    ]),
    ...corners.map(([x, y]) => [x, y, x, y, bottom, top, layer]),
  ];
  return { faces, lines };
}
