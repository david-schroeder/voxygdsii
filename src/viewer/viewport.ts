import { PerspectiveCamera, Quaternion, Vector3 } from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";

import { PDKS, type Design, type Pdk } from "@/pdk";

import type { CellLibrary } from "./cell-library";
import { Clicks } from "./clicks";
import { connectTiles } from "./connect-tiles";
import type { Direction, Step } from "./connections";
import { FrameHistory, type FrameTime } from "./frame-history";
import { acquireGpu, type Gpu } from "./gpu";
import { Hover, type Place } from "./hover";
import { randomRows, singleCell, type Layout } from "./layout";
import {
  DesignLoader,
  type LoadedDesign,
  type OnProgress,
  type PartialDesign,
} from "./load-design";
import { loadCellLibrary } from "./load-library";
import type { NetSearch } from "./large-nets";
import { REPORT_PAUSE, type LoadProgress } from "./load-progress";
import {
  DEFAULT_NET_SETTINGS,
  MOST_ADDED,
  readNetSettings,
  type NetSettings,
} from "./net-settings";
import { pageMemoryInUse, pageMemoryOf, type GpuMemory, type PageMemory } from "./memory";
import { Previews } from "./previews";
import { Raytracer, REST_OPACITY, type LayerBoxes } from "./raytracer";
import { OLD_FRAMES } from "./raytracer.wgsl";
import type { FoundNet } from "./net-finder";
import { nameBuffers } from "./shape-names";
import {
  groupOf,
  isSameGroup,
  isSameNet,
  ShapeFinder,
  type FoundShape,
  type Links,
  type Point,
  type SightLine,
} from "./shape-finder";
import { SmoothZoom } from "./smooth-zoom";
import type { StoredLayout, StoredTiles } from "./stored-layout";
import { isShortcut, Tools, type Tool } from "./tools";
const MAX_PIXEL_RATIO = 2;
/** Size of the block of random cells. */
const RANDOM_ROWS = 10;
const RANDOM_CELLS_PER_ROW = 10;
/** While the camera rests, frames refine the image until it has this many rays per pixel. */
const REFINED_SAMPLES = 32;
/** The same while a layout is loading. The GPU has to sort the rest. */
const PREVIEW_SAMPLES = 4;
/** The search for large nets takes so long at once, in ms: while frames are drawn, and between them. */
const SEARCH_TIME = { drawing: 4, resting: 12 };
/** With fewer shapes and cells to connect, starting workers takes longer than it saves. */
const LARGE_SEARCH = 300_000;
/**
 * How long to wait before highlighting all of a large net, in ms. It keeps the GPU busy for a moment, so
 * the mouse shouldn't just be passing over.
 */
const LARGE_NET_DELAY = 120;
/** Selecting something also looks for what is connected to it, for this long before the next image, in ms. */
const EXPLORE_TIME = 6;
/**
 * How long to follow the net that the mouse points at per frame, in ms. Some take several frames, and the
 * mouse shouldn't stutter while it crosses them.
 */
const FOLLOW_TIME = 4;
/** Statistics change at most once in this many ms, because showing them takes time, too. */
const STATS_INTERVAL = 250;
/** Camera movement that is too small to see: about a seventh of a pixel, in radians. */
const INVISIBLE_MOVE = 1e-4;
/** The camera starts at most this many row heights away, to show cells and not a flat sheet. */
const START_ROWS = 40;
/** Zooming to something leaves some room around it, and doesn't get closer than so many row heights. */
const ZOOM_MARGIN = 1.3;
const LEAST_ROWS = 3;
/** Where the camera starts, as seen from the center of the cells. */
const HOME_DIRECTION = new Vector3(2.4, -3.2, 2.2).normalize();

/**
 * What can be shown: one of the PDK's designs, one of its cells, rows of random cells, or the
 * user's own file.
 */
export type Content =
  { kind: "design" | "cell"; name: string } | { kind: "random" } | { kind: "file"; file: File };

/** A layout, and where it comes from. */
interface Shown extends Omit<LoadedDesign, "readTime"> {
  content: Content;
  /** Null if it doesn't come from a file, or isn't complete. */
  readTime: number | null;
}

const NONE: ReadonlySet<number> = new Set();

/** What the mouse does apart from moving the camera. */
export interface Handling {
  /** What a click selects. Null if it doesn't select anything. */
  tool: Tool | null;
  /** Whether everything that isn't selected gets darker. */
  darkensRest: boolean;
  /** How much of it still shows then, from 0 to 1. */
  restOpacity: number;
  /** Whether what is connected to the selection is highlighted a bit, too. */
  showsConnected: boolean;
  nets: NetSettings;
  /** The nets that are never followed from one cell to the next. Those of power aren't either. */
  barred: readonly FoundShape[];
}

/** What is connected to the selection. */
export interface Surroundings {
  /** Of what was selected last. Null if that isn't known yet, or not shown. */
  links: Links | null;
  /** What growing would add. Null if that isn't known yet. */
  next: Record<Direction, Step | null>;
  /**
   * Where growing would add more cells than the user has allowed at once. It does that if it is asked
   * again.
   */
  asked: Direction | null;
  /** Whether this has to wait until nets like those of power are known. */
  isWaiting: boolean;
}
const UNKNOWN: Surroundings = {
  ...{ links: null, next: { drivers: null, loads: null }, asked: null, isWaiting: false },
};
/** What is highlighted as boxes. Shapes are the same objects as long as nothing changes. */
interface Boxes {
  shapes: readonly FoundShape[];
  hidden: ReadonlySet<number>;
}
/** What the viewport is showing. */
export interface View {
  /** The one that the layout is made with. For a file, that can be another one than asked for. */
  pdk: Pdk;
  content: Content;
  layout: Layout;
  /** Whether nothing is missing. While a design is loading, there can be only some of it. */
  isComplete: boolean;
  /** Layers that aren't drawn, as indices into `Tech.layers`. */
  hidden: ReadonlySet<number>;
  /** What the layout takes in the page's memory. */
  memory: PageMemory;
  /** How many tiles have shapes outside the cells, with those of macros. */
  tileCount: number;
  /**
   * How long it took to read the file and sort what is in it, in ms. Null if the layout doesn't
   * come from a file.
   */
  readTime: number | null;
  /** How long it took to sort the layout on the GPU and to draw its maps, in ms. */
  sortTime: number;
}

