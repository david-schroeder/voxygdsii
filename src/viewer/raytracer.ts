import { Vector3, type PerspectiveCamera } from "three";

import type { Tech } from "@/pdk/tech";

import { COLUMN_BYTES, LAYER_BYTES, type CellLibrary } from "./cell-library";
import {
  coveredEnds,
  CoverageMapper,
  NO_MAPS,
  type CoveragePlan,
  type StoredMap,
} from "./coverage";
import type { DesignPlan } from "./design.worker";
import type { Box } from "./drawings";
import type { FrameTime } from "./frame-history";
import { Glow } from "./glow";
import { Look as BoxLook, LOOK_SHIFT } from "./glow.wgsl";
import { GpuTimer } from "./gpu-timer";
import { Highlight } from "./highlight";
import type { Layout } from "./layout";
import type { NetMarks } from "./large-nets";
import type { LooseLayer } from "./loose-layers";
import type { GpuMemory } from "./memory";
import { placeMaps, withLayers, type MapPlaces, type MappedLayer } from "./map-textures";
import { compileNearMaps, NearMaps, planNearMaps } from "./near-maps";
import { drawNetMaps } from "./net-maps";
import { NetPass } from "./net-pass";
import type { EyeInUnits } from "./projection";
import {
  GLOW,
  LEVEL_MIX,
  MAX_LOOSE_LAYERS,
  OLD_FRAMES,
  RAYTRACER_WGSL,
  SQUARE_PIXELS,
  WORKGROUP_SIZE,
} from "./raytracer.wgsl";
import { hasGroups, listRows, type RowLists } from "./row-lists";
import { Sorter } from "./sorter";
import { DesignSorter, storeCells, visibleMaps, type StoredLayout } from "./stored-layout";
import { TileCache, type CopyLists } from "./tile-cache";
import { tilesInView, type Eye } from "./tiles-in-view";

// The WGSL structs `Camera` and `OldCamera`.
const OLD_CAMERA_OFFSET = 112;
const CAMERA_BYTES = OLD_CAMERA_OFFSET + OLD_FRAMES * 64;
// Size of the WGSL struct `LooseLayer`, and where its list starts in `LooseLayers`.
const LOOSE_LAYER_BYTES = 112;
const LOOSE_LIST_OFFSET = 80;
// Where the struct `Copies` is in it.
const COPIES_OFFSET = 32;
// The same for `CoveredLayer` and `Coverage`.
const COVERED_LAYER_BYTES = 32;
const COVERED_LIST_OFFSET = 32;
const BAKE_WORKGROUP_SIZE = 64;
/** While a large net is highlighted, there are this many versions of the columns, for its rails. */
const RAIL_VERSIONS = 4;
/** Parts of buffers have to start at multiples of 256 bytes, and so of 64 columns. */
const COLUMN_STEP = 64;
/** Bindings can't be empty, and have to hold at least one of the structs that they are lists of. */
const SMALLEST_BUFFER = 64;
/** The size of the WGSL struct `Block`. */
const BLOCK_NUMBERS = 18;
/** Rays that hit the ground at a flat angle average up to this many places in a map. */
const MAP_SAMPLES = 8;
/** The height of hidden layers, which no ray through a cell can reach. In grid units. */
const OUT_OF_REACH = 1e9;
// What takes turns on the GPU to draw a frame.
const [TRACE, SHADE, SHOW] = [0, 1, 2];
/** How bright the selection is where something covers it, as a linear color, if that shows as usual. */
const COVERED_BRIGHTNESS = 0.3;
/**
 * How bright what is connected to the selection is, on the way from everything else to the selection, as a
 * linear color.
 */
const SOFT_SHARE = 0.25;
/** How much of everything else shows as usual while something is selected. */
export const REST_OPACITY = 0.3;
/** So many frames can wait for the GPU, so that it always has something to do. */
const MOST_WAITING = 2;
/** How many large nets, or groups of them, keep their maps. The mouse often goes back and forth. */
const MOST_NETS_WITH_MAPS = 2;
/** Per pixel, for what the rays of the latest frames hit and for both images. */
const IMAGE_PIXEL_BYTES = 4 * (1 + OLD_FRAMES) + 16;
/**
 * The most GPU memory for tiles, in bytes. Browsers don't tell how much there is, and this is
 * more than a view needs even in large designs, because distant shapes are only on maps.
 */
const TILE_MEMORY = 1e9;
/** The same while a layout is loading. */
const PREVIEW_MEMORY = 250e6;
/** How many bytes of tiles to load per frame. More would make frames late while the camera moves. */
const TILES_PER_FRAME = { moving: 4e6, resting: 16e6 };
/** Rays that are up to so many times wider or narrower can use both of two maps, or shapes. */
const MIX_FACTOR = 2 ** (LEVEL_MIX / 2);

/** The placed cells of a layout on the GPU. */
interface PlacedCells {
  rows: RowsOnGpu;
  /** The sorted cells. */
  cells: GPUBuffer;
}

/** The first cell of each row, and what finds the groups of rows. */
interface RowsOnGpu {
  buffer: GPUBuffer;
  lists: Omit<RowLists, "numbers">;
}

/** A layout in GPU memory. None of this depends on which layers are visible. */
interface Scene extends PlacedCells {
  stored: StoredLayout;
  center: Vector3;
  tiles: TileCache;
  tracePipeline: GPUComputePipeline;
}

/** One or more large nets that are highlighted together. */
interface ShownNet {
  marks: NetMarks;
  /** What replaces the scene's rows and pipeline. */
  rows: RowsOnGpu;
  tracePipeline: GPUComputePipeline;
  /** What replaces the library's columns. */
  columns: GPUBuffer;
  /** As `UploadedLibrary.hidden`, for these. */
  hidden: string | null;
  /** What it covers, by the index into `Layout.loose`. Null if it has nothing there. */
  maps: Map<number, StoredMap | null>;
  /** Draws the maps near the camera. */
  nearPipeline: GPUComputePipeline;
}

/** How everything looks while something is highlighted. All of it is for linear colors. */
interface Look {
  /** How much shows of what isn't highlighted. The rest is background. */
  others: number;
  /** How much white large nets get. */
  glow: number;
  /** How bright nets are where something covers them. */
  covered: number;
}
const PLAIN: Look = { others: 1, glow: 0, covered: 1 };
/** What every image needs, apart from tracing rays. */
interface Pipelines {
  bake: GPUComputePipeline;
  near: GPUComputePipeline;
  refine: GPURenderPipeline;
  follow: GPURenderPipeline;
  show: GPURenderPipeline;
}
/** What rays need to know about the visible layers of the scene. */
interface VisibleLayers {
  buffers: GPUBuffer[];
  /** How much of each layer is covered from place to place, for distant views. */
  coverage: GPUTexture;
  coverageBytes: number;
  /** Finer ones of what is near the camera. */
  near: NearMaps;
  /** What the layers of these textures have, which can also be what the highlighted net covers. */
  mapped: MapPlaces;
  /** The layers that are hidden, as indices into `Tech.layers`. */
  hidden: ReadonlySet<number>;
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
  /** `CellLibrary.rectData`, which can have marks on what is connected to rails. */
  rects: GPUBuffer;
  shapes: GPUBindGroup;
  columns: GPUBuffer;
  /** All layers that its cells have, as indices into `Tech.layers`. */
  used: Set<number>;
  /** Which of them were hidden when the columns were baked. Null before that. */
  hidden: string | null;
}

