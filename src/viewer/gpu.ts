export interface Gpu {
  device: GPUDevice;
  /** The GPU's name, for display and diagnostics. */
  name: string;
}

const LINUX_HINT = "On Linux, see “Opening the viewer” in the README.";

/**
 * Gets a WebGPU device on real hardware, or throws an error meant for the user.
 *
 * We do this ourselves instead of letting three.js do it because three.js
 * accepts software adapters and falls back to WebGL2, and the viewer is not
 * usable on either.
 */
export async function acquireGpu(): Promise<Gpu> {
  if (!window.isSecureContext) {
    throw new Error("WebGPU needs a secure page. Open the viewer through localhost or HTTPS.");
  }
  if (!navigator.gpu) {
    throw new Error(`This browser does not support WebGPU. ${LINUX_HINT}`);
  }

  // `high-performance` is how a page asks for the discrete GPU. It is a hint;
  // browser and OS settings can override it.
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
  if (!adapter) {
    throw new Error(`This browser has WebGPU, but no GPU it can use. ${LINUX_HINT}`);
  }
  if (adapter.info.isFallbackAdapter) {
    throw new Error(`This browser only offers WebGPU on the CPU, which is too slow. ${LINUX_HINT}`);
  }

  const device = await adapter.requestDevice({
    requiredFeatures: [...adapter.features] as GPUFeatureName[],
    // The defaults (256 MiB buffers, 128 MiB bindings) are too small for large
    // layouts, so ask for everything the adapter has.
    requiredLimits: {
      maxBufferSize: adapter.limits.maxBufferSize,
      maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize,
    },
  });

  const { vendor, architecture, description } = adapter.info;
  return { device, name: description || `${vendor} ${architecture}`.trim() || "Unknown GPU" };
}
