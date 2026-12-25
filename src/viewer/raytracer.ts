import { Vector3, type PerspectiveCamera } from "three";

import type { Tech } from "@/pdk/tech";

import { COLUMN_BYTES, LAYER_BYTES, type CellLibrary } from "./cell-library";
import { coveredEnds, CoverageMapper, NO_MAPS, type CoveragePlan } from "./coverage";
import type { DesignPlan } from "./design.worker";
import type { FrameTime } from "./frame-history";
import { GpuTimer } from "./gpu-timer";
import type { Layout } from "./layout";
import type { LooseLayer } from "./loose-layers";
import type { GpuMemory } from "./memory";
import { LEVEL_MIX, MAX_LOOSE_LAYERS, RAYTRACER_WGSL, SQUARE_PIXELS } from "./raytracer.wgsl";
import { Sorter } from "./sorter";
import { DesignSorter, storeCells, visibleMaps, type StoredLayout } from "./stored-layout";
import { TileCache, type CopyLists } from "./tile-cache";
import { tilesInView, type Eye } from "./tiles-in-view";

const CAMERA_BYTES = 96;
// Size of the WGSL struct `LooseLayer`, and where its list starts in `LooseLayers`.
const LOOSE_LAYER_BYTES = 112;
const LOOSE_LIST_OFFSET = 80;
// Where the struct `Copies` is in it.
const COPIES_OFFSET = 32;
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
// What takes turns on the GPU to draw a frame.
const [TRACE, SHADE, SHOW] = [0, 1, 2];
/** Per pixel, in the textures for hits and for the average. */
const IMAGE_PIXEL_BYTES = 16;
/**
 * The most GPU memory for tiles, in bytes. Browsers don't tell how much there is, and this is
 * more than a view needs even in large designs, because distant shapes are only on maps.
 */
const TILE_MEMORY = 1e9;
/** How many bytes of tiles to load per frame. More would make frames late. */
const TILES_PER_FRAME = 16e6;

/** A layout in GPU memory. None of this depends on which layers are visible. */
interface Scene {
  stored: StoredLayout;
  center: Vector3;
  /** The first cell of each row, and the sorted cells. */
  rows: GPUBuffer;
  cells: GPUBuffer;
  tiles: TileCache;
  tracing: TracingPipelines;
}

/** The passes that trace rays: one ray per pixel, and then colors, with more rays or without. */
interface TracingPipelines {
  trace: GPUComputePipeline;
  smooth: GPURenderPipeline;
  plain: GPURenderPipeline;
}

/** What rays need to know about the visible layers of the scene. */
interface VisibleLayers {
  buffers: GPUBuffer[];
  /** How much of each layer is covered from place to place, for distant views. */
  coverage: GPUTexture;
  coverageBytes: number;
  group: GPUBindGroup;
  /** Whether rays search any tiles. */
  hasTiles: boolean;
  /**
   * How far rays search them, for pixels that are as wide as they are away. Rays with a larger
   * distance read the maps.
   */
  reach: number;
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
  private readonly createTracing: (hasMacros: boolean) => TracingPipelines;
  /** Those for layouts with macros and without, once one of them has been shown. */
  private readonly tracing = new Map<boolean, TracingPipelines>();
  private readonly showPipeline: GPURenderPipeline;
  private readonly hitsLayouts: Record<"write" | "read", GPUBindGroupLayout>;
  private readonly sorter: Sorter;
  private readonly mapper: CoverageMapper;
  private readonly sampler: GPUSampler;
  /** Null if the browser can't measure GPU time. */
  private readonly timer: GpuTimer | null;
  private readonly uploaded = new Map<CellLibrary, UploadedLibrary>();
  private image: Image | null = null;
  private scene: Scene | null = null;
  private latestShow = 0;
  /** Belongs to the scene. */
  private visible: VisibleLayers | null = null;
  private sampleCount = 0;

