import type { Page } from "@playwright/test";

declare global {
  interface Window {
    /** Reads the last frame the app drew. Set by `captureFrames`. */
    readFrame(): Promise<ImageData>;
  }
}

/**
 * Flags that give Chromium on Linux a hardware WebGPU adapter. Leave one out and
 * you get no adapter, or SwiftShader, which renders on the CPU.
 */
export const GPU_FLAGS =
  process.platform === "linux"
    ? ["--enable-unsafe-webgpu", "--enable-features=Vulkan", "--use-angle=vulkan"]
    : [];

/**
 * In headless Chromium with those flags, the first adapter request after launch
 * resets the browser's GPU process and returns null. Later requests are fine, so
 * get it over with. Headed browsers don't do this.
 */
export async function warmUpGpu(page: Page) {
  // The browser asks for this because the page below names no icon. The error would show up at any time.
  await page.route("**/favicon.ico", (route) => route.fulfill({ status: 204 }));
  // Any same-origin URL without a viewport works; WebGPU needs a secure context.
  await page.goto("/icon.svg");
  await page.waitForFunction(async () => (await navigator.gpu.requestAdapter()) !== null);
}

/**
 * Makes the page draw its frames into a texture that `window.readFrame` can read.
 *
 * Headless Chromium renders WebGPU but may never present the canvas, which leaves
 * it blank in screenshots. Call this before navigating.
 */
export async function captureFrames(page: Page) {
  await page.addInitScript(() => {
    const { configure } = GPUCanvasContext.prototype;
    let config: GPUCanvasConfiguration;
    let frame: GPUTexture | undefined;

    GPUCanvasContext.prototype.configure = function (options) {
      config = options;
      return configure.call(this, options);
    };
    GPUCanvasContext.prototype.getCurrentTexture = function () {
      const { width, height } = this.canvas;
      if (frame?.width !== width || frame.height !== height) {
        frame = config.device.createTexture({
          size: [width, height],
          format: config.format,
          usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
        });
      }
      return frame;
    };

    window.readFrame = async () => {
      if (!frame) throw new Error("The app has not drawn a frame yet");
      const { device } = config;
      const { width, height } = frame;
      const bytesPerRow = Math.ceil((width * 4) / 256) * 256;
      const buffer = device.createBuffer({
        size: bytesPerRow * height,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });
      const encoder = device.createCommandEncoder();
      encoder.copyTextureToBuffer({ texture: frame }, { buffer, bytesPerRow }, [width, height]);
      device.queue.submit([encoder.finish()]);
      await buffer.mapAsync(GPUMapMode.READ);

      const source = new Uint8Array(buffer.getMappedRange());
      const image = new ImageData(width, height);
      for (let y = 0; y < height; y++) {
        const start = y * bytesPerRow;
        image.data.set(source.subarray(start, start + width * 4), y * width * 4);
      }
      buffer.destroy();
      if (config.format.startsWith("bgra")) {
        for (let i = 0; i < image.data.length; i += 4) {
          const blue = image.data[i];
          image.data[i] = image.data[i + 2];
          image.data[i + 2] = blue;
        }
      }
      return image;
    };
  });
}

/** Paints the last frame over the blank canvas so that it shows up in screenshots. */
export async function showCapturedFrame(page: Page) {
  await page.evaluate(async () => {
    const image = await window.readFrame();
    const overlay = document.createElement("canvas");
    overlay.width = image.width;
    overlay.height = image.height;
    overlay.style.cssText = "position: absolute; inset: 0; width: 100%; pointer-events: none";
    overlay.getContext("2d")!.putImageData(image, 0, 0);
    document.querySelector("canvas")!.after(overlay);
  });
}
