---
name: run-viewer
description: Launch the voxy_gds viewer and check or screenshot the 3D viewport in a GPU-backed headless browser. Use after changing anything under src/viewer or src/components, or when asked to run, view or screenshot the app.
---

# Run the viewer

1. Start `npm run dev` in the background, unless http://localhost:3000 already responds.
2. Take a screenshot, then open the PNG with the Read tool:

   ```bash
   node .claude/skills/run-viewer/screenshot.mjs <output.png> [url]
   ```

3. Check behaviour on both backends:

   ```bash
   BASE_URL=http://localhost:3000 npm run test:e2e
   ```

If the browser is missing, run `npx playwright install chromium`.

## Gotchas

- **WebGPU is blank in headless screenshots.** Chromium renders the frame but may never present it.
  The script therefore uses WebGL2, and the tests read WebGPU frames from GPU memory
  (`e2e/measure-cube.ts`). A blank WebGPU screenshot is not evidence of a bug.
- **The first GPU use in headless Chromium fails** when the Vulkan flags are on. Call `warmUpGpu`
  from `e2e/gpu-flags.mjs` before loading the app.
- **Check which GPU you got.** The status bar names the backend and GPU. SwiftShader or llvmpipe
  means CPU rendering, so ignore any performance numbers.
- **Stay headless.** A headed window opens on the user's desktop and reacts to their mouse.