  constructor(
    private readonly device: GPUDevice,
    private readonly canvas: HTMLCanvasElement,
    private readonly tileMemory: number = TILE_MEMORY,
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
    const traceLayout = device.createPipelineLayout({
      bindGroupLayouts: [cameraLayout, this.shapesLayout, this.sceneLayout, writeHits],
    });
    const vertex = { module: shader, entryPoint: "fullScreen" };
    const shadeLayout = device.createPipelineLayout({
      bindGroupLayouts: [cameraLayout, this.shapesLayout, this.sceneLayout, readHits],
    });
    // Mixes the new frame into the average, in proportion to the blend constant.
    const mix = { srcFactor: "constant", dstFactor: "one-minus-constant" } as const;
    this.createTracing = (hasMacros) => {
      const HAS_MACROS = hasMacros ? 1 : 0;
      const createShadePipeline = (isSmoothed: boolean) =>
        device.createRenderPipeline({
          layout: shadeLayout,
          vertex,
          fragment: {
            module: shader,
            entryPoint: "shadeMain",
            targets: [{ format: "rgba16float", blend: { color: mix, alpha: mix } }],
            constants: { HAS_MACROS, IS_SMOOTHED: isSmoothed ? 1 : 0 },
          },
        });
      return {
        trace: device.createComputePipeline({
          layout: traceLayout,
          compute: { module: shader, entryPoint: "traceMain", constants: { HAS_MACROS } },
        }),
        ...{ smooth: createShadePipeline(true), plain: createShadePipeline(false) },
      };
    };
    this.hitsLayouts = { write: writeHits, read: readHits };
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

  /** Whether `render` can tell how long a frame takes. */
  get isTimed(): boolean {
    return this.timer !== null;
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
      tiles: scene?.tiles.buffer.size ?? 0,
      loadedTiles: scene?.tiles.loadedCount ?? 0,
      maps: visible?.coverageBytes ?? 0,
      cells: scene ? scene.rows.size + scene.cells.size : 0,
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

  /** Sorts a layout that has nothing but cells. */
  storeCells(layout: Layout): Promise<StoredLayout> {
    return storeCells(this.sorter, layout);
  }

  /** Gets ready to sort a design that is still being read. */
  sortDesign(plan: DesignPlan, tech: Tech): DesignSorter {
    return new DesignSorter(this.sorter, this.mapper, plan, tech);
  }

  /**
   * Chooses the layout to draw, and frees the one before. In the camera's space, lengths are
   * in nm and the layout is centered on the origin. There is nothing to draw until it is done.
   */
  async show(stored: StoredLayout, hidden: ReadonlySet<number> = new Set()): Promise<void> {
    const request = ++this.latestShow;
    // Both may not fit into the memory at once.
    this.freeScene();
    const tiles = await TileCache.create(this.device, stored, this.tileMemory);
    if (this.latestShow !== request) return tiles.destroy();
    const { min, max, macros } = stored.layout;
    const hasMacros = macros.length > 0;
    const tracing = this.tracing.get(hasMacros) ?? this.createTracing(hasMacros);
    this.tracing.set(hasMacros, tracing);
    this.scene = {
      ...{ stored, tracing },
      center: new Vector3(...min).add(new Vector3(...max)).multiplyScalar(0.5),
      rows: this.createBuffer("rows", stored.rows as Uint32Array<ArrayBuffer>),
      cells: this.createBuffer("placed cells", stored.cells as Uint32Array<ArrayBuffer>),
      tiles,
    };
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

  /**
   * Loads tiles that rays need for the next frame. Returns whether all of them are there now, as
   * far as there is room. It only loads some at once, so it can take several frames. Without them,
   * the image is blurred where they are missing.
   */
  loadTiles(camera: PerspectiveCamera): boolean {
    const { scene, visible } = this;
    if (!scene || !visible?.hasTiles) return true;
    const { stored, tiles } = scene;
    const { layout } = stored;
    const { library, loose } = layout;
    const { nmPerUnit, tech } = library;
    const { position, right, up, forward } = this.eyeOf(camera, scene);
    position.divideScalar(nmPerUnit);
    const pixelWidth = (2 * up.length()) / this.canvas.height;
    const depth = (visible.reach * Math.sqrt(1 + this.sampleCount)) / pixelWidth;
    const layers = loose.map(({ layer }) => tech.layers[layer]);
    const heights: [number, number] = [
      Math.min(...layers.map(({ bottom }) => bottom)) / nmPerUnit,
      Math.max(...layers.map(({ bottom, thickness }) => bottom + thickness)) / nmPerUnit,
    ];
    const wanted = tilesInView({ position, right, up, forward }, depth, stored.tiles, heights);
    return tiles.load(wanted, TILES_PER_FRAME);
  }

  private freeScene(): void {
    this.freeVisible();
    if (!this.scene) return;
    const { rows, cells, tiles } = this.scene;
    [rows, cells, tiles].forEach((part) => part.destroy());
    this.scene = null;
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
    const createGroup = (layout: GPUBindGroupLayout, texture: GPUTexture) =>
      this.device.createBindGroup({
        layout,
        entries: [{ binding: 0, resource: texture.createView() }],
      });
    this.image = {
      textures: [hits, average],
      writeHits: createGroup(this.hitsLayouts.write, hits),
      readHits: createGroup(this.hitsLayouts.read, hits),
      average: average.createView(),
      readAverage: createGroup(this.showPipeline.getBindGroupLayout(0), average),
    };
    this.restart();
  }

  /**
   * Draws a frame. Until the next `restart`, every frame refines the image by adding one ray
   * per pixel, each through a slightly different point.
   *
   * Pixels on an edge can get up to `MOST_EDGE_RAYS` more. That can take several times as long,
   * but looks better while the camera moves and there is no time to refine.
   *
   * Returns how long the frame takes, or null if that isn't measured.
   */
  async render(camera: PerspectiveCamera, edgeRays: number): Promise<FrameTime | null> {
    const samples = 1 + edgeRays;
    const timer = this.timer?.start() ?? null;
    this.draw(camera, edgeRays, this.sampleCount, samples / (this.sampleCount + samples), timer);
    this.sampleCount += samples;
    const times = await timer?.read();
    return times ? { trace: times[TRACE], shade: times[SHADE], show: times[SHOW] } : null;
  }

  /** Adds a frame to the image that has the given samples already. It gets `share` of it. */
  private draw(
    camera: PerspectiveCamera,
    edgeRays: number,
    samples: number,
    share: number,
    timer: ReturnType<GpuTimer["start"]>,
  ): void {
    const { scene, visible, image } = this;
    if (!scene || !visible || !image) return;
    const { shapes } = this.upload(scene.stored.layout.library);
    this.writeCamera(camera, scene, samples, edgeRays);
    const encoder = this.device.createCommandEncoder();
    const setGroups = (pass: GPUComputePassEncoder | GPURenderPassEncoder, hits: GPUBindGroup) =>
      [this.cameraGroup, shapes, visible.group, hits].forEach((group, index) =>
        pass.setBindGroup(index, group),
      );

    const trace = encoder.beginComputePass({ timestampWrites: timer?.pass(TRACE) });
    trace.setPipeline(scene.tracing.trace);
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
    shade.setPipeline(edgeRays > 0 ? scene.tracing.smooth : scene.tracing.plain);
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

  /**
   * Tells the shader about all layers that aren't hidden, and copies their maps for distant views.
   * Cells whose visible layers have changed are baked again.
   */
  private prepareVisible(scene: Scene, hidden: ReadonlySet<number>): VisibleLayers {
    const { stored, rows, cells, tiles } = scene;
    const { layout, loose, maps } = stored;
    if (loose.length > MAX_LOOSE_LAYERS) throw new Error("The layout has too many layers");
    const library = this.upload(layout.library);
    this.bake(library, layout.library, hidden);

    const mapped = visibleMaps(stored, hidden);
    const plan = maps && mapped.length > 0 ? maps : NO_MAPS;
    const coverage = this.mapper.createTexture(
      plan,
      mapped.map((index) => loose[index].map),
    );

    const { UNIFORM } = GPUBufferUsage;
    const hasCells = !library.used.isSubsetOf(hidden);
    const block = this.createBuffer("block", blockData(layout, hasCells), UNIFORM);
    const looseLayers = this.createBuffer(
      "loose layers",
      looseLayerData(stored, tiles.copyLists, hidden),
      UNIFORM,
    );
    const covered = this.createBuffer(
      "coverage",
      coverageData(plan, mapped, layout, hidden),
      UNIFORM,
    );
    return {
      buffers: [block, looseLayers, covered],
      coverage,
      coverageBytes: mapped.length * this.mapper.sizeOf(plan),
      group: this.createGroup(
        this.sceneLayout,
        [block, rows, cells, library.columns, looseLayers, tiles.buffer, covered],
        [coverage.createView({ dimension: "2d-array" }), this.sampler],
      ),
      hasTiles: layout.loose.some(({ layer }) => !hidden.has(layer)),
      // The noise that mixes shapes and maps adds a little.
      reach:
        mapped.length > 0
          ? (2 ** plan.squareBits / SQUARE_PIXELS) * 2 ** (LEVEL_MIX / 2)
          : Infinity,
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

  /** What the camera sees. The position is in nm, from the corner of the first site. */
  private eyeOf(camera: PerspectiveCamera, { center }: Scene): Eye {
    camera.updateMatrixWorld();
    const position = camera.position.clone().add(center);
    const [right, up, backward] = [new Vector3(), new Vector3(), new Vector3()];
    camera.matrixWorld.extractBasis(right, up, backward);
    const halfHeight = Math.tan((camera.fov * Math.PI) / 360);
    right.multiplyScalar(halfHeight * camera.aspect);
    up.multiplyScalar(halfHeight);
    return { position, right, up, forward: backward.negate() };
  }

  /** Writes the shader's `Camera` struct. */
  private writeCamera(
    camera: PerspectiveCamera,
    scene: Scene,
    samples: number,
    edgeRays: number,
  ): void {
    const { nmPerUnit, tech } = scene.stored.layout.library;
    const { position, right, up, forward } = this.eyeOf(camera, scene);
    const site = Math.floor(position.x / tech.site.width);
    const row = Math.floor(position.y / tech.site.height);
    position.x -= site * tech.site.width;
    position.y -= row * tech.site.height;
    position.divideScalar(nmPerUnit);

    const data = new Float32Array(CAMERA_BYTES / 4);
    data.set([...position, this.canvas.width, ...right, this.canvas.height], 0);
    data.set([...up, site, ...forward, row], 8);
    // The first ray goes through the center of the pixel, and the next ones spread out evenly.
    const offset = [0.7548777, 0.5698403].map((step) => (0.5 + samples * step) % 1);
    data.set([...offset, (2 * up.length()) / this.canvas.height], 16);
    new Uint32Array(data.buffer).set([samples, edgeRays], 19);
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

/** The WGSL struct `Coverage`. `layers` are those with a map, as indices into `Layout.loose`. */
function coverageData(
  { corner, squareBits, width, height }: CoveragePlan,
  layers: number[],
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
    const { layer, walls } = loose[index];
    const offset = COVERED_LIST_OFFSET + place * COVERED_LAYER_BYTES;
    [...heights[place], ...walls].forEach((v, i) => data.setFloat32(offset + i * 4, v, true));
    data.setInt32(offset + 16, corner[0], true);
    data.setInt32(offset + 20, corner[1], true);
    data.setUint32(offset + 24, layer, true);
    data.setUint32(offset + 28, coveredEnds(tech, layer, hidden), true);
  });
  return data.buffer as ArrayBuffer;
}

/** The WGSL struct `LooseLayers`, with all layers that aren't hidden. */
function looseLayerData(
  { layout: { loose, library }, tiles }: StoredLayout,
  { corner, size, bits, starts, listed, copies, macros, ownLayers }: CopyLists,
  hidden: ReadonlySet<number>,
): ArrayBuffer {
  const buffer = new ArrayBuffer(LOOSE_LIST_OFFSET + MAX_LOOSE_LAYERS * LOOSE_LAYER_BYTES);
  const data = new DataView(buffer);
  let count = 0;
  let [bottom, top] = [Infinity, -Infinity];
  for (const [place, layer] of loose.entries()) {
    if (hidden.has(layer.layer)) continue;
    const offset = LOOSE_LIST_OFFSET + count++ * LOOSE_LAYER_BYTES;
    writeLooseLayer(new DataView(buffer, offset), layer, library, place);
    const { bottom: low, thickness } = library.tech.layers[layer.layer];
    [bottom, top] = [Math.min(bottom, low), Math.max(top, low + thickness)];
  }
  // Without visible layers, rays don't look for copies.
  const squares = count > 0 ? size : [0, 0];
  [...corner, ...squares, bits, starts, listed, copies, macros].forEach((v, i) =>
    data.setInt32(COPIES_OFFSET + i * 4, v, true),
  );
  [bottom, top].forEach((v, i) =>
    data.setFloat32(COPIES_OFFSET + 36 + i * 4, v / library.nmPerUnit, true),
  );
  data.setUint32(COPIES_OFFSET + 44, ownLayers, true);
  data.setUint32(0, count, true);
  [tiles.x, tiles.y, tiles.columns, tiles.rows].forEach((v, i) =>
    data.setInt32(8 + i * 4, v, true),
  );
  return buffer;
}

/** Writes the WGSL struct `LooseLayer`. */
function writeLooseLayer(
  data: DataView,
  { layer, binBits, tracks: inTiles }: LooseLayer,
  { tech, nmPerUnit }: CellLibrary,
  place: number,
): void {
  const { bottom, thickness } = tech.layers[layer];
  data.setFloat32(0, bottom / nmPerUnit, true);
  data.setFloat32(4, (bottom + thickness) / nmPerUnit, true);
  data.setUint32(8, layer, true);
  data.setUint32(32, binBits, true);
  data.setUint32(36, place, true);
  if (!inTiles) return;
  const { tracks, perTile } = inTiles;
  const { direction, width, period, offsets } = tracks;
  data.setUint32(12, direction === "horizontal" ? 0 : 1, true);
  data.setInt32(16, period, true);
  data.setFloat32(20, width / 2, true);
  data.setInt32(24, offsets.length, true);
  data.setInt32(28, perTile, true);
  offsets.forEach((offset, i) => data.setInt32(48 + i * 4, offset, true));
}