/** How the renderer is doing. */
export interface Stats {
  /** Size of the image in pixels. */
  width: number;
  height: number;
  /** Rays per pixel in the image so far. While the camera moves, they come from several frames. */
  samples: number;
  /** Frames per second, or null if there were none in a row. */
  frameRate: number | null;
  /** How long the latest frames took, from the oldest on. Empty if that can't be measured. */
  frames: FrameTime[];
  /** The average of the last few. */
  frameTime: FrameTime | null;
  /** What takes GPU memory, apart from the image. */
  gpuMemory: GpuMemory;
  /** Size of the image in GPU memory, in bytes. */
  imageBytes: number;
  /** All memory that the page uses, in bytes. Null if the browser doesn't tell. */
  pageBytes: number | null;
  /** What the names of nets and instances take of it. They come after the first image. */
  nameBytes: number;
}

/**
 * The 3D view. Owns its canvas, GPU device and camera, and knows nothing about React.
 *
 * Lengths are in nm. The world is Z-up: layouts lie in the XY plane and layers
 * stack along +Z. Frames are drawn on demand, so an idle view costs no GPU time.
 * Call `requestRender()` after changing anything visible.
 */
export class Viewport {
  private readonly canvas = document.createElement("canvas");
  private readonly raytracer: Raytracer;
  private readonly loader: DesignLoader;
  private readonly camera = new PerspectiveCamera(45);
  private readonly controls: OrbitControls;
  private readonly resizeObserver: ResizeObserver;
  private latestRequest = 0;
  /** The request that is still loading, if there is one. */
  private loadingRequest: number | null = null;
  /** The URL or file of the design that is loading, if any. */
  private loadingSource: string | File | null = null;
  private progress: LoadProgress | null = null;
  /** How much of the search for large nets is done, from 0 to 1. Null if there is none. */
  private searched: number | null = null;
  private searchedTime = 0;
  private readonly progressListeners = new Set<() => void>();
  /** The request that is shown. */
  private shownRequest = 0;
  /** Whether all of it is there. */
  private isComplete = true;
  /** What was shown last with nothing missing. */
  private complete: Shown | null = null;
  /** Whether there is more to show of the same layout, but no image with it yet. */
  private isUpdate = false;
  /** Where the camera has been put, and the center of the layout, both in nm. */
  private readonly home = new Vector3();
  private readonly center = new Vector3();
  /** The cells of the user's own file while it is shown. */
  private fileLibrary: CellLibrary | null = null;
  private frame = 0;
  /** The camera's position and rotation in the current image. */
  private readonly shownPosition = new Vector3();
  private readonly shownRotation = new Quaternion();
  private readonly zoom: SmoothZoom;
  private readonly clicks: Clicks;
  private readonly hover: Hover;
  private readonly tools: Tools;
  private handling: Handling = {
    ...{ tool: null, darkensRest: true, restOpacity: REST_OPACITY, showsConnected: false },
    ...{ nets: DEFAULT_NET_SETTINGS, barred: [] },
  };
  private readonly handlingListeners = new Set<() => void>();
  private stopped = false;
  private pdk: Pdk | null = null;
  /** Every PDK keeps its hidden layers when another layout is shown. */
  private readonly hiddenLayers = new Map<Pdk, ReadonlySet<number>>();
  private readonly history = new FrameHistory();
  private readonly listeners = new Set<() => void>();
  private stats: Stats;
  private statsTime = 0;
  /** What its names take in memory. */
  private nameBytes = 0;
  /** Finds the shapes of the layout that is shown. */
  private finder: ShapeFinder | null = null;
  /** The latest one is last. No two of them have the same net or cell. */
  private selection: readonly FoundShape[] = [];
  private readonly selectionListeners = new Set<() => void>();
  private surroundings: Surroundings = UNKNOWN;
  /** Changes whenever what is around the selection has to be found again. */
  private exploration = 0;
  /** The nets and cells that are connected to the selection, if they are shown. */
  private neighbors: readonly FoundShape[] = [];
  /** The numbers of cells that were selected by growing. */
  private grown = new Set<number>();
  /** What a click would select now. */
  private hovered: FoundShape | null = null;
  /** Where the mouse points at a net, and the search for the rest of it. */
  private netSearch: { from: FoundShape; steps: Generator<void, FoundShape> } | null = null;
  private netSearchFrame = 0;
  /** What a click has just removed from the selection, while the mouse still points at it. */
  private removed: FoundShape | null = null;
  /** Whether the camera has moved since that was found. */
  private isHoverOld = false;
  /** What stays as bright as it is while everything else is darker, and what gets brighter. */
  private kept: Boxes = { shapes: [], hidden: NONE };
  private brightened: Boxes = { shapes: [], hidden: NONE };
  /** The same for what is connected to the selection. How bright that is depends on the opacity. */
  private softened: Boxes & { opacity?: number | null } = { shapes: [], hidden: NONE };
  /** The large nets among them that rays highlight, or will once there are maps of them. */
  private litNets: { numbers: number[]; hidden: ReadonlySet<number> } = {
    numbers: [],
    hidden: NONE,
  };
  private largeNetTimer: ReturnType<typeof setTimeout> | undefined;
  /** Creates a viewport that fills `container`. It stays empty until `show` is called. */
  static async create(
    container: HTMLElement,
    onError: (message: string) => void,
  ): Promise<Viewport> {
    const gpu = await acquireGpu();
    try {
      return new Viewport(container, gpu, onError);
    } catch (error) {
      gpu.device.destroy();
      throw error;
    }
  }

