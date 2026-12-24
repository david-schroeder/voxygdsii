import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import {
  BoxGeometry,
  Color,
  DirectionalLight,
  HemisphereLight,
  Mesh,
  MeshStandardNodeMaterial,
  PerspectiveCamera,
  Scene,
  WebGPURenderer,
} from "three/webgpu";

import { acquireGpu, type Gpu, type GpuInfo } from "./gpu";

const MAX_PIXEL_RATIO = 2;

/**
 * The 3D view. Owns its canvas, GPU device, scene and camera, and knows nothing
 * about React.
 *
 * The world is Z-up: layouts lie in the XY plane and layers stack along +Z.
 * Frames are drawn on demand, so an idle view costs no GPU time. Call
 * `requestRender()` after changing anything visible.
 */
export class Viewport {
  readonly gpu: GpuInfo;

  private readonly scene = new Scene();
  private readonly camera = new PerspectiveCamera(45, 1, 0.01, 1000);
  private readonly controls: OrbitControls;
  private readonly resizeObserver: ResizeObserver;
  private frame = 0;
  private stopped = false;

  /** Creates a viewport that fills `container`. */
  static async create(
    container: HTMLElement,
    onDeviceLost: (message: string) => void,
  ): Promise<Viewport> {
    // Each viewport gets a new canvas because a canvas is tied to its first
    // context type for life, and a released WebGL context cannot be revived.
    const canvas = document.createElement("canvas");
    canvas.tabIndex = 0;
    canvas.setAttribute("aria-label", "3D viewport");

    const gpu = await acquireGpu(canvas);
    const renderer = new WebGPURenderer({
      canvas,
      antialias: true,
      ...("device" in gpu ? { device: gpu.device } : { context: gpu.context, forceWebGL: true }),
    });
    try {
      await renderer.init();
    } catch (error) {
      gpu.release();
      throw error;
    }
    return new Viewport(container, canvas, renderer, gpu, onDeviceLost);
  }

  private constructor(
    private readonly container: HTMLElement,
    private readonly canvas: HTMLCanvasElement,
    private readonly renderer: WebGPURenderer,
    private readonly gpuHandle: Gpu,
    onDeviceLost: (message: string) => void,
  ) {
    this.gpu = gpuHandle.info;
    container.append(canvas);

    renderer.onDeviceLost = ({ message }) => {
      this.stop();
      onDeviceLost(message ?? "Unknown reason");
    };

    this.scene.background = new Color(0x0e1116);
    this.addContent();

    // OrbitControls reads `up` when constructed, so it has to be set first.
    this.camera.up.set(0, 0, 1);
    this.camera.position.set(2.4, -3.2, 2.2);
    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.15;
    this.controls.zoomToCursor = true;
    this.controls.minDistance = 0.05;
    this.controls.maxDistance = 200;
    this.controls.cursorStyle = "grab";
    this.controls.listenToKeyEvents(canvas);
    this.controls.addEventListener("change", this.requestRender);

    this.resizeObserver = new ResizeObserver(this.resize);
    this.resizeObserver.observe(container);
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
    this.scene.traverse((object) => {
      if (object instanceof Mesh) {
        object.geometry.dispose();
        object.material.dispose();
      }
    });
    void this.renderer.dispose().finally(this.gpuHandle.release);
  }

  private addContent(): void {
    const cube = new Mesh(
      new BoxGeometry(1, 1, 1),
      new MeshStandardNodeMaterial({ color: 0x4f9cf9, roughness: 0.55 }),
    );
    const sun = new DirectionalLight(0xffffff, 2.5);
    sun.position.set(2, -4, 6);
    this.scene.add(cube, sun, new HemisphereLight(0xffffff, 0x30363d, 1.2));
  }

  private readonly render = (): void => {
    this.frame = 0;
    // While damping is still settling, update() fires "change", which queues
    // the next frame. Once the camera stops moving, so does the loop.
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
  };

  private readonly resize = (): void => {
    const { clientWidth, clientHeight } = this.container;
    if (this.stopped || !clientWidth || !clientHeight) return;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, MAX_PIXEL_RATIO));
    this.renderer.setSize(clientWidth, clientHeight);
    this.camera.aspect = clientWidth / clientHeight;
    this.camera.updateProjectionMatrix();
    // Resizing clears the canvas, so draw now rather than flash an empty frame.
    this.render();
  };

  private stop(): void {
    this.stopped = true;
    cancelAnimationFrame(this.frame);
    this.resizeObserver.disconnect();
  }
}