/** What something covers on a layer, as an index into `Tech.layers`. */
export interface LayerBoxes {
  layer: number;
  boxes: Box[];
}

/** What depends on the image size. */
interface Screen {
  textures: GPUTexture[];
  /** What the rays of the latest frames hit. They take turns. */
  writeHits: GPUBindGroup[];
  hitViews: GPUTextureView[];
  readHits: GPUBindGroup;
  /** They take turns, too, so that a new image can replace the older one step by step. */
  images: [Image, Image];
}

interface Image {
  view: GPUTextureView;
  isEmpty: boolean;
  /** Shows it, mixed with the other one. */
  show: GPUBindGroup;
}

/** A frame before, while the camera moves. */
interface OldFrame {
  eye: Eye;
  /** Where in each pixel its rays passed. */
  offset: number[];
  /** The number of its texture. */
  image: number;
}

/**
 * Draws standard cells and what is outside of them by tracing a ray through every pixel.
 *
 * The first pass stores what each ray hits. The second turns that into colors. While the camera
 * moves, it averages them with those that the rays of the latest frames have hit in the same place,
 * which smooths edges. While it rests, it adds them to an average that gets more precise with every
 * frame. The third pass shows the image, with the selected shape highlighted.
 * Post-processing effects belong after the first pass: it provides the distance for every
 * pixel, and for nearby cells the layer and the side of the box.
 */
