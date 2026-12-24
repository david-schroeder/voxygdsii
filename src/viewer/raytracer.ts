import { Vector3, type PerspectiveCamera } from "three";

import { COLUMN_BYTES, LAYER_BYTES, type CellLibrary } from "./cell-library";
import { coveredEnds, CoverageMapper, type CoveragePlan, type LooseLists } from "./coverage";
import type { FrameTime } from "./frame-history";
import { GpuTimer } from "./gpu-timer";
import type { Layout } from "./layout";
import type { LooseLayer, Repeat } from "./loose-layers";
import type { GpuMemory, LooseMemory } from "./memory";
import { MAX_LOOSE_LAYERS, RAYTRACER_WGSL } from "./raytracer.wgsl";
import { checkSize, mapSize, Sorter } from "./sorter";

const CAMERA_BYTES = 80;
// Size of the WGSL struct `LooseLayer`, and where its list starts in `LooseLayers`.
const LOOSE_LAYER_BYTES = 160;
const LOOSE_LIST_OFFSET = 16;
// The same for `CoveredLayer` and `Coverage`.
const COVERED_LAYER_BYTES = 32;
const COVERED_LIST_OFFSET = 32;
const WORKGROUP_SIZE = 8;
const BAKE_WORKGROUP_SIZE = 64;
/** Bindings can't be empty, and have to hold at least one of the structs that they are lists of. */
const SMALLEST_BUFFER = 64;
/** Rays that hit the ground at a flat angle average up to this many places in a map. */
const MAP_SAMPLES = 8;
/** The height of hidden layers, which no ray through a cell can reach. In grid units. */
const OUT_OF_REACH = 1e9;
/** Extra rays for pixels on an edge in smoothed frames. */
const EDGE_RAYS = 4;
/** How many samples a smoothed frame counts as. */
const SMOOTHED_SAMPLES = 1 + EDGE_RAYS;
// What takes turns on the GPU to draw a frame.
const [TRACE, SHADE, SHOW] = [0, 1, 2];
/** Per pixel, in the textures for hits and for the average. */
const IMAGE_PIXEL_BYTES = 16;

/** A layout in GPU memory. None of this depends on which layers are visible. */
export interface Scene {
  layout: Layout;
  center: Vector3;
  /** The first cell of each row, and the sorted cells. */
  starts: GPUBuffer;
  placed: GPUBuffer;
  /** The lists of all loose layers. */
  shapes: GPUBuffer;
  /** Where they are, by layer, as in `Layout.loose`. */
  loose: SortedLoose[];
}

/** Where the lists of a loose layer are in the buffer that all layers share. */
interface SortedLoose {
  lists: LooseLists;
  /** Where they start, counted in numbers. A list that the layer doesn't have is at 0. */
  places: { mark: number; track: number; wire: number; row: number; piece: number };
  repeat: Repeat | null;
  /** Bytes. */
  memory: Omit<LooseMemory, "map">;
}

/** What rays need to know about the visible layers of the scene. */
interface VisibleLayers {
  buffers: GPUBuffer[];
  /** How much of each layer is covered from place to place, for distant views. */
  coverage: GPUTexture;
  group: GPUBindGroup;
  /** Size of the map of each layer, as in `Layout.loose`. */
  mapBytes: number[];
}

/** A cell library in GPU memory. */
interface UploadedLibrary {
  buffers: GPUBuffer[];
  /** The WGSL list of `Layer`. */
  layers: GPUBuffer;
  shapes: GPUBindGroup;
  columns: GPUBuffer;
  /** All layers that its cells have, as indices into `Tech.layers`. */
  used: Set<number>;
  /** Which of them were hidden when the columns were baked. Null before that. */
  hidden: string | null;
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
 * Draws standard cells and what is outside of them by tracing a ray through every pixel.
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
  private readonly sorter: Sorter;
  private readonly mapper: CoverageMapper;
  private readonly sampler: GPUSampler;
  /** Null if the browser can't measure GPU time. */
  private readonly timer: GpuTimer | null;
  private readonly uploaded = new Map<CellLibrary, UploadedLibrary>();
  private image: Image | null = null;
  private scene: Scene | null = null;
  /** Belongs to the scene. */
  private visible: VisibleLayers | null = null;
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
    const createLayout = (
      buffers: GPUBufferBindingType[],
      others: Omit<GPUBindGroupLayoutEntry, "binding" | "visibility">[] = [],
    ) =>
      device.createBindGroupLayout({
        entries: [...buffers.map((type) => ({ buffer: { type } })), ...others].map(
          (entry, binding) => ({ binding, visibility, ...entry }),
        ),
      });
    const storage = "read-only-storage";
    const cameraLayout = createLayout(["uniform"]);
    this.shapesLayout = createLayout([storage, storage, storage, storage]);
    this.sceneLayout = createLayout(
      ["uniform", storage, storage, storage, "uniform", storage, "uniform"],
      [{ texture: { viewDimension: "2d-array" } }, { sampler: {} }],
    );
    this.sorter = new Sorter(device);
    this.mapper = new CoverageMapper(device);
    this.timer = GpuTimer.create(device, 3);
    this.sampler = device.createSampler({
      ...{ minFilter: "linear", magFilter: "linear", mipmapFilter: "linear" },
      maxAnisotropy: MAP_SAMPLES,
    });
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

