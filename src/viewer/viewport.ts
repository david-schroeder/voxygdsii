import { PerspectiveCamera, Quaternion, Vector3 } from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";

import type { Pdk } from "@/pdk";

import { loadCellLibrary } from "./cell-library";
import { packRows, randomRows, type CellRows } from "./cell-rows";
import { acquireGpu, type Gpu } from "./gpu";
import { Raytracer } from "./raytracer";

const MAX_PIXEL_RATIO = 2;
/** Size of the demo block of random cells. */
const DEMO_ROWS = 2000;
const DEMO_CELLS_PER_ROW = 3000;
/** Frames that take longer than this many ms are not smoothed while the camera moves. */
const SMOOTH_BUDGET = 12;
/** How long the camera has to rest before it counts as still, in ms. */
const STILL_AFTER = 150;
/** Camera movement per frame that is too small to see: about a seventh of a pixel, in radians. */
const INVISIBLE_MOVE = 1e-4;
/** The camera starts at most this many row heights away, to show cells and not a flat sheet. */
const START_ROWS = 40;
/** Where the camera starts, as seen from the center of the cells. */
const HOME_DIRECTION = new Vector3(2.4, -3.2, 2.2).normalize();

/** What the viewport is showing. */
export interface View {
  pdk: Pdk;
  /** The single cell that is shown, or null for the demo block. */
  cellName: string | null;
  rows: CellRows;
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
  private readonly camera = new PerspectiveCamera(45);
  private readonly controls: OrbitControls;
  private readonly resizeObserver: ResizeObserver;
  private latestRequest = 0;
  private frame = 0;
  private refineTimer = 0;
  private lastMove = -Infinity;
  private readonly lastPosition = new Vector3();
  private readonly lastRotation = new Quaternion();
  /** How long a smoothed frame takes, in ms. A new scene counts as fast until it proves slow. */
  private smoothFrameTime = 0;
  private stopped = false;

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
    container.append(this.canvas);

    // OrbitControls reads `up` when constructed, so it has to be set first.
    this.camera.up.set(0, 0, 1);
    this.controls = new OrbitControls(this.camera, this.canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.15;
    this.controls.zoomToCursor = true;
    this.controls.cursorStyle = "grab";
    this.controls.listenToKeyEvents(this.canvas);
    this.controls.addEventListener("change", this.requestRender);

    this.resizeObserver = new ResizeObserver(this.resize);
    this.resizeObserver.observe(container);
  }

  get gpuName(): string {
    return this.gpu.name;
  }

  /**
   * Shows a standard cell, or a block of random ones if `cellName` is null. Returns null
   * if the viewport was closed or asked for something else in the meantime.
   */
  async show(pdk: Pdk, cellName: string | null): Promise<View | null> {
    const request = ++this.latestRequest;
    const library = await loadCellLibrary(pdk);
    if (this.stopped || this.latestRequest !== request) return null;
    const rows = cellName
      ? packRows(library, [[{ name: cellName, site: 0 }]])
      : randomRows(library, DEMO_ROWS, DEMO_CELLS_PER_ROW);
    this.raytracer.setRows(rows);
    this.frameRows(rows);
    // Jumping to another scene is not motion, so its first frame is smoothed.
    this.hasMoved();
    this.lastMove = -Infinity;
    this.smoothFrameTime = 0;
    this.requestRender();
    return { pdk, cellName, rows };
  }

  /** Schedules a redraw. Calls within the same frame are merged. */
  readonly requestRender = (): void => {
    if (this.stopped || this.frame) return;
    this.frame = requestAnimationFrame(this.render);
  };

  resetView(): void {
    this.controls.reset();
  }

  dispose(): void {
    this.stop();
    this.controls.dispose();
    this.canvas.remove();
    // This also frees everything that was created on the device.
    this.gpu.device.destroy();
  }

  /** Points the camera at the cells, from far enough to see all of them if possible. */
  private frameRows({ library, cellCount, min, max }: CellRows): void {
    const size = new Vector3(...min).distanceTo(new Vector3(...max));
    const fullView = this.distanceToSee(min, max) * 1.15;
    const rowHeight = library.tech.site.height;
    // Move over a block as over a map. Zooming would pass through it otherwise, because
    // the point that the camera turns around can be far from what is under the cursor.
    const isBlock = cellCount > 1;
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
  }

  /** How far the camera has to be from the center of a box to see all of it. */
  private distanceToSee(min: number[], max: number[]): number {
    const right = this.camera.up.clone().cross(HOME_DIRECTION).normalize();
    const up = HOME_DIRECTION.clone().cross(right);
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
      distance = Math.max(distance, corner.dot(HOME_DIRECTION) + across);
    }
    return distance;
  }

  /** Whether the camera has visibly moved since the last call. */
  private hasMoved(): boolean {
    const { position, quaternion } = this.camera;
    const moved =
      position.distanceTo(this.lastPosition) > INVISIBLE_MOVE * this.controls.getDistance() ||
      quaternion.angleTo(this.lastRotation) > INVISIBLE_MOVE;
    this.lastPosition.copy(position);
    this.lastRotation.copy(quaternion);
    return moved;
  }

  private readonly render = (): void => {
    this.frame = 0;
    // While damping is still settling, update() fires "change", which queues
    // the next frame. Once the camera stops moving, so does the loop.
    this.controls.update();

    // Smoothing can be too slow for fluid motion. If so, it waits until the camera rests.
    const start = performance.now();
    if (this.hasMoved()) this.lastMove = start;
    const still = start - this.lastMove >= STILL_AFTER;
    const smooth = still || this.smoothFrameTime <= SMOOTH_BUDGET;
    this.raytracer.render(this.camera, smooth);
    clearTimeout(this.refineTimer);
    if (smooth) {
      void this.gpu.device.queue.onSubmittedWorkDone().then(() => {
        // Single frames take longer than frames in motion: the GPU has to wake up, and the
        // first one also uploads the scene. So they can't show that smoothing is slow.
        const time = performance.now() - start;
        this.smoothFrameTime = still ? Math.min(time, this.smoothFrameTime) : time;
      });
    } else {
      this.refineTimer = window.setTimeout(this.requestRender, STILL_AFTER);
    }
  };

  private readonly resize = (): void => {
    const { clientWidth, clientHeight } = this.container;
    if (this.stopped || !clientWidth || !clientHeight) return;
    const ratio = Math.min(window.devicePixelRatio, MAX_PIXEL_RATIO);
    this.raytracer.resize(Math.round(clientWidth * ratio), Math.round(clientHeight * ratio));
    this.camera.aspect = clientWidth / clientHeight;
    this.camera.updateProjectionMatrix();
    // Resizing clears the canvas, so draw now rather than flash an empty frame.
    this.render();
  };

  private stop(): void {
    this.stopped = true;
    cancelAnimationFrame(this.frame);
    clearTimeout(this.refineTimer);
    this.resizeObserver.disconnect();
  }
}