export class Raytracer {
  private readonly context: GPUCanvasContext;
  private readonly cameraBuffer: GPUBuffer;
  private readonly cameraGroup: GPUBindGroup;
  private readonly shapesLayout: GPUBindGroupLayout;
  private readonly sceneLayout: GPUBindGroupLayout;
  private readonly bakedLayout: GPUBindGroupLayout;
  private readonly showLayout: GPUBindGroupLayout;
  private readonly createTracePipeline: (
    constants: Record<string, number>,
  ) => Promise<GPUComputePipeline>;
  /** Those that have been needed so far, for layouts with macros and without, and for large nets. */
  private readonly tracePipelines = new Map<string, Promise<GPUComputePipeline>>();
  /** They are compiled in the background. No scene is shown before that. */
  private readonly compiled: Promise<Pipelines>;
  private pipelines!: Pipelines;
  /** Draws the maps near the camera while a large net is highlighted. */
  private nearNetPipeline: Promise<GPUComputePipeline> | null = null;
  /** The share of the newer image in what is shown. */
  private readonly shareBuffer: GPUBuffer;
  private readonly hitsLayouts: Record<"write" | "read", GPUBindGroupLayout>;
  private readonly sorter: Sorter;
  private readonly mapper: CoverageMapper;
  private readonly sampler: GPUSampler;
  /** Null if the browser can't measure GPU time. */
  private readonly timer: GpuTimer | null;
  private readonly highlight: Highlight;
  private readonly netPass: NetPass;
  private readonly glow: Glow;
  /** Whether everything that isn't highlighted is darker. Otherwise, large nets are brighter. */
  /** Null if everything else looks as usual while something is highlighted. */
  private restOpacity: number | null = null;
  /** Whether what highlights shapes is compiled, or being compiled. */
  private isPrepared = false;
  /** The camera of the latest frame, and the index of what its rays have hit. */
  private latestFrame: { eye: Eye; image: number } | null = null;
  private readonly uploaded = new Map<CellLibrary, UploadedLibrary>();
  private screen: Screen | null = null;
  /** The image that was drawn last. */
  private latest: 0 | 1 = 0;
  /** Counts the frames while the camera moves. */
  private frameCount = 0;
  /** How long the GPU took for the latest frame that is done, in ms, without drawing maps. */
  private latestTime = Infinity;
  /** The latest of them, from the newest on. */
  private oldFrames: OldFrame[] = [];
  private scene: Scene | null = null;
  /** The cells of the scene, or of the one before if they are the same. */
  private placed: (PlacedCells & { source: StoredLayout["cells"] }) | null = null;
  private latestShow = 0;
  /** Belongs to the scene. */
  private visible: VisibleLayers | null = null;
  /** The large net that is highlighted, if any. */
  private net: ShownNet | null = null;
  private latestNet = 0;
  /** The maps of the latest large nets by their numbers, for the next time. */
  private readonly netMaps = new Map<string, ShownNet["maps"]>();
  /** How many frames the GPU hasn't finished yet. */
  private waiting = 0;
  /** How many rays per pixel the latest image has, if the camera rests. */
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
      [
        ...[{ texture: { viewDimension: "2d-array" as const } }, { sampler: {} }],
        ...[{ buffer: { type: "uniform" as const } }],
        { texture: { viewDimension: "2d-array" } },
        { texture: { viewDimension: "2d-array", sampleType: "uint" } },
      ],
    );
    this.sorter = new Sorter(device);
    this.mapper = new CoverageMapper(device);
    this.timer = GpuTimer.create(device, 3);
    this.highlight = new Highlight(device, format);
    this.glow = new Glow(device, format);
    this.sampler = device.createSampler({
      ...{ minFilter: "linear", magFilter: "linear", mipmapFilter: "linear" },
      maxAnisotropy: MAP_SAMPLES,
    });
    this.bakedLayout = device.createBindGroupLayout({
      entries: (["storage", "uniform"] as const).map((type, binding) => ({
        ...{ binding, visibility: GPUShaderStage.COMPUTE, buffer: { type } },
      })),
    });
    const writeHits = device.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { format: "r32uint" },
        },
      ],
    });
    const readHits = device.createBindGroupLayout({
      entries: [
        {
          ...{ binding: 0, visibility: GPUShaderStage.FRAGMENT },
          texture: { sampleType: "uint", viewDimension: "2d-array" },
        },
      ],
    });

    this.showLayout = device.createBindGroupLayout({
      entries: [{ texture: {} }, { texture: {} }, { buffer: {} }].map((entry, binding) => ({
        ...{ binding, visibility: GPUShaderStage.FRAGMENT, ...entry },
      })),
    });

    const shader = device.createShaderModule({ code: RAYTRACER_WGSL });
    const traceLayout = device.createPipelineLayout({
      bindGroupLayouts: [cameraLayout, this.shapesLayout, this.sceneLayout, writeHits],
    });
    const vertex = { module: shader, entryPoint: "fullScreen" };
    const shadeLayout = device.createPipelineLayout({
      bindGroupLayouts: [cameraLayout, this.shapesLayout, this.sceneLayout, readHits],
    });
    const compileShade = (entryPoint: string, blend?: GPUBlendState) =>
      device.createRenderPipelineAsync({
        ...{ layout: shadeLayout, vertex },
        fragment: { module: shader, entryPoint, targets: [{ format: "rgba16float", blend }] },
      });
    this.createTracePipeline = (constants) =>
      device.createComputePipelineAsync({
        layout: traceLayout,
        compute: { module: shader, entryPoint: "traceMain", constants },
      });
    const compile = async (): Promise<Pipelines> => {
      // Mixes the new frame into the average, in proportion to the blend constant.
      const mix = { srcFactor: "constant", dstFactor: "one-minus-constant" } as const;
      const [bake, near, refine, follow, show] = await Promise.all([
        device.createComputePipelineAsync({
          layout: device.createPipelineLayout({
            bindGroupLayouts: [null, this.shapesLayout, this.bakedLayout],
          }),
          compute: { module: shader, entryPoint: "bakeMain" },
        }),
        compileNearMaps(device, false),
        compileShade("refineMain", { color: mix, alpha: mix }),
        compileShade("followMain"),
        device.createRenderPipelineAsync({
          layout: device.createPipelineLayout({ bindGroupLayouts: [this.showLayout] }),
          vertex,
          fragment: { module: shader, entryPoint: "showMain", targets: [{ format }] },
        }),
      ]);
      return { bake, near, refine, follow, show };
    };
    this.compiled = compile();
    // Whoever shows a scene gets the error.
    this.compiled.catch(() => {});
    // Most layouts have no macros.
    this.tracePipelineFor({}).catch(() => {});
    this.hitsLayouts = { write: writeHits, read: readHits };
    this.netPass = new NetPass(device, writeHits);
    const usage = GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST;
    this.cameraBuffer = device.createBuffer({ size: CAMERA_BYTES, usage });
    this.shareBuffer = device.createBuffer({ size: 4, usage });
    this.cameraGroup = this.createGroup(cameraLayout, [this.cameraBuffer]);
  }

  /** Whether there is a layout to draw and an image to draw them into. */
  get isReady(): boolean {
    return this.scene !== null && this.screen !== null;
  }

  /** Whether there is an image of the current scene. */
  get hasImage(): boolean {
    return this.screen !== null && !this.screen.images[this.latest].isEmpty;
  }

  /** How many rays per pixel are in the image so far. This is 0 while the camera moves. */
  get samples(): number {
    return this.sampleCount;
  }

  /** What takes GPU memory, apart from the image. */
  get memory(): GpuMemory {
    const { scene, visible, net } = this;
    const libraries = [...this.uploaded.values()].flatMap(({ buffers }) => buffers);
    if (net) libraries.push(net.columns);
    return {
      tiles: scene?.tiles.buffer.size ?? 0,
      loadedTiles: scene?.tiles.loadedCount ?? 0,
      maps: visible ? visible.coverageBytes + visible.near.bytes : 0,
      cells: scene ? scene.rows.buffer.size + scene.cells.size + (net?.rows.buffer.size ?? 0) : 0,
      libraries: libraries.reduce((sum, { size }) => sum + size, 0),
    };
  }

  /**
   * Size of the image and of what is highlighted in it, in bytes of GPU memory. The browser's own
   * copies come on top.
   */
  get imageBytes(): number {
    const pixels = this.screen ? this.canvas.width * this.canvas.height : 0;
    const highlights = [this.highlight, this.netPass, this.glow];
    return highlights.reduce((sum, { bytes }) => sum + bytes, pixels * IMAGE_PIXEL_BYTES);
  }

  /** Whether the GPU can't keep up. With more frames, what is shown would be older and older. */
  get isBehind(): boolean {
    return this.waiting >= MOST_WAITING;
  }

  /** Forgets the images so far, because they don't show what there is now. */
  restart(): void {
    this.sampleCount = 0;
    this.latestFrame = null;
    this.screen?.images.forEach((image) => (image.isEmpty = true));
    this.oldFrames = [];
  }

  /** Sorts a layout that has nothing but cells. */
  storeCells(layout: Layout): Promise<StoredLayout> {
    return storeCells(this.sorter, layout);
  }

  /** Gets ready to sort a design that is still being read. */
  sortDesign(plan: DesignPlan, tech: Tech): DesignSorter {
    const { macros, hasGroups } = plan;
    this.tracePipelineFor({ hasMacros: macros.length > 0, hasGroups }).catch(() => {});
    return new DesignSorter(this.sorter, this.mapper, plan, tech);
  }

  /**
   * Chooses the layout to draw, and frees the one before. In the camera's space, lengths are
   * in nm and the layout is centered on the origin. There is nothing to draw until it is done.
   */
  async show(
    stored: StoredLayout,
    hidden: ReadonlySet<number> = new Set(),
    isPreview = false,
  ): Promise<void> {
    const request = ++this.latestShow;
    // Both may not fit into the memory at once. But while a layout is loading, its cells are the same
    // in all previews, and they can take longer to upload than the rest.
    this.freeScene();
    if (this.placed?.source !== stored.cells) this.freePlaced();
    const [tiles, tracePipeline, pipelines] = await Promise.all([
      TileCache.create(
        this.device,
        stored,
        // The rest is still being sorted, and needs memory for that.
        isPreview ? Math.min(PREVIEW_MEMORY, this.tileMemory) : this.tileMemory,
      ),
      this.tracePipelineFor(needsOf(stored)),
      this.compiled,
    ]);
    if (this.latestShow !== request) return tiles.destroy();
    this.pipelines = pipelines;
    const { min, max } = stored.layout;
    this.placed ??= {
      source: stored.cells,
      rows: this.uploadRows("rows", listRows(stored.layout, stored.rows)),
      cells: this.createBuffer("placed cells", stored.cells as Uint32Array<ArrayBuffer>),
    };
    const { rows, cells } = this.placed;
    this.scene = {
      ...{ stored, tracePipeline, rows, cells },
      center: new Vector3(...min).add(new Vector3(...max)).multiplyScalar(0.5),
      tiles,
    };
    this.visible = this.prepareVisible(this.scene, hidden);
    this.restart();
  }

  private uploadRows(label: string, { numbers, ...lists }: RowLists): RowsOnGpu {
    return { buffer: this.createBuffer(label, numbers), lists };
  }

  /** What isn't needed costs no time. */
  private tracePipelineFor(needs: TraceNeeds): Promise<GPUComputePipeline> {
    const constants = {
      HAS_MACROS: needs.hasMacros ? 1 : 0,
      HAS_NET: needs.hasNet ? 1 : 0,
      HAS_GROUPS: needs.hasGroups ? 1 : 0,
    };
    const key = Object.values(constants).join();
    const pipeline = this.tracePipelines.get(key) ?? this.createTracePipeline(constants);
    this.tracePipelines.set(key, pipeline);
    return pipeline;
  }

  /**
   * Leaves these layers out, as indices into `Tech.layers`, and shows all others. That takes a new image,
   * so frames have to follow.
   */
  hide(hidden: ReadonlySet<number>): void {
    const { scene, visible } = this;
    if (!scene) return;
    this.visible = this.prepareVisible(scene, hidden, visible);
    this.replaceImage();
  }
  /**
   * Loads tiles that rays need for the next frame. Returns whether all of them are there now, as
   * far as there is room. It only loads some at once, so it can take several frames. Without them,
   * the image is blurred where they are missing.
   */
  loadTiles(camera: PerspectiveCamera, isMoving: boolean): boolean {
    const { scene, visible } = this;
    if (!scene || !visible?.hasTiles) return true;
    const { stored, tiles } = scene;
    const { near } = visible;
    const { layout } = stored;
    const { library, loose } = layout;
    const { nmPerUnit, tech } = library;
    const eye = this.eyeOf(camera, scene);
    const [siteX, siteY] = this.cornerOf(eye, tech);
    const { site } = tech;
    eye.position.divideScalar(nmPerUnit);
    const pixelWidth = (2 * eye.up.length()) / this.canvas.height;
    const samples = isMoving ? 0 : this.sampleCount;
    const reach = visible.reach * Math.sqrt(1 + samples);
    const layers = loose.map(({ layer }) => tech.layers[layer]);
    const heights: [number, number] = [
      Math.min(...layers.map(({ bottom }) => bottom)) / nmPerUnit,
      Math.max(...layers.map(({ bottom, thickness }) => bottom + thickness)) / nmPerUnit,
    ];
    const wanted = tilesInView(eye, reach / pixelWidth, stored.tiles, heights);
    const { maps } = stored;
    const sharp = maps ? 2 ** maps.squareBits / SQUARE_PIXELS / pixelWidth : Infinity;
    const blocks = near.find(eye, pixelWidth, MIX_FACTOR, heights, sharp, isMoving);
    const forBlocks = blocks.flatMap(({ parts }) => parts.map(({ tile }) => tile));
    const hasTiles = tiles.load(
      wanted,
      TILES_PER_FRAME[isMoving ? "moving" : "resting"],
      forBlocks,
    );
    const hasBlocks = near.add(blocks, this.latestTime);
    near.update([(siteX * site.width) / nmPerUnit, (siteY * site.height) / nmPerUnit]);
    return hasTiles && hasBlocks;
  }

  private freeScene(): void {
    this.freeVisible();
    this.freeNet();
    this.netMaps.clear();
    this.scene?.tiles.destroy();
    this.scene = null;
  }

  private freePlaced(): void {
    this.placed?.rows.buffer.destroy();
    this.placed?.cells.destroy();
    this.placed = null;
  }
  private freeVisible(): void {
    this.visible?.buffers.forEach((buffer) => buffer.destroy());
    this.visible?.coverage.destroy();
    this.visible?.near.destroy();
    this.visible = null;
  }

  private freeNet(): void {
    this.net?.rows.buffer.destroy();
    this.net?.columns.destroy();
    this.net = null;
  }

  /** Takes what `ShapeFinder.findLargeNets` returns, for the layout that is shown. */
  takeNets(rects: Uint32Array<ArrayBuffer>): void {
    const { scene } = this;
    if (!scene) return;
    this.device.queue.writeBuffer(this.upload(scene.stored.layout.library).rects, 0, rects);
    scene.tiles.takeNets();
    this.netMaps.clear();
    // Compiling takes a while, so don't wait until the first of them is highlighted.
    this.tracePipelineFor({ ...needsOf(scene.stored), hasNet: true }).catch(() => {});
    this.nearPipelineForNets().catch(() => {});
  }

  private nearPipelineForNets(): Promise<GPUComputePipeline> {
    return (this.nearNetPipeline ??= compileNearMaps(this.device, true));
  }

  /** The numbers of the large nets that are highlighted. */
  get shownNets(): readonly number[] {
    return this.net?.marks.nets ?? [];
  }

  /**
   * Highlights large nets wherever rays find them, or none. All that isn't in `highlightBoxes` either gets
   * darker. First, this draws maps of the nets, and until then, those before stay. Returns whether there
   * is a new image now, so that frames have to follow.
   */
  async highlightNet(marks: NetMarks | null): Promise<boolean> {
    const { scene, visible, net: before } = this;
    const request = ++this.latestNet;
    if (!scene || !visible) return false;
    if (!marks) {
      if (!before) return false;
      this.freeNet();
      this.showNet(scene, null);
      return true;
    }
    const key = marks.nets.join();
    const isSame = before?.marks.nets.join() === key;
    const maps: ShownNet["maps"] = this.netMaps.get(key) ?? new Map();
    const missing = visibleMaps(scene.stored, visible.hidden).filter((place) => !maps.has(place));
    if (isSame && missing.length === 0) return false;

    const isOutdated = () => this.latestNet !== request || this.scene !== scene;
    const [tracePipeline, nearPipeline, drawn] = await Promise.all([
      this.tracePipelineFor({ ...needsOf(scene.stored), hasNet: true }),
      this.nearPipelineForNets(),
      drawNetMaps(this.device, this.mapper, scene.stored, marks.masks, missing, isOutdated),
    ]);
    if (isOutdated()) return false;
    for (const [place, map] of drawn) maps.set(place, map);
    // The latest one goes to the end.
    this.netMaps.delete(key);
    this.netMaps.set(key, maps);
    const [oldest] = this.netMaps.keys();
    if (this.netMaps.size > MOST_NETS_WITH_MAPS) this.netMaps.delete(oldest);
    if (isSame) {
      // There are only maps of layers that were hidden before.
      before.maps = maps;
      this.visible = this.prepareVisible(scene, this.visible!.hidden, this.visible);
      this.replaceImage();
      return true;
    }
    this.freeNet();
    const { layout } = scene.stored;
    const { columnCount } = layout.library;
    const versionBytes = Math.ceil(columnCount / COLUMN_STEP) * COLUMN_STEP * COLUMN_BYTES;
    this.net = {
      ...{ marks, maps, tracePipeline, nearPipeline, hidden: null },
      rows: this.uploadRows("rows with a net", listRows(layout, marks.rows, marks.masks)),
      columns: this.device.createBuffer({
        ...{ label: "columns with a net", usage: GPUBufferUsage.STORAGE },
        size: Math.max(RAIL_VERSIONS * versionBytes, SMALLEST_BUFFER),
      }),
    };
    this.showNet(scene, marks);
    return true;
  }

  /** Starts a new image after another net was chosen. */
  private showNet(scene: Scene, marks: NetMarks | null): void {
    scene.tiles.highlight(marks?.masks ?? null);
    const { hidden } = this.visible!;
    this.freeVisible();
    this.visible = this.prepareVisible(scene, hidden);
    this.replaceImage();
  }

  /** Starts a new image. Until it is there, the one before stays. */
  private replaceImage(): void {
    // Rays of the frames before don't tell what belongs to the net.
    this.sampleCount = 0;
    this.oldFrames = [];
  }
  /** Waits until the GPU has done everything so far, including the work of others. */
  settled(): Promise<undefined> {
    return this.device.queue.onSubmittedWorkDone();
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
    this.screen?.textures.forEach((texture) => texture.destroy());
    const createTexture = (format: GPUTextureFormat, usage: number, count: number) =>
      this.device.createTexture({
        size: [width, height, count],
        format,
        usage: usage | GPUTextureUsage.TEXTURE_BINDING,
      });
    const hitCount = 1 + OLD_FRAMES;
    const { STORAGE_BINDING, RENDER_ATTACHMENT } = GPUTextureUsage;
    const hits = createTexture("r32uint", STORAGE_BINDING | RENDER_ATTACHMENT, hitCount);
    const hitViews = Array.from({ length: hitCount }, (_, baseArrayLayer) =>
      hits.createView({ dimension: "2d", baseArrayLayer, arrayLayerCount: 1 }),
    );
    const views = [0, 1].map(() => {
      const texture = createTexture("rgba16float", RENDER_ATTACHMENT, 1);
      return { texture, view: texture.createView() };
    });
    const createImage = ({ view }: { view: GPUTextureView }, other: GPUTextureView): Image => ({
      ...{ view, isEmpty: true },
      show: this.createGroup(this.showLayout, [], [other, view, { buffer: this.shareBuffer }]),
    });
    this.highlight.setHits(hits);
    this.netPass.resize(width, height);
    this.glow.setHits(hitViews, width, height);
    this.screen = {
      textures: [hits, ...views.map(({ texture }) => texture)],
      hitViews,
      writeHits: hitViews.map((view) => this.createGroup(this.hitsLayouts.write, [], [view])),
      readHits: this.createGroup(this.hitsLayouts.read, [], [hits.createView()]),
      images: [createImage(views[0], views[1].view), createImage(views[1], views[0].view)],
    };
    this.restart();
    // Larger images need more room for maps.
    const { scene, visible } = this;
    if (scene && visible && visible.near.across !== NearMaps.acrossFor(width, height)) {
      visible.near.destroy();
      visible.near = this.createNearMaps(scene, visible.mapped);
      visible.group = this.createSceneGroup(scene, visible);
    }
  }

  /**
   * Draws a frame. While the camera moves, every frame is a new image, which also uses the rays of
   * the frames before. While it rests, the first frame starts another image, and the next ones refine
   * it by adding one ray per pixel, each through a slightly different point.
   *
   * Returns how long the frame takes, or null if that isn't measured.
   */
  async render(camera: PerspectiveCamera, isMoving: boolean): Promise<FrameTime | null> {
    const { scene, screen } = this;
    if (!scene || !screen) return null;
    // An image that refines replaces the older one step by step, so it doesn't overwrite that.
    if (!isMoving && this.sampleCount === 0) this.latest = this.latest === 0 ? 1 : 0;
    if (isMoving) this.sampleCount = 0;
    const timer = this.timer?.start() ?? null;
    this.draw(camera, isMoving, timer);
    screen.images[this.latest].isEmpty = false;
    if (!isMoving) this.sampleCount++;
    this.prepareSelection();
    const [times, maps] = await Promise.all([timer?.read(), this.visible?.near.takeTime() ?? 0]);
    if (!times) return null;
    this.latestTime = times.reduce((sum, time) => sum + time, 0);
    return { maps, trace: times[TRACE], shade: times[SHADE], show: times[SHOW] };
  }

  /** Gets ready to highlight shapes, as soon as there is an image. */
  private prepareSelection(): void {
    if (this.isPrepared) return;
    this.isPrepared = true;
    // Shapes that are selected before that wait for the same shaders, and get the error.
    for (const part of [this.glow, this.highlight, this.netPass]) part.prepare().catch(() => {});
  }

  /** Draws a frame into the latest image. */
  private draw(
    camera: PerspectiveCamera,
    isMoving: boolean,
    timer: ReturnType<GpuTimer["start"]>,
  ): void {
    const { scene, visible, screen, sampleCount } = this;
    if (!scene || !visible || !screen) return;
    const image = screen.images[this.latest];
    const hasOther = !screen.images[1 - this.latest].isEmpty;
    const { shapes } = this.upload(scene.stored.layout.library);
    // While the camera rests, images should always be the same.
    const frame = isMoving ? this.frameCount++ : sampleCount;
    const eye = this.eyeOf(camera, scene);
    const offset = isMoving ? movingOffset(frame) : restingOffset(frame);
    // Old frames stay in place until they are replaced.
    const used = new Set(this.oldFrames.map(({ image }) => image));
    const hits = screen.writeHits.findIndex((_, i) => !used.has(i));
    this.writeCamera(scene, { eye, offset, image: hits }, sampleCount, frame);
    if (isMoving) {
      this.oldFrames = [{ eye, offset, image: hits }, ...this.oldFrames].slice(0, OLD_FRAMES);
    }
    const shown = isMoving || !hasOther ? 1 : Math.min((sampleCount + 1) / (1 + OLD_FRAMES), 1);
    this.device.queue.writeBuffer(this.shareBuffer, 0, Float32Array.of(shown));
    const encoder = this.device.createCommandEncoder();
    const setGroups = (pass: GPUComputePassEncoder | GPURenderPassEncoder, hits: GPUBindGroup) =>
      [this.cameraGroup, shapes, visible.group, hits].forEach((group, index) =>
        pass.setBindGroup(index, group),
      );

    const trace = encoder.beginComputePass({ timestampWrites: timer?.pass(TRACE) });
    trace.setPipeline((this.net ?? scene).tracePipeline);
    setGroups(trace, this.netPass.writeHits ?? screen.writeHits[hits]);
    trace.dispatchWorkgroups(
      Math.ceil(this.canvas.width / WORKGROUP_SIZE),
      Math.ceil(this.canvas.height / WORKGROUP_SIZE),
    );
    trace.end();
    const hasNet = this.netPass.writeHits !== null;
    // Both are measured as one.
    this.netPass.draw(encoder, screen.hitViews[hits], this.inUnits(eye, scene), {
      ...{ offset, scale: this.pixelScale },
      timestampWrites: timer?.passes(SHADE, { isFirst: true, isLast: false }),
    });

    const shade = encoder.beginRenderPass({
      colorAttachments: [
        { view: image.view, loadOp: sampleCount > 0 ? "load" : "clear", storeOp: "store" },
      ],
      timestampWrites: timer?.passes(SHADE, { isFirst: !hasNet, isLast: true }),
    });
    shade.setPipeline(isMoving ? this.pipelines.follow : this.pipelines.refine);
    setGroups(shade, screen.readHits);
    const share = 1 / (sampleCount + 1);
    shade.setBlendConstant([share, share, share, share]);
    shade.draw(3);
    shade.end();

    this.latestFrame = { eye, image: hits };
    this.drawImage(encoder, image, timer?.pass(SHOW));
    timer?.finish(encoder);
    this.device.queue.submit([encoder.finish()]);
    this.waiting++;
    const finish = () => void this.waiting--;
    this.settled().then(finish, finish);
  }

  /** Draws an image to the canvas, and what is highlighted over it. */
  private drawImage(
    encoder: GPUCommandEncoder,
    image: Image,
    timestampWrites?: GPURenderPassTimestampWrites,
  ): void {
    const { canvas, scene, latestFrame } = this;
    const eye = scene && latestFrame && this.inUnits(latestFrame.eye, scene);
    const scale = this.pixelScale;
    const hasGlow = eye !== null && this.glow.draw(encoder, eye, latestFrame!.image, scale);
    const show = encoder.beginRenderPass({
      colorAttachments: [
        { view: this.context.getCurrentTexture().createView(), loadOp: "clear", storeOp: "store" },
      ],
      timestampWrites,
    });
    show.setPipeline(this.pipelines.show);
    show.setBindGroup(0, image.show);
    show.draw(3);
    if (hasGlow) this.glow.show(show);
    if (eye) {
      this.highlight.draw(show, eye, [canvas.width, canvas.height], latestFrame!.image, scale);
    }
    show.end();
  }

  /** Pixels of the image per CSS pixel. */
  private get pixelScale(): number {
    const { width, clientWidth } = this.canvas;
    return width / (clientWidth || width);
  }

  private inUnits(eye: Eye, { stored }: Scene): EyeInUnits {
    const position = eye.position.clone().divideScalar(stored.layout.library.nmPerUnit);
    return { ...eye, position };
  }

  /** Outlines shapes, or none, in the image that is there and in all that follow. */
  outline(shapes: LayerBoxes[]): void {
    const { scene } = this;
    this.highlight.set(scene ? shapes.map((shape) => this.describe(shape, scene)) : []);
    this.redraw();
  }

  /**
   * Brightens these boxes, or none, in the image that is there and in all that follow. The softer ones are
   * less bright. If `fadeOthers` has made everything else dark, they are between that and the selection.
   */
  brighten(layers: LayerBoxes[], softer: LayerBoxes[]): void {
    const { scene, restOpacity } = this;
    const { others } = this.look;
    const share = (others + (1 - others) * SOFT_SHARE) ** (1 / 2.2);
    const lookOf = (color: number) => {
      if (restOpacity === null) return color | (BoxLook.soft << LOOK_SHIFT);
      const channels = [16, 8, 0].map(
        (bits) => Math.round(((color >> bits) & 0xff) * share) << bits,
      );
      return channels.reduce((all, channel) => all | channel, BoxLook.plain << LOOK_SHIFT);
    };
    // Where two are at the same place, the first one shows.
    const all = scene
      ? [
          ...layers.map((own) => this.describe(own, scene)),
          ...softer.map((own) => {
            const layer = this.describe(own, scene);
            return { ...layer, color: lookOf(layer.color) };
          }),
        ]
      : [];
    if (this.glow.set(all)) this.redraw();
  }

  /** Draws what is over the image again. */
  private redraw(): void {
    const image = this.screen?.images[this.latest];
    // Otherwise, there is a new one soon.
    if (!this.latestFrame || !image || image.isEmpty) return;
    const encoder = this.device.createCommandEncoder();
    this.drawImage(encoder, image);
    this.device.queue.submit([encoder.finish()]);
  }

  /**
   * How opaque everything is that isn't in a net from `highlightNet`, and not in `highlightBoxes` either.
   * With null, it stays as it is, and such nets get brighter. Returns whether there is a new image now, so
   * that frames have to follow.
   */
  fadeOthers(opacity: number | null): boolean {
    if (this.restOpacity === opacity) return false;
    this.restOpacity = opacity;
    const { scene, visible } = this;
    if (!scene || !visible || (!this.net && !this.netPass.writeHits)) return false;
    const { library } = scene.stored.layout;
    if (this.net) this.net.hidden = null;
    this.bake(this.upload(library), library, visible.hidden);
    this.replaceImage();
    return true;
  }

  /**
   * Leaves everything in these boxes as it is, like nets or cells, while `fadeOthers` makes all else
   * darker. That takes a new image, so frames have to follow. Returns whether they do.
   */
  highlightBoxes(layers: LayerBoxes[]): boolean {
    const { scene } = this;
    if (!this.netPass.set(scene && layers.map((own) => this.describe(own, scene)))) return false;
    this.replaceImage();
    return true;
  }

  /** Adds what the tech file has to say about the layer. */
  private describe(own: LayerBoxes, { stored }: Scene) {
    const { tech, nmPerUnit } = stored.layout.library;
    const { bottom, thickness, color } = tech.layers[own.layer];
    return {
      ...own,
      ...{ bottom: bottom / nmPerUnit, top: (bottom + thickness) / nmPerUnit },
      color: parseInt(color.slice(1), 16),
    };
  }

  /**
   * Tells the shader about all layers that aren't hidden, and copies their maps for distant views.
   * Cells whose visible layers have changed are baked again. This replaces `before`, and keeps the maps
   * that it has already. It can only be for the same scene and net.
   */
  private prepareVisible(
    scene: Scene,
    hidden: ReadonlySet<number>,
    before: VisibleLayers | null = null,
  ): VisibleLayers {
    const { stored, tiles } = scene;
    const { layout, loose, maps } = stored;
    if (loose.length > MAX_LOOSE_LAYERS) throw new Error("The layout has too many layers");
    const library = this.upload(layout.library);
    this.bake(library, layout.library, hidden);

    const visible = visibleMaps(stored, hidden);
    const describe = (place: number, map: StoredMap, isNet: boolean) => {
      return { place, layer: layout.loose[place], map, isNet };
    };
    const wanted: MappedLayer[] = visible.map((place) => describe(place, loose[place].map, false));
    for (const place of visible) {
      const map = this.net?.maps.get(place);
      if (map) wanted.push(describe(place, map, true));
    }
    const { places: mapped, added } = placeMaps(before?.mapped ?? [], wanted);
    const plan = maps ?? NO_MAPS;
    const coverage = before
      ? withLayers(this.device, before.coverage, mapped.length)
      : this.mapper.createTexture(plan, Math.max(mapped.length, 1));
    for (const index of added) this.mapper.write(coverage, index, mapped[index]!.map);
    before?.near.change(mapped, added);
    const near = before?.near ?? this.createNearMaps(scene, mapped);
    before?.buffers.forEach((buffer) => buffer.destroy());
    // How far a map with squares of this width can be from where rays start to use it.
    const reachOf = (squareBits: number) =>
      wanted.length > 0 ? (2 ** squareBits / SQUARE_PIXELS) * MIX_FACTOR : Infinity;
    const { UNIFORM } = GPUBufferUsage;
    const hasCells = !library.used.isSubsetOf(hidden);
    const { lists } = (this.net ?? scene).rows;
    const block = this.createBuffer("block", blockData(layout, lists, hasCells), UNIFORM);
    const looseLayers = this.createBuffer(
      "loose layers",
      looseLayerData(stored, tiles.copyLists, hidden, this.net?.marks.masks[0] ?? 0),
      UNIFORM,
    );
    const covered = this.createBuffer(
      "coverage",
      coverageData(plan, mapped, layout, hidden),
      UNIFORM,
    );
    const parts = { buffers: [block, looseLayers, covered], coverage, near };
    return {
      ...{ ...parts, mapped, hidden, group: this.createSceneGroup(scene, parts) },
      coverageBytes: coverage.depthOrArrayLayers * this.mapper.sizeOf(plan),
      hasTiles: layout.loose.some(({ layer }) => !hidden.has(layer)),
      reach: reachOf(plan.squareBits),
    };
  }

  private createNearMaps({ stored, tiles }: Scene, mapped: MapPlaces): NearMaps {
    const { layout, maps } = stored;
    // Hiding layers doesn't change the widths of squares, or else all blocks would be drawn again.
    const places = visibleMaps(stored, new Set());
    return new NearMaps(
      ...([this.device, tiles, stored.tiles] as const),
      ...([planNearMaps(layout.loose, places, maps ?? NO_MAPS), mapped] as const),
      NearMaps.acrossFor(this.canvas.width, this.canvas.height),
      this.net?.nearPipeline ?? this.pipelines.near,
      this.net?.marks.masks ?? null,
    );
  }

  private createSceneGroup(
    { stored, rows, cells, tiles }: Scene,
    { buffers, coverage, near }: Pick<VisibleLayers, "buffers" | "coverage" | "near">,
  ): GPUBindGroup {
    const [block, looseLayers, covered] = buffers;
    const own = this.net ?? { rows, columns: this.upload(stored.layout.library).columns };
    return this.createGroup(
      this.sceneLayout,
      [block, own.rows.buffer, cells, own.columns, looseLayers, tiles.buffer, covered],
      [
        ...[coverage.createView({ dimension: "2d-array" }), this.sampler],
        ...[{ buffer: near.uniforms }, near.texture.createView({ dimension: "2d-array" })],
        near.window.createView({ dimension: "2d-array" }),
      ],
    );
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
        ...{ buffers: [...buffers, columns], layers: buffers[0], rects: buffers[3], columns },
        shapes: this.createGroup(this.shapesLayout, buffers),
        used: new Set([...cells.values()].flatMap(({ layers }) => [...layers])),
        hidden: null,
      };
      this.uploaded.set(library, uploaded);
    }
    return uploaded;
  }

  /**
   * Hides layers of a library's cells, and bakes the columns that stand in for the others. A net that is
   * highlighted has its own versions of them.
   */
  private bake(uploaded: UploadedLibrary, library: CellLibrary, hidden: ReadonlySet<number>): void {
    const { layers, columns, used } = uploaded;
    const changed = [...used].filter((layer) => hidden.has(layer)).join();
    if (changed !== uploaded.hidden) {
      uploaded.hidden = changed;
      const data = library.layerData.slice(0);
      for (const layer of used) {
        if (hidden.has(layer)) new Float32Array(data, layer * LAYER_BYTES, 2).fill(OUT_OF_REACH);
      }
      this.device.queue.writeBuffer(layers, 0, data);
      this.bakeColumns(uploaded, library, { buffer: columns }, 0, PLAIN);
    }
    const { net } = this;
    if (!net || net.hidden === changed) return;
    net.hidden = changed;
    const { columns: versions } = net;
    for (let rails = 0; rails < RAIL_VERSIONS; rails++) {
      const part = { buffer: versions, offset: (rails * versions.size) / RAIL_VERSIONS };
      this.bakeColumns(uploaded, library, part, rails, this.look);
    }
  }

  /** How large nets and all else look now. */
  private get look(): Look {
    const { restOpacity } = this;
    if (restOpacity === null) return { ...PLAIN, glow: GLOW };
    // What shows less also covers less.
    const cover = Math.min(restOpacity / REST_OPACITY, 1);
    // Screens don't show colors in a linear way.
    const others = restOpacity ** 2.2;
    return { others, glow: 0, covered: 1 - cover * (1 - COVERED_BRIGHTNESS) };
  }

  /** Bakes one version of the columns, with the shapes on these rails as part of the net. */
  private bakeColumns(
    { shapes }: UploadedLibrary,
    { columnCount }: CellLibrary,
    { buffer, offset }: GPUBufferBinding,
    rails: number,
    { others, glow }: Look,
  ): void {
    if (columnCount === 0) return;
    const numbers = new Uint32Array(4);
    numbers[0] = rails;
    new Float32Array(numbers.buffer).set([others, glow], 1);
    const baking = this.createBuffer("baking", numbers, GPUBufferUsage.UNIFORM);
    const encoder = this.device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(this.pipelines.bake);
    pass.setBindGroup(1, shapes);
    const baked = { buffer, offset, size: columnCount * COLUMN_BYTES };
    pass.setBindGroup(2, this.createGroup(this.bakedLayout, [], [baked, { buffer: baking }]));
    pass.dispatchWorkgroups(Math.ceil(columnCount / BAKE_WORKGROUP_SIZE));
    pass.end();
    this.device.queue.submit([encoder.finish()]);
    baking.destroy();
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

  /** The site and row that the shader counts positions from. */
  private cornerOf({ position }: Eye, { site }: Tech): [site: number, row: number] {
    return [Math.floor(position.x / site.width), Math.floor(position.y / site.height)];
  }

  /** Writes the shader's `Camera` struct, for a frame with the given number of rays before it. */
  private writeCamera(
    { stored }: Scene,
    { eye, offset, image }: OldFrame,
    samples: number,
    frame: number,
  ): void {
    const { nmPerUnit, tech } = stored.layout.library;
    const { right, up, forward } = eye;
    const position = eye.position.clone();
    const [site, row] = this.cornerOf(eye, tech);
    position.x -= site * tech.site.width;
    position.y -= row * tech.site.height;
    position.divideScalar(nmPerUnit);

    const data = new Float32Array(CAMERA_BYTES / 4);
    const numbers = new Uint32Array(data.buffer);
    data.set([...position, this.canvas.width, ...right, this.canvas.height], 0);
    data.set([...up, site, ...forward, row], 8);
    data.set([...offset, (2 * up.length()) / this.canvas.height], 16);
    numbers.set([samples, frame, image, this.oldFrames.length], 19);
    const { others, glow, covered } = this.netPass.writeHits || this.net ? this.look : PLAIN;
    // With a large net, the averages that rays read from maps are darker already.
    data.set([others, this.net ? 1 : others, glow, covered], 23);
    for (const [i, old] of this.oldFrames.entries()) {
      const at = OLD_CAMERA_OFFSET / 4 + i * 16;
      const moved = eye.position.clone().sub(old.eye.position).divideScalar(nmPerUnit);
      const [oldRight, oldUp] = [old.eye.right, old.eye.up].map((axis) =>
        axis.clone().divideScalar(axis.lengthSq()),
      );
      data.set([...moved, 0, ...oldRight, old.offset[0]], at);
      data.set([...oldUp, old.offset[1], ...old.eye.forward], at + 8);
      numbers[at + 3] = old.image;
    }
    this.device.queue.writeBuffer(this.cameraBuffer, 0, data);
  }
}

