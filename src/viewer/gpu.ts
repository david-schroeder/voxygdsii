/** The GPU the viewport ended up on, for display and diagnostics. */
export interface GpuInfo {
  backend: "webgpu" | "webgl2";
  name: string;
  /** True when the browser is rasterizing on the CPU (SwiftShader, llvmpipe, ...). */
  software: boolean;
}

export type Gpu = { info: GpuInfo; release: () => void } & (
  { device: GPUDevice } | { context: WebGL2RenderingContext }
);

const SOFTWARE_RENDERER = /swiftshader|llvmpipe|softpipe|microsoft basic render/i;

/**
 * Picks the fastest GPU path available for `canvas`: WebGPU on real hardware,
 * otherwise WebGL2.
 *
 * We do this ourselves instead of letting three.js choose because three.js
 * accepts software WebGPU adapters even when WebGL2 is hardware accelerated,
 * and it drops the high-performance hint on its WebGL2 path.
 */
export async function acquireGpu(canvas: HTMLCanvasElement): Promise<Gpu> {
  return (await acquireWebGpu()) ?? acquireWebGl2(canvas);
}

async function acquireWebGpu(): Promise<Gpu | null> {
  try {
    // `high-performance` is how a page asks for the discrete GPU. It is a hint;
    // browser and OS settings can override it.
    const adapter = await navigator.gpu?.requestAdapter({
      powerPreference: "high-performance",
    });
    if (!adapter || adapter.info.isFallbackAdapter) return null;

    const device = await adapter.requestDevice({
      requiredFeatures: [...adapter.features] as GPUFeatureName[],
      // The defaults (256 MiB buffers, 128 MiB bindings) are too small for
      // large layouts, so ask for everything the adapter has.
      requiredLimits: {
        maxBufferSize: adapter.limits.maxBufferSize,
        maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize,
      },
    });

    const { vendor, architecture, description } = adapter.info;
    return {
      device,
      info: {
        backend: "webgpu",
        name: description || `${vendor} ${architecture}`.trim() || "Unknown GPU",
        software: false,
      },
      release: () => device.destroy(),
    };
  } catch (error) {
    console.warn("WebGPU is unavailable, falling back to WebGL2.", error);
    return null;
  }
}

function acquireWebGl2(canvas: HTMLCanvasElement): Gpu {
  const context = canvas.getContext("webgl2", {
    alpha: true,
    antialias: true,
    depth: true,
    stencil: false,
    powerPreference: "high-performance",
  });
  if (!context) {
    throw new Error(
      "Neither WebGPU nor WebGL2 is available. Check that hardware acceleration is enabled in your browser.",
    );
  }

  const debugInfo = context.getExtension("WEBGL_debug_renderer_info");
  const name = String(
    context.getParameter(debugInfo ? debugInfo.UNMASKED_RENDERER_WEBGL : context.RENDERER),
  );
  return {
    context,
    info: { backend: "webgl2", name, software: SOFTWARE_RENDERER.test(name) },
    release: () => context.getExtension("WEBGL_lose_context")?.loseContext(),
  };
}
