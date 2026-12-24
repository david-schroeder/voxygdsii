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

3. Check behaviour:

   ```bash
   BASE_URL=http://localhost:3000 npm run test:e2e
   ```

If the browser is missing, run `npx playwright install chromium`.

## Gotchas

- **The canvas is blank in plain headless screenshots.** Chromium renders WebGPU but may never
  present it. The script and the tests read frames from GPU memory instead (`captureFrames` in
  `e2e/gpu.ts`). A blank canvas in your own screenshot is not evidence of a bug.
- **The first GPU use in headless Chromium fails** when the Vulkan flags are on. Call `warmUpGpu`
  from `e2e/gpu.ts` before loading the app.
- **An error about WebGPU usually means missing flags.** The user's everyday browser may not offer
  WebGPU. See "Opening the viewer" in the README.
- **Stay headless.** A headed window opens on the user's desktop and reacts to their mouse.