/** Where rays pass in each pixel. The first ones go through its center, and the next ones spread out. */
function restingOffset(frame: number): [x: number, y: number] {
  return [(0.5 + frame * 0.7548777) % 1, (0.5 + frame * 0.5698403) % 1];
}

/**
 * The same while the camera moves. If the offset moved on by the same step in each frame, that could
 * cancel out with the camera's own steps, and the rays of all frames would hit the same place. These
 * are Halton sequences.
 */
function movingOffset(frame: number): [x: number, y: number] {
  const digitsBehind = (base: number) => {
    let [sum, share] = [0, 1];
    for (let left = (frame % 1024) + 1; left > 0; left = Math.floor(left / base)) {
      share /= base;
      sum += (left % base) * share;
    }
    return sum;
  };
  return [digitsBehind(2), digitsBehind(3)];
}

/** What the pipeline for rays has to know about. */
interface TraceNeeds {
  hasMacros?: boolean;
  hasGroups?: boolean;
  hasNet?: boolean;
}

function needsOf({ layout, macros }: StoredLayout): TraceNeeds {
  return { hasMacros: macros.length > 0, hasGroups: hasGroups(layout) };
}

/** The WGSL struct `Block`. */
function blockData(
  { library, cellHeights, groups }: Layout,
  { corner, size, bits, starts, listed, places, groups: firstGroup, rails }: RowsOnGpu["lists"],
  hasCells: boolean,
): ArrayBuffer {
  const { nmPerUnit, overhang, tech } = library;
  const numbers = new Int32Array(BLOCK_NUMBERS);
  numbers.set([...corner, ...size, bits, starts, listed, places, firstGroup, rails], 8);
  new Float32Array(numbers.buffer).set([
    // One unit more, so that rounding can't make a ray miss a cell it only just touches.
    ...[overhang.x + 1, overhang.y + 1],
    ...[tech.site.width / nmPerUnit, tech.site.height / nmPerUnit],
    ...cellHeights.map((nm) => nm / nmPerUnit),
    // Without rows, rays don't look for cells.
    ...[groups[0]?.sites ?? 0, hasCells ? (groups[0]?.rowCount ?? 0) : 0],
  ]);
  return numbers.buffer;
}

