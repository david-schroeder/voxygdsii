/**
 * Flags that give headless Chromium on Linux a hardware WebGPU adapter. Leave one
 * out and you get no adapter, or SwiftShader, which renders on the CPU.
 */
export const GPU_FLAGS =
  process.platform === "linux"
    ? ["--enable-unsafe-webgpu", "--enable-features=Vulkan", "--use-angle=vulkan"]
    : [];

/**
 * With those flags, the first GPU use after launch resets the browser's GPU
 * process: the adapter comes back null, or the WebGL context is lost. Later uses
 * are fine, so get it over with. Headed browsers don't do this.
 *
 * @param {import("@playwright/test").Page} page
 */
export async function warmUpGpu(page) {
  // Any same-origin URL without a viewport works; WebGPU needs a secure context.
  await page.goto("/icon.svg");
  await page.waitForFunction(async () => (await navigator.gpu.requestAdapter()) !== null);
}
