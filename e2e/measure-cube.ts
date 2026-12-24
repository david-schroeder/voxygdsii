import type { Page } from "@playwright/test";

declare global {
  interface Window {
    /** The app's last WebGPU frame. Only set by `captureWebGpuFrames`. */
    webGpuFrame?: { device: GPUDevice; texture: GPUTexture };
  }
}

/**
 * Makes the page draw its WebGPU frames into a texture that tests can read.
 *
 * Headless Chromium renders WebGPU but may never present the canvas, which leaves
 * it blank in screenshots. Call this before navigating.
 */
export async function captureWebGpuFrames(page: Page) {
  await page.addInitScript(() => {
    const { configure } = GPUCanvasContext.prototype;
    let config: GPUCanvasConfiguration;
    GPUCanvasContext.prototype.configure = function (options) {
      config = options;
      return configure.call(this, options);
    };
    GPUCanvasContext.prototype.getCurrentTexture = function () {
      const { device, format } = config;
      const { width, height } = this.canvas;
      let texture = window.webGpuFrame?.texture;
      if (texture?.width !== width || texture.height !== height) {
        texture = device.createTexture({
          size: [width, height],
          format,
          usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
        });
      }
      window.webGpuFrame = { device, texture };
      return texture;
    };
  });
}

/** Finds the cube on screen by looking for pixels that differ from the background. */
export async function measureCube(page: Page) {
  // The clip leaves out the status bar at the bottom.
  const clip = { x: 0, y: 0, width: 1000, height: 640 };
  const png = (await page.screenshot({ clip })).toString("base64");

  return page.evaluate(
    async ({ png, clip: { width, height } }) => {
      async function readWebGpuFrame({ device, texture }: NonNullable<Window["webGpuFrame"]>) {
        const bytesPerRow = Math.ceil((width * 4) / 256) * 256;
        const buffer = device.createBuffer({
          size: bytesPerRow * height,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
        });
        const encoder = device.createCommandEncoder();
        encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow }, [width, height]);
        device.queue.submit([encoder.finish()]);
        await buffer.mapAsync(GPUMapMode.READ);
        return { data: new Uint8Array(buffer.getMappedRange()), bytesPerRow };
      }

      async function readScreenshot() {
        const blob = await (await fetch(`data:image/png;base64,${png}`)).blob();
        const context = new OffscreenCanvas(width, height).getContext("2d")!;
        context.drawImage(await createImageBitmap(blob), 0, 0);
        return { data: context.getImageData(0, 0, width, height).data, bytesPerRow: width * 4 };
      }

      const { data, bytesPerRow } = window.webGpuFrame
        ? await readWebGpuFrame(window.webGpuFrame)
        : await readScreenshot();

      let area = 0;
      let left = Infinity;
      let right = -Infinity;
      let top = Infinity;
      let bottom = -Infinity;
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const i = y * bytesPerRow + x * 4;
          // The top left corner is always background.
          const difference =
            Math.abs(data[i] - data[0]) +
            Math.abs(data[i + 1] - data[1]) +
            Math.abs(data[i + 2] - data[2]);
          if (difference < 30) continue;
          area++;
          left = Math.min(left, x);
          right = Math.max(right, x);
          top = Math.min(top, y);
          bottom = Math.max(bottom, y);
        }
      }
      return { area, x: (left + right) / 2, y: (top + bottom) / 2 };
    },
    { png, clip },
  );
}