  private constructor(
    private readonly container: HTMLElement,
    private readonly gpu: Gpu,
    onError: (message: string) => void,
  ) {
    const { device } = gpu;
    const fail = (message: string) => {
      if (this.stopped) return;
      this.stop();
      onError(message);
    };
    void device.lost.then(({ message }) =>
      fail(`The GPU device was lost (${message || "unknown reason"}). Reload the page.`),
    );
    device.onuncapturederror = ({ error }) => fail(`The GPU reported an error: ${error.message}`);

    this.canvas.tabIndex = 0;
    this.canvas.setAttribute("aria-label", "3D viewport");
    this.raytracer = new Raytracer(device, this.canvas);
    this.loader = new DesignLoader(
      (plan, tech) => this.raytracer.sortDesign(plan, tech),
      () => this.updateProgress(),
    );
    container.append(this.canvas);

    // OrbitControls reads `up` when constructed, so it has to be set first.
    this.camera.up.set(0, 0, 1);
    this.controls = new OrbitControls(this.camera, this.canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.15;
    this.controls.zoomToCursor = true;
    this.controls.cursorStyle = "grab";
    this.controls.listenToKeyEvents(this.canvas);
    this.controls.addEventListener("change", this.requestFrame);
    this.zoom = new SmoothZoom(container, this.canvas, this.requestFrame);
    this.hover = new Hover(this.canvas, this.followMouse);
    this.clicks = new Clicks(this.canvas, this.selectAt);
    this.tools = new Tools(this.changeTool);
    this.handling = { ...this.handling, tool: this.tools.active };
    window.addEventListener("keydown", this.onKeyDown);

    this.stats = this.collectStats();
    this.resizeObserver = new ResizeObserver(this.resize);
    this.resizeObserver.observe(container);
  }

  get gpuName(): string {
    return this.gpu.name;
  }

  /** The same object until something changes. */
  readonly getStats = (): Stats => this.stats;

  /** Calls `listener` when there are new statistics. Returns a function that ends this. */
  readonly onStats = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** How far the design is that is loading, or null if that isn't known. The same object until it changes. */
  readonly getProgress = (): LoadProgress | null => this.progress;

  /** How much of the search for large nets is done, from 0 to 1. Null while there is none. */
  readonly getSearched = (): number | null => this.searched;

  /** Calls `listener` when any of that changes. Returns a function that ends this. */
  readonly onProgress = (listener: () => void): (() => void) => {
    this.progressListeners.add(listener);
    return () => this.progressListeners.delete(listener);
  };

  private updateProgress(): void {
    const { loadingSource, progress } = this;
    this.progress = loadingSource === null ? null : this.loader.progressOf(loadingSource);
    if (this.progress !== progress) this.progressListeners.forEach((listener) => listener());
  }

  private updateSearched(share: number | null): void {
    const now = performance.now();
    if (share === this.searched) return;
    if (share !== null && now - this.searchedTime < REPORT_PAUSE) return;
    this.searched = share;
    this.searchedTime = now;
    this.progressListeners.forEach((listener) => listener());
  }

  /** What is selected, with the latest one last. The same list until something else is. */
  readonly getSelection = (): readonly FoundShape[] => this.selection;

  /** Calls `listener` when something else is selected, or nothing. Returns a function that ends this. */
  readonly onSelection = (listener: () => void): (() => void) => {
    this.selectionListeners.add(listener);
    return () => this.selectionListeners.delete(listener);
  };

  /** Highlights shapes with their nets or cells instead of those before. Without any, nothing is. */
  select(shapes: readonly FoundShape[]): void {
    if (this.stopped || (shapes.length === 0 && this.selection.length === 0)) return;
    this.selection = shapes;
    if (shapes.length === 0) this.grown.clear();
    this.explore();
    this.highlight();
    this.outline();
    this.selectionListeners.forEach((listener) => listener());
  }

  /**
   * Selects something instead of everything else, as if it had been clicked. Or adds it to the selection, or
   * removes it if it was selected.
   */
  pick(found: FoundShape, isMore: boolean): void {
    // The user wants to go on from here.
    if (found.wholeCell) this.grown.delete(found.wholeCell.index);
    if (!isMore) return this.select([found]);
    const others = this.selection.filter((shape) => !isSameGroup(shape, found));
    this.select(others.length === this.selection.length ? [...others, found] : others);
  }

  /** What is connected to the selection. The same object until there is something new. */
  readonly getSurroundings = (): Surroundings => this.surroundings;

  /**
   * Adds what drives the selection, or where it goes to. If these are more cells than the user has allowed at
   * once, it only says so, and has to be called again.
   */
  grow(direction: Direction): void {
    const { finder, surroundings, selection } = this;
    const { next, asked } = surroundings;
    const step = next[direction];
    if (!finder || !step || (step.cells.length === 0 && step.nets.length === 0)) return;
    if (step.cells.length > this.handling.nets.mostGrown && asked !== direction) {
      this.surround({ asked: direction });
      if (!step.isComplete) void this.countAll(finder, direction);
      return;
    }
    if (!step.isComplete) return;
    for (const { index } of step.cells) this.grown.add(index);
    // What was clicked last stays the last one.
    this.select([...finder.shapesOf(step), ...selection]);
  }

  /** Finds out how many cells growing would really add. */
  private async countAll(finder: ShapeFinder, direction: Direction): Promise<void> {
    const { exploration } = this;
    const steps = this.growing(finder, direction, MOST_ADDED);
    const step = await this.run(steps, () => this.exploration !== exploration);
    if (step) this.surround({ next: { ...this.surroundings.next, [direction]: step.value } });
  }

  private growing(finder: ShapeFinder, direction: Direction, mostCells: number) {
    const { nets, barred } = this.handling;
    const isBarred = (net: FoundNet) => barred.some((own) => isSameNet(own.net!, net));
    return finder.grow(this.selection, direction, { ...nets, isBarred, mostCells }, this.grown);
  }

  private surround(changed: Partial<Surroundings>): void {
    this.surroundings = { ...this.surroundings, ...changed };
    this.selectionListeners.forEach((listener) => listener());
  }

  /** Finds out what is connected to the selection. Most of the time, that is known before the next image. */
  private explore(): void {
    const { finder, selection } = this;
    const exploration = ++this.exploration;
    this.surroundings = UNKNOWN;
    this.neighbors = [];
    // Without knowing nets like those of power, the search could end up there.
    if (!finder || selection.length === 0) return;
    if (!finder.hasLargeNets) {
      this.surroundings = { ...UNKNOWN, isWaiting: true };
      return;
    }
    const steps = this.surroundingsOf(finder);
    const end = performance.now() + EXPLORE_TIME;
    while (performance.now() < end) if (steps.next().done) return;
    void this.run(steps, () => this.exploration !== exploration);
  }

  private *surroundingsOf(finder: ShapeFinder): Generator<void, void> {
    const { selection, handling } = this;
    if (handling.showsConnected) {
      const { mostConnected } = handling.nets;
      const keyOf = ({ wholeCell, net }: FoundShape) =>
        wholeCell?.index ?? (net?.number ? `net ${net.number}` : net);
      // What is selected as well doesn't count.
      const known = new Set(selection.map(keyOf));
      const neighbors: FoundShape[] = [];
      for (const shape of selection.toReversed()) {
        const links = yield* finder.linksOf(shape, mostConnected);
        if (shape === selection.at(-1)) this.surround({ links });
        for (const { to } of links.links) {
          if (known.has(keyOf(to))) continue;
          known.add(keyOf(to));
          neighbors.push(to);
        }
        if (neighbors.length >= mostConnected) break;
      }
      this.neighbors = neighbors.slice(0, mostConnected);
      this.highlight();
    }
    for (const direction of ["drivers", "loads"] as const) {
      const step = yield* this.growing(finder, direction, handling.nets.mostGrown);
      this.surround({ next: { ...this.surroundings.next, [direction]: step } });
    }
  }
  /** Which tool is active, and what else the user can switch. The same object until that changes. */
  readonly getHandling = (): Handling => this.handling;

  /** Calls `listener` when that changes. Returns a function that ends this. */
  readonly onHandling = (listener: () => void): (() => void) => {
    this.handlingListeners.add(listener);
    return () => this.handlingListeners.delete(listener);
  };

  /** Chooses what clicks select, or nothing if they do that already. */
  toggleTool(tool: Tool): void {
    this.tools.toggle(tool);
  }

  /** Chooses whether everything that isn't selected gets darker. */
  toggleDarkening(): void {
    this.handle({ darkensRest: !this.handling.darkensRest });
    this.highlight();
  }

  /** Chooses how much of that shows, from 0 to 1. */
  setRestOpacity(restOpacity: number): void {
    if (restOpacity === this.handling.restOpacity) return;
    this.handle({ restOpacity });
    this.highlight();
  }

  /** Chooses whether what is connected to the selection is highlighted, too. */
  toggleConnected(): void {
    this.handle({ showsConnected: !this.handling.showsConnected });
    this.explore();
    this.highlight();
    this.surround({});
  }

  /** Takes the limits and rules for nets, as they were stored. */
  setNetSettings(stored: string | null): void {
    const nets = readNetSettings(stored);
    const { nets: before } = this.handling;
    if (JSON.stringify(nets) === JSON.stringify(before)) return;
    this.handle({ nets });
    const { finder } = this;
    if (finder && nets.mostShapes !== before.mostShapes) {
      finder.mostShapes = nets.mostShapes;
      this.updateFound(finder, "limit");
    }
    this.explore();
    this.highlight();
    this.surround({});
  }

  /** Chooses whether a net is never followed from one cell to the next. */
  bar(shape: FoundShape, isBarred: boolean): void {
    const others = this.handling.barred.filter((own) => !isSameGroup(own, shape));
    this.handle({ barred: isBarred ? [...others, shape] : others });
    this.explore();
    this.highlight();
    this.surround({});
  }

  private handle(changed: Partial<Handling>): void {
    this.handling = { ...this.handling, ...changed };
    this.handlingListeners.forEach((listener) => listener());
  }

  private readonly changeTool = (): void => {
    this.handle({ tool: this.tools.active });
    this.followMouse();
  };

  /**
   * Shows a design or cells. Returns null if the viewport was closed or asked for something else in the
   * meantime. If that takes a while, it shows what there is so far, and calls `onView` with it. If
   * something goes wrong, it goes back to what it did before, and calls `onView` with that.
   */
  async show(
    chosenPdk: Pdk,
    content: Content,
    onView: (view: View | null) => void = () => {},
  ): Promise<View | null> {
    const request = ++this.latestRequest;
    this.loadingRequest = request;
    this.loadingSource = sourceOf(chosenPdk, content);
    this.updateProgress();
    this.canvas.ariaBusy = "true";
    const isOutdated = () => this.stopped || this.latestRequest !== request;
    const preview = async ({ pdk, snapshot }: PartialDesign) => {
      const stored = await snapshot();
      if (!stored || isOutdated()) return;
      const partial = { pdk, content, stored, readTime: null, named: Promise.resolve() };
      const view = await this.display(request, partial, false);
      if (view) onView(view);
    };
    const previews = new Previews(preview, () => this.raytracer.settled());
    const before = this.complete;
    try {
      const design = await this.load(chosenPdk, content, (partial) => previews.add(partial));
      await previews.end();
      if (isOutdated()) return null;
      const complete = { ...design, content };
      const view = await this.display(request, complete, true);
      if (view) this.complete = complete;
      return view;
    } catch (error: unknown) {
      // Closing the viewport interrupts whatever the GPU is doing.
      if (this.stopped) return null;
      await previews.end();
      if (this.shownRequest === request && !isOutdated()) {
        onView(before && (await this.display(++this.latestRequest, before, true)));
      }
      throw error;
    } finally {
      // The next frame finds out whether the image is finished.
      if (this.loadingRequest === request) {
        this.loadingRequest = null;
        this.loadingSource = null;
        this.updateProgress();
        this.requestFrame();
      }
    }
  }

  /** Shows a layout, or some of it if it isn't complete. Returns null if there is a new request. */
  private async display(request: number, shown: Shown, isComplete: boolean): Promise<View | null> {
    const { pdk, content, stored, readTime, named } = shown;
    const { layout, sortTime } = stored;
    const isNew = this.shownRequest !== request;
    if (isNew) {
      this.forgetHovered();
      this.removed = null;
      this.select([]);
      this.highlight();
      this.finder = null;
      this.updateSearched(null);
      if (this.handling.barred.length > 0) this.handle({ barred: [] });
    }
    const hiddenBefore = this.hiddenOf(pdk);
    await this.raytracer.show(stored, hiddenBefore, !isComplete);
    if (this.stopped || this.latestRequest !== request) return null;
    // The user can hide layers in the meantime.
    const hidden = this.hiddenOf(pdk);
    if (hidden !== hiddenBefore) this.raytracer.hide(hidden);
    this.pdk = pdk;
    this.shownRequest = request;
    this.isComplete = isComplete;
    this.isUpdate = !isNew;
    if (isComplete) {
      this.finder = new ShapeFinder(stored);
      this.finder.mostShapes = this.handling.nets.mostShapes;
      this.isHoverOld = true;
      this.nameBytes = 0;
      void this.findNets(this.finder, named);
    }
    // Every file brings its own cells, so don't let them pile up.
    if (this.fileLibrary && this.fileLibrary !== layout.library) {
      this.raytracer.forget(this.fileLibrary);
    }
    this.fileLibrary = content.kind === "file" ? layout.library : null;
    if (isNew) {
      this.frameLayout(layout);
      this.history.clear();
    } else this.keepView(layout);
    this.updateStats();
    this.requestRender();
    return {
      ...{ pdk, content, layout, hidden, readTime, sortTime, isComplete },
      memory: pageMemoryOf(stored),
      tileCount: tileCountOf(stored),
    };
  }

  private hiddenOf(pdk: Pdk): ReadonlySet<number> {
    return this.hiddenLayers.get(pdk) ?? NONE;
  }

  /** The names of all cells of a PDK. Designs bring their own cells, so they don't wait for this. */
  async cellNamesOf(pdk: Pdk): Promise<string[]> {
    return [...(await loadCellLibrary(pdk)).cells.keys()];
  }

  private async load(
    pdk: Pdk,
    content: Content,
    onProgress: OnProgress,
  ): Promise<Omit<Shown, "content">> {
    if (content.kind === "file") {
      const others = PDKS.filter((other) => other !== pdk);
      return this.loader.loadFile(content.file, [pdk, ...others], onProgress);
    }
    if (content.kind === "design") {
      const design = designOf(pdk, content.name);
      if (!design) throw new Error(`${pdk.tech.name} has no design called ${content.name}`);
      return this.loader.loadDesign(pdk, design, onProgress);
    }
    const library = await loadCellLibrary(pdk);
    const layout =
      content.kind === "cell"
        ? singleCell(library, content.name)
        : randomRows(library, RANDOM_ROWS, RANDOM_CELLS_PER_ROW);
    const stored = await this.raytracer.storeCells(layout);
    return { pdk, stored, readTime: null, named: Promise.resolve() };
  }

  /**
   * Hides layers, as indices into `Tech.layers`, and shows all others. This also applies to other
   * layouts that are made with the same PDK. Returns what it changes in the view.
   */
  hideLayers(hidden: ReadonlySet<number>): Pick<View, "hidden"> {
    if (this.pdk) this.hiddenLayers.set(this.pdk, hidden);
    this.raytracer.hide(hidden);
    // A cell is still there without the shape that was clicked.
    const { selection } = this;
    const left = selection.filter(
      ({ wholeCell, isReached, layer }) => wholeCell || isReached || !hidden.has(layer),
    );
    if (left.length < selection.length) this.select(left);
    this.highlight();
    this.outline();
    this.updateStats();
    this.requestFrame();
    return { hidden };
  }

  /** Schedules a redraw. Calls within the same frame are merged. */
  requestRender(): void {
    this.raytracer.restart();
    this.requestFrame();
  }

  resetView(): void {
    this.controls.reset();
  }

  /** Moves the camera so that everything that is selected fits into the image. It looks the same way. */
  zoomToSelection(): void {
    const { finder, camera, controls } = this;
    if (!finder || this.selection.length === 0) return;
    const { layout } = finder;
    const [min, max] = extentOf(this.selection, finder);
    const direction = camera.position.clone().sub(controls.target).normalize();
    const least = LEAST_ROWS * layout.library.tech.site.height;
    const distance = Math.max(this.distanceToSee(min, max, direction) * ZOOM_MARGIN, least);
    controls.target.copy(centerOf({ min, max }).sub(this.center));
    camera.position.copy(controls.target).addScaledVector(direction, distance);
    controls.update();
    this.requestFrame();
  }

  dispose(): void {
    this.stop();
    this.zoom.dispose();
    this.clicks.dispose();
    this.hover.dispose();
    this.tools.dispose();
    window.removeEventListener("keydown", this.onKeyDown);
    this.controls.dispose();
    this.canvas.remove();
    // This also frees everything that was created on the device.
    this.gpu.device.destroy();
  }

  /** Points the camera at a layout, from far enough to see all of it if possible. */
  private frameLayout({ library, cellCount, looseCount, min, max }: Layout): void {
    const size = new Vector3(...min).distanceTo(new Vector3(...max));
    const fullView = this.distanceToSee(min, max) * 1.15;
    const rowHeight = library.tech.site.height;
    // Move over a block as over a map. Zooming would pass through it otherwise, because
    // the point that the camera turns around can be far from what is under the cursor.
    const isBlock = cellCount > 1 || looseCount > 0;
    this.controls.screenSpacePanning = !isBlock;
    this.controls.zoomSpeed = isBlock ? 2 : 1;
    this.controls.minDistance = rowHeight / 30;
    this.controls.maxDistance = fullView * 4;
    this.camera.near = size / 100;
    this.camera.far = size * 100;
    this.camera.updateProjectionMatrix();
    this.camera.position
      .copy(HOME_DIRECTION)
      .multiplyScalar(Math.min(fullView, START_ROWS * rowHeight));
    this.controls.target.set(0, 0, 0);
    this.controls.update();
    this.controls.saveState();
    this.home.copy(this.camera.position);
    this.center.copy(centerOf({ min, max }));
  }

  /** Takes more of a layout that is loading, which can be larger or smaller than expected. */
  private keepView(layout: Layout): void {
    const { camera, controls } = this;
    const target = controls.target.clone();
    const position = camera.position.clone();
    // The controls calculate the position anew in every frame, so its last digits can change.
    const isNear = position.distanceTo(this.home) <= INVISIBLE_MOVE * this.home.length();
    const isHome = isNear && target.length() === 0;
    // The camera counts from the center.
    const shift = this.center.clone().sub(centerOf(layout));
    // This also sets how far the camera can go, and what to go back to.
    this.frameLayout(layout);
    if (isHome) return;
    controls.target.copy(target.add(shift));
    camera.position.copy(position.add(shift));
    controls.update();
  }

  /** How far the camera has to be from the center of a box to see all of it, in this direction. */
  private distanceToSee(min: number[], max: number[], direction = HOME_DIRECTION): number {
    const right = this.camera.up.clone().cross(direction).normalize();
    const up = direction.clone().cross(right);
    const slopeY = Math.tan((this.camera.fov * Math.PI) / 360);
    const slopeX = slopeY * this.camera.aspect;
    let distance = 0;
    for (let i = 0; i < 8; i++) {
      const [x, y, z] = max.map((v, axis) => ((i >> axis) & 1 ? 0.5 : -0.5) * (v - min[axis]));
      const corner = new Vector3(x, y, z);
      const across = Math.max(
        Math.abs(corner.dot(right)) / slopeX,
        Math.abs(corner.dot(up)) / slopeY,
      );
      distance = Math.max(distance, corner.dot(direction) + across);
    }
    return distance;
  }

  /** Finds out what nets there are and what they are called. `named` ends once all names are there. */
  private async findNets(finder: ShapeFinder, named: Promise<void>): Promise<void> {
    const isOutdated = () => this.stopped || this.finder !== finder;
    this.updateSearched(0);
    const search = finder.searchNets();
    const onFound = (share: number) => {
      if (!isOutdated()) this.updateSearched(share);
    };
    // This doesn't need any names.
    const connected = this.connectNets(search, onFound, isOutdated);
    const readNames = async () => {
      try {
        await named;
      } catch (error) {
        if (!isOutdated()) console.error("The names of nets and instances are missing.", error);
      }
      if (isOutdated()) return;
      const { names } = finder.layout;
      if (!names) return;
      this.nameBytes = nameBuffers(names).reduce((sum, { byteLength }) => sum + byteLength, 0);
      this.updateStats();
      finder.takeNames();
      this.updateFound(finder, "names");
    };
    try {
      await Promise.all([connected, readNames()]);
    } catch (error) {
      // Everything else works without them.
      if (!isOutdated()) this.updateSearched(null);
      console.error("Large nets like supplies can't be highlighted.", error);
      return;
    }
    // Until this is done, large nets can't be highlighted.
    const found = await this.run(finder.finishNets(search, onFound), isOutdated);
    if (!found) return;
    this.updateSearched(null);
    this.raytracer.takeNets(found.value);
    this.updateFound(finder, "nets");
  }

  /** Finds what is connected in each tile, in workers if that takes long. */
  private async connectNets(
    search: NetSearch,
    onFound: (share: number) => void,
    isOutdated: () => boolean,
  ): Promise<void> {
    if (search.cost > LARGE_SEARCH) await connectTiles(search, onFound, isOutdated);
    else await this.run(search.connect(onFound), isOutdated);
  }

  /** Does something step by step while there are images. Returns null if nobody needs it anymore. */
  private async run<T>(
    steps: Generator<void, T>,
    isOutdated: () => boolean,
  ): Promise<{ value: T } | null> {
    for (;;) {
      const isDrawing = this.frame !== 0;
      if (isDrawing) await new Promise((resolve) => requestAnimationFrame(resolve));
      else if (this.raytracer.hasImage) await nextTask();
      else await new Promise((resolve) => setTimeout(resolve));
      if (this.stopped || isOutdated()) return null;
      if (!this.raytracer.hasImage) continue;
      const end = performance.now() + (isDrawing ? SEARCH_TIME.drawing : SEARCH_TIME.resting);
      while (performance.now() < end) {
        const { done, value } = steps.next();
        if (done) return { value };
      }
    }
  }
  /** Now there can be more to tell and to highlight. */
  private updateFound(finder: ShapeFinder, isNew: "names" | "nets" | "limit"): void {
    this.forgetHovered();
    const { barred } = this.handling;
    if (barred.length > 0) this.handle({ barred: barred.map((own) => finder.update(own, isNew)) });
    if (this.selection.length === 0) this.highlight();
    else {
      const updated = this.selection.map((shape) => finder.update(shape, isNew));
      // Several shapes can turn out to be on the same large net.
      this.select(
        updated.filter(
          (shape, i) => !updated.slice(0, i).some((other) => isSameGroup(shape, other)),
        ),
      );
    }
    this.followMouse();
  }
  /** Selects what the user sees there. Or adds it to the selection, or removes it if it was selected. */
  private readonly selectAt = (place: Place, isMore: boolean): void => {
    const { tool } = this.handling;
    if (!tool) return;
    this.tools.use();
    const found = this.findAt(place, tool);
    if (!found) return isMore ? undefined : this.select([]);
    if (isMore && this.selection.some((shape) => isSameGroup(shape, found))) {
      // It would still be highlighted otherwise, as if nothing had happened.
      this.removed = found;
      this.forgetHovered();
    }
    this.pick(found, isMore);
  };
  /** Has to be called before `highlight` if the mouse shouldn't point at anything for now. */
  private forgetHovered(): void {
    this.netSearch = null;
    this.hovered = null;
  }

  /** Highlights what the mouse points at, unless the camera moves. That is up to `render`. */
  private readonly followMouse = (): void => {
    if (!this.isHoverOld) this.findHovered();
  };

  private findHovered(): void {
    const { finder, hover, netSearch } = this;
    const { tool } = this.handling;
    if (this.stopped || hover.isPressed) return;
    // A net comes a bit later than the shape.
    const from = hover.place && tool && this.findAt(hover.place, tool === "net" ? "shape" : tool);
    if (finder && from && tool === "net") {
      if (netSearch && isSameGroup(from, netSearch.from)) return;
      this.netSearch = { from, steps: finder.withNet(from) };
      this.followNet();
    } else {
      this.netSearch = null;
      this.pointAt(from);
    }
  }

  /** Follows the net for a moment, and goes on in the next frame. Only the shape lights up until then. */
  private readonly followNet = (): void => {
    cancelAnimationFrame(this.netSearchFrame);
    const { hover, isHoverOld, netSearch } = this;
    if (this.stopped || !netSearch) return;
    if (hover.isPressed || isHoverOld) {
      this.netSearch = null;
      return;
    }
    const end = performance.now() + FOLLOW_TIME;
    do {
      const { done, value } = netSearch.steps.next();
      if (done) return this.pointAt(value);
    } while (performance.now() < end);
    this.pointAt(netSearch.from);
    this.netSearchFrame = requestAnimationFrame(this.followNet);
  };

  /** Highlights what the mouse points at. */
  private pointAt(found: FoundShape | null): void {
    const { hovered, removed } = this;
    if (found && removed && isSameGroup(found, removed)) found = null;
    else this.removed = null;
    if (found && hovered ? isSameGroup(found, hovered) : found === hovered) return;
    this.hovered = found;
    this.highlight();
  }

  /** Finds what a tool selects at a place. Returns null if that is the background. */
  private findAt({ x: pageX, y: pageY }: Place, tool: Tool): FoundShape | null {
    const { finder, camera, pdk } = this;
    if (!finder || !pdk) return null;
    const { min, max, library } = finder.layout;
    const { left, top, width, height } = this.canvas.getBoundingClientRect();
    camera.updateMatrixWorld();
    const place = new Vector3(
      ((pageX - left) / width) * 2 - 1,
      1 - ((pageY - top) / height) * 2,
      0,
    );
    const direction = place.unproject(camera).sub(camera.position).normalize();
    // The camera counts from the center of the layout.
    const origin = camera.position
      .toArray()
      .map((nm, axis) => (nm + (min[axis] + max[axis]) / 2) / library.nmPerUnit);
    const line: SightLine = { origin: origin as Point, direction: direction.toArray() };
    return finder.findOn(line, this.hiddenOf(pdk), tool);
  }

  /** Outlines the shapes that are selected. */
  private outline(): void {
    const hidden = this.pdk ? this.hiddenOf(this.pdk) : NONE;
    const clicked = this.selection.filter(({ isReached }) => !isReached);
    this.raytracer.outline(clicked.filter(({ layer }) => !hidden.has(layer)));
  }

  /** Whether a selection makes everything else darker. If not, it is brighter itself. */
  private get isDark(): boolean {
    return this.handling.darkensRest && this.selection.length > 0;
  }

  /** What the mouse points at, unless that is selected already. */
  private get pointedAt(): FoundShape | null {
    const { hovered, selection } = this;
    return hovered && !selection.some((shape) => isSameGroup(shape, hovered)) ? hovered : null;
  }

  /** Highlights what is selected, and what a click would select. Does nothing if it already is. */
  private highlight(): void {
    const { selection, pointedAt } = this;
    clearTimeout(this.largeNetTimer);
    const opacity = this.isDark ? this.handling.restOpacity : null;
    if (this.raytracer.fadeOthers(opacity)) this.requestFrame();
    const numbersOf = (some: readonly FoundShape[]) =>
      some.flatMap(({ net }) => net?.number || []).sort((a, b) => a - b);
    const all = numbersOf(pointedAt ? [...selection, pointedAt] : selection);
    const { shownNets } = this.raytracer;
    const selected = numbersOf(selection);
    const first = all.filter((number) => selected.includes(number) || shownNets.includes(number));
    this.highlightNets(first);
    this.highlightBoxes();
    if (first.length < all.length) {
      this.largeNetTimer = setTimeout(() => this.highlightNets(all), LARGE_NET_DELAY);
    }
  }

  /** Highlights all that isn't too large for it, and of large nets the shape until rays find the rest. */
  private highlightBoxes(): void {
    const { selection, pointedAt, raytracer } = this;
    const { shownNets } = raytracer;
    const hidden = this.pdk ? this.hiddenOf(this.pdk) : NONE;
    const boxesOf = (shapes: readonly FoundShape[]): Boxes => ({
      shapes: shapes.filter(({ net }) => !net?.number || !shownNets.includes(net.number)),
      hidden,
    });
    const isSame = (a: Boxes, b: Boxes) =>
      a.shapes.length === b.shapes.length &&
      a.shapes.every((shape, i) => shape === b.shapes[i]) &&
      (a.hidden === b.hidden || a.shapes.length === 0);
    const pointed = pointedAt ? [pointedAt] : [];
    const kept = boxesOf(this.isDark ? selection : []);
    const brightened = boxesOf(this.isDark ? pointed : [...selection, ...pointed]);
    if (!isSame(kept, this.kept)) {
      this.kept = kept;
      if (raytracer.highlightBoxes(layersOf(kept))) this.requestFrame();
    }
    const opacity = this.isDark ? this.handling.restOpacity : null;
    const softened = { ...boxesOf(this.neighbors), opacity };
    const isSoftened = softened.shapes.length > 0 || this.softened.shapes.length > 0;
    const isSameSoftened =
      isSame(softened, this.softened) && (!isSoftened || opacity === this.softened.opacity);
    if (!isSame(brightened, this.brightened) || !isSameSoftened) {
      this.brightened = brightened;
      this.softened = softened;
      raytracer.brighten(layersOf(brightened), layersOf(softened));
    }
  }

  /** Highlights large nets, or none, once there are maps of them. */
  private highlightNets(numbers: number[]): void {
    const hidden = this.pdk ? this.hiddenOf(this.pdk) : NONE;
    // Asking again would start over with the maps.
    if (`${numbers}` === `${this.litNets.numbers}` && hidden === this.litNets.hidden) return;
    this.litNets = { numbers, hidden };
    this.raytracer.highlightNet(this.finder?.marksOf(numbers) ?? null).then(
      (hasChanged) => {
        if (!hasChanged || this.stopped) return;
        this.highlightBoxes();
        this.requestFrame();
      },
      (error: unknown) => {
        // Closing the viewport interrupts whatever the GPU is doing.
        if (!this.stopped) throw error;
      },
    );
  }

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    const { key } = event;
    if (key === "Escape") return this.select([]);
    const actions: Partial<Record<string, () => void>> = {
      d: () => this.toggleDarkening(),
      f: () => this.zoomToSelection(),
      r: () => this.resetView(),
      x: () => this.toggleConnected(),
      q: () => this.grow("drivers"),
      e: () => this.grow("loads"),
    };
    const act = isShortcut(event) && actions[key.toLowerCase()];
    if (!act) return;
    event.preventDefault();
    act();
  };