  /** Whether there is a layout to draw and an image to draw them into. */
  get isReady(): boolean {
    return this.scene !== null && this.image !== null;
  }

  /** How many rays per pixel are in the image so far. */
  get samples(): number {
    return this.sampleCount;
  }

  /** What takes GPU memory, apart from the image. */
  get memory(): GpuMemory {
    const { scene, visible } = this;
    const libraries = [...this.uploaded.values()].flatMap(({ buffers }) => buffers);
    return {
      loose: scene?.loose.map(({ memory }, i) => ({ ...memory, map: visible!.mapBytes[i] })) ?? [],
      cells: scene ? scene.starts.size + scene.placed.size : 0,
      libraries: libraries.reduce((sum, { size }) => sum + size, 0),
    };
  }

  /** Size of the image in GPU memory, in bytes. The browser's own copies come on top. */
  get imageBytes(): number {
    return this.image ? this.canvas.width * this.canvas.height * IMAGE_PIXEL_BYTES : 0;
  }

  /** Makes the next frame start a new image instead of refining the current one. */
  restart(): void {
    this.sampleCount = 0;
  }

  /** Sorts a layout and copies it to GPU memory. Pass the result to `show` or `free`. */
  async load(layout: Layout): Promise<Scene> {
    const { min, max } = layout;
    const { starts, placed } = this.sorter.sortCells(layout);
    return {
      ...{ layout, starts, placed },
      ...(await this.loadLoose(layout)),
      center: new Vector3(...min).add(new Vector3(...max)).multiplyScalar(0.5),
    };
  }

  /**
   * Chooses the layout to draw, and frees the one before. In the camera's space, lengths are
   * in nm and the layout is centered on the origin.
   */
  show(scene: Scene, hidden: ReadonlySet<number> = new Set()): void {
    if (this.scene) this.free(this.scene);
    this.scene = scene;
    this.hide(hidden);
  }

  /** Leaves these layers out, as indices into `Tech.layers`, and shows all others. */
  hide(hidden: ReadonlySet<number>): void {
    const { scene } = this;
    if (!scene) return;
    this.freeVisible();
    this.visible = this.prepareVisible(scene, hidden);
    this.restart();
  }

  free({ starts, placed, shapes }: Scene): void {
    [starts, placed, shapes].forEach((buffer) => buffer.destroy());
  }

  private freeVisible(): void {
    this.visible?.buffers.forEach((buffer) => buffer.destroy());
    this.visible?.coverage.destroy();
    this.visible = null;
  }