/** The WGSL struct `Coverage`. */
function coverageData(
  { corner, squareBits, width, height }: CoveragePlan,
  mapped: MapPlaces,
  { library: { tech, nmPerUnit } }: Layout,
  hidden: ReadonlySet<number>,
): ArrayBuffer {
  const data = new DataView(
    new ArrayBuffer(COVERED_LIST_OFFSET + MAX_LOOSE_LAYERS * COVERED_LAYER_BYTES),
  );
  const layers = mapped
    .flatMap((own, index) => (own && !own.isNet ? [{ ...own, index }] : []))
    .sort((a, b) => a.place - b.place);
  const heights = layers.map(({ layer: { layer } }) => {
    const { bottom, thickness } = tech.layers[layer];
    return [bottom / nmPerUnit, (bottom + thickness) / nmPerUnit];
  });
  data.setUint32(0, layers.length, true);
  [
    ...[2 ** squareBits, width * 2 ** squareBits, height * 2 ** squareBits],
    ...[Math.min(...heights.map(([bottom]) => bottom)), Math.max(...heights.map(([, top]) => top))],
  ].forEach((v, i) => data.setFloat32(4 + i * 4, v, true));
  layers.forEach(({ place, index, layer: { layer, walls } }, i) => {
    const ofNet = mapped.findIndex((other) => other?.isNet && other.place === place);
    const offset = COVERED_LIST_OFFSET + i * COVERED_LAYER_BYTES;
    [...heights[i], ...walls].forEach((v, i) => data.setFloat32(offset + i * 4, v, true));
    data.setInt32(offset + 16, corner[0], true);
    data.setInt32(offset + 20, corner[1], true);
    data.setUint32(offset + 24, layer | ((ofNet + 1) << 8) | (index << 16), true);
    data.setUint32(offset + 28, coveredEnds(tech, layer, hidden), true);
  });
  return data.buffer as ArrayBuffer;
}

/** The WGSL struct `LooseLayers`, with all layers that aren't hidden. `nets` is the mask of the design. */
function looseLayerData(
  { layout: { loose, library }, tiles }: StoredLayout,
  { corner, size, bits, starts, listed, copies, macros, ownLayers }: CopyLists,
  hidden: ReadonlySet<number>,
  nets: number,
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
  data.setUint32(4, nets, true);
  [tiles.x, tiles.y, tiles.columns, tiles.rows].forEach((v, i) =>
    data.setInt32(8 + i * 4, v, true),
  );
  return buffer;
}

/** Writes the WGSL struct `LooseLayer`. */
function writeLooseLayer(
  data: DataView,
  { layer, tracks: inTiles }: LooseLayer,
  { tech, nmPerUnit }: CellLibrary,
  place: number,
): void {
  const { bottom, thickness } = tech.layers[layer];
  data.setFloat32(0, bottom / nmPerUnit, true);
  data.setFloat32(4, (bottom + thickness) / nmPerUnit, true);
  data.setUint32(8, layer, true);
  data.setUint32(32, place, true);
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