  private readonly requestFrame = (): void => {
    if (this.stopped || this.frame) return;
    this.canvas.ariaBusy = "true";
    this.frame = requestAnimationFrame(this.render);
  };

  /** Whether the camera has visibly moved since the current image was started. */
  private hasMoved(): boolean {
    const { position, quaternion } = this.camera;
    const moved =
      position.distanceTo(this.shownPosition) > INVISIBLE_MOVE * this.controls.getDistance() ||
      quaternion.angleTo(this.shownRotation) > INVISIBLE_MOVE;
    if (moved) {
      this.shownPosition.copy(position);
      this.shownRotation.copy(quaternion);
    }
    return moved;
  }

  /** `now` is null if this frame doesn't follow the one before. */
  private readonly render = (now: number | null): void => {
    this.frame = 0;
    if (!this.raytracer.isReady) {
      // There is nothing to show if the first layout can't be loaded.
      if (this.loadingRequest === null) this.canvas.ariaBusy = "false";
      return;
    }
    if (now !== null) this.zoom.step(now);
    // While damping is still settling, update() moves the camera a little further.
    this.controls.update();
    const isMoving = this.hasMoved();
    if (isMoving) {
      this.isHoverOld = true;
      // The mouse moves the camera now, so it doesn't point at anything.
      if (this.hovered && this.hover.isPressed) {
        this.forgetHovered();
        this.highlight();
      }
    } else if (this.isHoverOld) {
      this.isHoverOld = false;
      this.findHovered();
    }
    const mostSamples = this.isComplete ? REFINED_SAMPLES : PREVIEW_SAMPLES;
    if (!isMoving && this.raytracer.samples >= mostSamples) {
      // Even if the last image is finished, a new one is on its way.
      if (this.loadingRequest === null) this.canvas.ariaBusy = "false";
      this.history.pause();
      this.updateStats();
      return;
    }

    // While the camera rests, images follow the mouse, and it would get ahead of them. A canvas that has
    // just been resized is empty, so that can't wait.
    if (!isMoving && now !== null && this.raytracer.isBehind) {
      this.requestFrame();
      return;
    }

    const hasTiles = this.raytracer.loadTiles(this.camera, isMoving);
    if (!hasTiles && !isMoving && (this.raytracer.hasImage || this.isUpdate)) {
      // The next frame refines the image with shapes that are still missing. Until they are all
      // there, keep the image as it is. This also goes for the one with less of the same layout.
      this.requestFrame();
      return;
    }
    this.isUpdate = false;
    const start = performance.now();
    if (now === null) this.history.pause();
    else this.history.start(now);
    void this.raytracer.render(this.camera, isMoving).then((time) => {
      if (time) this.history.add(time);
    });
    // It is blurred where tiles are missing, so don't mix it with the next ones.
    if (!hasTiles && !isMoving) this.raytracer.restart();
    if (start - this.statsTime >= STATS_INTERVAL) this.updateStats();
    this.requestFrame();
  };