  /** Frees a cell library. The layout that is shown must not use it. */
  forget(library: CellLibrary): void {
    this.uploaded.get(library)?.buffers.forEach((buffer) => buffer.destroy());
    this.uploaded.delete(library);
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
   *
   * Returns how long the frame takes, or null if that isn't measured.
   */
  async render(camera: PerspectiveCamera, smooth: boolean): Promise<FrameTime | null> {
    const samples = smooth ? SMOOTHED_SAMPLES : 1;
    const timer = this.timer?.start() ?? null;
    this.draw(camera, smooth, this.sampleCount, samples / (this.sampleCount + samples), timer);
    this.sampleCount += samples;
    const times = await timer?.read();
    return times ? { trace: times[TRACE], shade: times[SHADE], show: times[SHOW] } : null;
  }

  /** Measures how long the first smoothed frame of a new image takes, in ms. Shows nothing. */
  async timeSmoothing(camera: PerspectiveCamera): Promise<number> {
    const start = performance.now();
    this.draw(camera, true, 0, 0, null);
    await this.device.queue.onSubmittedWorkDone();
    return performance.now() - start;
  }

  /** Adds a frame to the image that has the given samples already. It gets `share` of it. */
  private draw(
    camera: PerspectiveCamera,
    smooth: boolean,
    samples: number,
    share: number,
    timer: ReturnType<GpuTimer["start"]>,
  ): void {
    const { scene, visible, image } = this;
    if (!scene || !visible || !image) return;
    const { shapes } = this.upload(scene.layout.library);
    this.writeCamera(camera, scene, samples);
    const encoder = this.device.createCommandEncoder();
    const setGroups = (pass: GPUComputePassEncoder | GPURenderPassEncoder, hits: GPUBindGroup) =>
      [this.cameraGroup, shapes, visible.group, hits].forEach((group, index) =>
        pass.setBindGroup(index, group),
      );

    const trace = encoder.beginComputePass({ timestampWrites: timer?.pass(TRACE) });
    trace.setPipeline(this.tracePipeline);
    setGroups(trace, image.writeHits);
    trace.dispatchWorkgroups(
      Math.ceil(this.canvas.width / WORKGROUP_SIZE),
      Math.ceil(this.canvas.height / WORKGROUP_SIZE),
    );
    trace.end();

    const shade = encoder.beginRenderPass({
      colorAttachments: [{ view: image.average, loadOp: "load", storeOp: "store" }],
      timestampWrites: timer?.pass(SHADE),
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
      timestampWrites: timer?.pass(SHOW),
    });
    show.setPipeline(this.showPipeline);
    show.setBindGroup(0, image.readAverage);
    show.draw(3);
    show.end();

    timer?.finish(encoder);
    this.device.queue.submit([encoder.finish()]);
  }

  /** Sorts what is outside the cells, and joins it in one buffer. The shader can't have more. */
  private async loadLoose({ loose }: Layout): Promise<Pick<Scene, "shapes" | "loose">> {
    if (loose.length > MAX_LOOSE_LAYERS) throw new Error("The layout has too many layers");
    const { device } = this;
    const parts: { from: GPUBuffer; at: number; numbers: number }[] = [];
    // Lists can only be bound on their own if they start at a multiple of this.
    const alignment = device.limits.minStorageBufferOffsetAlignment / 4;
    let size = 0;
    const add = (from: GPUBuffer, numbers: number) => {
      const part = { from, at: size, numbers };
      parts.push(part);
      size += Math.ceil(numbers / alignment) * alignment;
      return part;
    };
    const sorted = [];
    // One after the other, because sorting takes several times the memory of the result.
    for (const layer of loose) {
      const { map, wires, boxes } = await this.sorter.sortLayer(layer);
      const start = size;
      const lists = {
        mark: add(map, mapSize(layer).numbers),
        track: wires && add(wires.starts, layer.wires!.trackCount + 1),
        wire: wires && add(wires.wires, wires.wireCount * 2),
        row: boxes && add(boxes.starts, layer.bins.rows + 1),
        piece: boxes && add(boxes.pieces, boxes.pieceCount * 2),
      };
      const [wireBytes, boxBytes] = [lists.wire, lists.piece].map(
        (list) => (list?.numbers ?? 0) * 4,
      );
      const search = (size - start) * 4 - wireBytes - boxBytes;
      sorted.push({
        ...{ lists, repeat: wires?.repeat ?? null },
        memory: { wires: wireBytes, boxes: boxBytes, search },
      });
    }

    const bytes = Math.max(size, 1) * 4;
    checkSize(device, bytes);
    const usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
    const shapes = device.createBuffer({ label: "loose shapes", size: bytes, usage });
    const encoder = device.createCommandEncoder();
    for (const { from, at, numbers } of parts) {
      encoder.copyBufferToBuffer(from, 0, shapes, at * 4, numbers * 4);
    }
    device.queue.submit([encoder.finish()]);
    for (const { from } of parts) from.destroy();
    const bindingOf = ({ at, numbers }: { at: number; numbers: number }) => {
      // Bindings can't be empty.
      return { buffer: shapes, offset: at * 4, size: Math.max(numbers, 2) * 4 };
    };
    return {
      shapes,
      loose: sorted.map(({ lists: { mark, track, wire, row, piece }, ...rest }) => ({
        ...rest,
        lists: {
          wires: track && wire && { starts: bindingOf(track), wires: bindingOf(wire) },
          boxes: row && piece && { starts: bindingOf(row), pieces: bindingOf(piece) },
        },
        places: {
          ...{ mark: mark.at, track: track?.at ?? 0, wire: wire?.at ?? 0 },
          ...{ row: row?.at ?? 0, piece: piece?.at ?? 0 },
        },
      })),
    };
  }

  /**
   * Tells the shader about all layers that aren't hidden, and draws their maps for distant views.
   * Cells whose visible layers have changed are baked again.
   */
  private prepareVisible(scene: Scene, hidden: ReadonlySet<number>): VisibleLayers {
    const { layout, starts, placed, shapes } = scene;
    const library = this.upload(layout.library);
    this.bake(library, layout.library, hidden);

    const plan = this.mapper.plan(layout, hidden);
    const coverage = this.mapper.createTexture(plan);
    for (const [place, index] of plan.layers.entries()) {
      this.mapper.draw(coverage, place, plan, layout.loose[index], scene.loose[index].lists);
    }

    const { UNIFORM } = GPUBufferUsage;
    const hasCells = !library.used.isSubsetOf(hidden);
    const block = this.createBuffer("block", blockData(layout, hasCells), UNIFORM);
    const looseLayers = this.createBuffer("loose layers", looseLayerData(scene, hidden), UNIFORM);
    const covered = this.createBuffer("coverage", coverageData(plan, layout, hidden), UNIFORM);
    return {
      buffers: [block, looseLayers, covered],
      coverage,
      group: this.createGroup(
        this.sceneLayout,
        [block, starts, placed, library.columns, looseLayers, shapes, covered],
        [coverage.createView({ dimension: "2d-array" }), this.sampler],
      ),
      mapBytes: layout.loose.map((_, index) =>
        plan.layers.includes(index) ? this.mapper.sizeOf(plan) : 0,
      ),
    };
  }

  /** Copies a library to GPU memory the first time it is used. */
  private upload(library: CellLibrary): UploadedLibrary {
    let uploaded = this.uploaded.get(library);
    if (!uploaded) {
      const { layerData, cellData, runData, rectData, columnCount, cells } = library;
      const columns = this.device.createBuffer({
        label: "cell library",
        size: Math.max(columnCount * COLUMN_BYTES, SMALLEST_BUFFER),
        usage: GPUBufferUsage.STORAGE,
      });
      const buffers = [layerData, cellData, runData, rectData].map((data) =>
        this.createBuffer("cell library", data),
      );
      uploaded = {
        ...{ buffers: [...buffers, columns], layers: buffers[0], columns },
        shapes: this.createGroup(this.shapesLayout, buffers),
        used: new Set([...cells.values()].flatMap(({ layers }) => [...layers])),
        hidden: null,
      };
      this.uploaded.set(library, uploaded);
    }
    return uploaded;
  }

  /** Hides layers of a library's cells, and bakes the columns that stand in for the others. */
  private bake(uploaded: UploadedLibrary, library: CellLibrary, hidden: ReadonlySet<number>): void {
    const { layers, shapes, columns, used } = uploaded;
    const changed = [...used].filter((layer) => hidden.has(layer)).join();
    if (changed === uploaded.hidden) return;
    uploaded.hidden = changed;

    const data = library.layerData.slice(0);
    for (const layer of used) {
      if (hidden.has(layer)) new Float32Array(data, layer * LAYER_BYTES, 2).fill(OUT_OF_REACH);
    }
    this.device.queue.writeBuffer(layers, 0, data);

    const encoder = this.device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(this.bakePipeline);
    pass.setBindGroup(1, shapes);
    pass.setBindGroup(2, this.createGroup(this.bakePipeline.getBindGroupLayout(2), [columns]));
    pass.dispatchWorkgroups(Math.ceil(library.columnCount / BAKE_WORKGROUP_SIZE));
    pass.end();
    this.device.queue.submit([encoder.finish()]);
  }

  private createGroup(
    layout: GPUBindGroupLayout,
    buffers: GPUBuffer[],
    others: GPUBindingResource[] = [],
  ): GPUBindGroup {
    const resources = [...buffers.map((buffer) => ({ buffer })), ...others];
    const entries = resources.map((resource, binding) => ({ binding, resource }));
    return this.device.createBindGroup({ layout, entries });
  }

  private createBuffer(
    label: string,
    data: ArrayBuffer | ArrayBufferView<ArrayBuffer>,
    usage: number = GPUBufferUsage.STORAGE,
  ): GPUBuffer {
    const buffer = this.device.createBuffer({
      label,
      size: Math.max(data.byteLength, SMALLEST_BUFFER),
      usage: usage | GPUBufferUsage.COPY_DST,
    });
    this.device.queue.writeBuffer(buffer, 0, data);
    return buffer;
  }

  /** Writes the shader's `Camera` struct. */
  private writeCamera(camera: PerspectiveCamera, { layout, center }: Scene, samples: number) {
    const { nmPerUnit, tech } = layout.library;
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

/** The WGSL struct `Block`. */
function blockData(
  { library, cellHeights, sites, rowCount }: Layout,
  hasCells: boolean,
): Float32Array<ArrayBuffer> {
  const { nmPerUnit, overhang, tech } = library;
  return new Float32Array([
    // One unit more, so that rounding can't make a ray miss a cell it only just touches.
    ...[overhang.x + 1, overhang.y + 1],
    ...[tech.site.width / nmPerUnit, tech.site.height / nmPerUnit],
    ...cellHeights.map((nm) => nm / nmPerUnit),
    // Without rows, rays don't look for cells.
    ...[sites, hasCells ? rowCount : 0],
  ]);
}

/** The WGSL struct `Coverage`. */
function coverageData(
  { layers, squareBits, width, height }: CoveragePlan,
  { loose, library: { tech, nmPerUnit } }: Layout,
  hidden: ReadonlySet<number>,
): ArrayBuffer {
  const data = new DataView(
    new ArrayBuffer(COVERED_LIST_OFFSET + MAX_LOOSE_LAYERS * COVERED_LAYER_BYTES),
  );
  const heights = layers.map((index) => {
    const { bottom, thickness } = tech.layers[loose[index].layer];
    return [bottom / nmPerUnit, (bottom + thickness) / nmPerUnit];
  });
  data.setUint32(0, layers.length, true);
  [
    ...[2 ** squareBits, width * 2 ** squareBits, height * 2 ** squareBits],
    ...[Math.min(...heights.map(([bottom]) => bottom)), Math.max(...heights.map(([, top]) => top))],
  ].forEach((v, i) => data.setFloat32(4 + i * 4, v, true));
  layers.forEach((index, place) => {
    const { layer, bins, walls } = loose[index];
    const offset = COVERED_LIST_OFFSET + place * COVERED_LAYER_BYTES;
    [...heights[place], ...walls].forEach((v, i) => data.setFloat32(offset + i * 4, v, true));
    data.setInt32(offset + 16, bins.x, true);
    data.setInt32(offset + 20, bins.y, true);
    data.setUint32(offset + 24, layer, true);
    data.setUint32(offset + 28, coveredEnds(tech, layer, hidden), true);
  });
  return data.buffer as ArrayBuffer;
}

/** The WGSL struct `LooseLayers`, with all layers that aren't hidden. */
function looseLayerData(
  { layout: { loose, library }, loose: sorted }: Scene,
  hidden: ReadonlySet<number>,
): ArrayBuffer {
  const data = new ArrayBuffer(LOOSE_LIST_OFFSET + MAX_LOOSE_LAYERS * LOOSE_LAYER_BYTES);
  let count = 0;
  for (const [index, layer] of loose.entries()) {
    if (hidden.has(layer.layer)) continue;
    const offset = LOOSE_LIST_OFFSET + count++ * LOOSE_LAYER_BYTES;
    writeLooseLayer(new DataView(data, offset), layer, library, sorted[index]);
  }
  new DataView(data).setUint32(0, count, true);
  return data;
}

/** Writes the WGSL struct `LooseLayer`. */
function writeLooseLayer(
  data: DataView,
  { layer, bins, wires }: LooseLayer,
  { tech, nmPerUnit }: CellLibrary,
  { places, repeat }: SortedLoose,
): void {
  const { bottom, thickness } = tech.layers[layer];
  data.setFloat32(0, bottom / nmPerUnit, true);
  data.setFloat32(4, (bottom + thickness) / nmPerUnit, true);
  data.setUint32(8, layer, true);
  if (wires) {
    const { tracks, trackCount, origin } = wires;
    const { direction, width, period, offsets } = tracks;
    data.setUint32(12, direction === "horizontal" ? 0 : 1, true);
    data.setInt32(16, origin.across, true);
    data.setInt32(20, origin.along, true);
    data.setInt32(24, period, true);
    data.setFloat32(28, width / 2, true);
    data.setInt32(32, offsets.length, true);
    data.setInt32(36, trackCount, true);
    data.setInt32(40, repeat?.length ?? 0, true);
    data.setInt32(44, repeat?.step ?? 0, true);
    offsets.forEach((offset, i) => data.setInt32(96 + i * 4, offset, true));
  }
  [places.track, places.wire, places.row, places.piece].forEach((v, i) =>
    data.setUint32(48 + i * 4, v, true),
  );
  [bins.x, bins.y, bins.columns, bins.rows, bins.bits].forEach((v, i) =>
    data.setInt32(64 + i * 4, v, true),
  );
  data.setUint32(84, places.mark, true);
}