  private updateStats(): void {
    if (this.stopped) return;
    this.statsTime = performance.now();
    this.stats = this.collectStats();
    this.listeners.forEach((listener) => listener());
  }

  private collectStats(): Stats {
    const { canvas, history, raytracer } = this;
    return {
      ...{
        width: canvas.width,
        height: canvas.height,
        samples: raytracer.samples || 1 + OLD_FRAMES,
      },
      ...{ frameRate: history.rate, frames: history.frames, frameTime: history.average },
      ...{ gpuMemory: raytracer.memory, imageBytes: raytracer.imageBytes },
      pageBytes: pageMemoryInUse(),
      nameBytes: this.nameBytes,
    };
  }

  private readonly resize = (): void => {
    const { clientWidth, clientHeight } = this.container;
    if (this.stopped || !clientWidth || !clientHeight) return;
    const ratio = Math.min(window.devicePixelRatio, MAX_PIXEL_RATIO);
    this.raytracer.resize(Math.round(clientWidth * ratio), Math.round(clientHeight * ratio));
    this.camera.aspect = clientWidth / clientHeight;
    this.camera.updateProjectionMatrix();
    // Resizing clears the canvas, so draw now rather than flash an empty frame.
    cancelAnimationFrame(this.frame);
    this.render(null);
  };

  private stop(): void {
    this.stopped = true;
    clearTimeout(this.largeNetTimer);
    cancelAnimationFrame(this.frame);
    this.resizeObserver.disconnect();
  }
}

function designOf({ designs }: Pdk, name: string): Design | undefined {
  return designs.find((design) => design.name === name);
}

/** The URL or file of a design. Null for cells of the PDK. */
function sourceOf(pdk: Pdk, content: Content): string | File | null {
  if (content.kind === "file") return content.file;
  return content.kind === "design" ? (designOf(pdk, content.name)?.url ?? null) : null;
}

/** What a list of shapes covers on the layers that are visible. */
function layersOf({ shapes, hidden }: Boxes): LayerBoxes[] {
  return shapes
    .flatMap((shape) => [...groupOf(shape)])
    .filter(([layer]) => !hidden.has(layer))
    .map(([layer, boxes]) => ({ layer, boxes }));
}

function centerOf({ min, max }: Pick<Layout, "min" | "max">): Vector3 {
  return new Vector3(...min).add(new Vector3(...max)).multiplyScalar(0.5);
}

function tileCountOf({ loose, macros }: StoredLayout): number {
  const count = (layers: StoredTiles[]) =>
    new Set(layers.flatMap((tiles) => [...tiles.keys()])).size;
  return macros.reduce(
    (sum, { layers }) => sum + count(layers),
    count(loose.map(({ tiles }) => tiles)),
  );
}

/** The box around shapes with their nets or cells, in nm as in `Layout`. Most large nets go everywhere. */
function extentOf(shapes: readonly FoundShape[], finder: ShapeFinder): [min: Point, max: Point] {
  const { min, max, library } = finder.layout;
  const inMacros = shapes.flatMap(({ net }) =>
    net?.number ? [finder.extentOfNet(net.number)] : [],
  );
  if (inMacros.includes(null)) return [min, max];
  const { layers } = library.tech;
  const low: Point = [Infinity, Infinity, Infinity];
  const high: Point = [-Infinity, -Infinity, -Infinity];
  const boxesOf = shapes.flatMap((shape) => [...groupOf(shape)]);
  // How high they are doesn't matter much.
  for (const box of inMacros) boxesOf.push([shapes[0].layer, [box!]]);
  for (const [layer, boxes] of boxesOf) {
    const { bottom, thickness } = layers[layer];
    low[2] = Math.min(low[2], bottom);
    high[2] = Math.max(high[2], bottom + thickness);
    for (const box of boxes) {
      for (const axis of [0, 1]) {
        low[axis] = Math.min(low[axis], box[axis] * library.nmPerUnit);
        high[axis] = Math.max(high[axis], box[axis + 2] * library.nmPerUnit);
      }
    }
  }
  return [low, high];
}

/** Goes on after what the page has to do first, like handling input. Timers would wait for 4 ms more. */
function nextTask(): Promise<void> {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      resolve();
    };
    port2.postMessage(null);
  });
}
