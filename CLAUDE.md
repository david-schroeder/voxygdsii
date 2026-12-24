@AGENTS.md

# voxy_gds

A web-based 3D GDSII renderer for very large designs. The plan is a raytracer built on WebGPU compute
shaders. So far it is a scaffold: the root page shows a viewport with a placeholder cube, and nothing
loads GDSII yet.

## Commands

- `npm run dev`: dev server on http://localhost:3000
- `npm run check`: formatting, lint and types. Run it before committing.
- `npm run test:e2e`: browser tests against a production build on port 3100
- `BASE_URL=http://localhost:3000 npm run test:e2e`: the same tests against a running dev server
- `npm run format`: apply Prettier

To launch the app and look at it, use the `run-viewer` skill.

## Layout

- `src/viewer/`: the renderer. Plain TypeScript, no React.
  - `gpu.ts` gets the WebGPU device.
  - `viewport.ts` owns the canvas, scene, camera, controls and frame loop.
- `src/components/viewer.tsx`: mounts a `Viewport` and shows its status
- `e2e/`: Playwright tests

## Rendering rules

- **Keep per-frame and per-shape work out of React.** React mounts the viewport and draws the UI
  around it. Scene state lives in `src/viewer/`.
- **WebGPU on real hardware only.** There is no WebGL2 or software fallback. When a browser can't
  provide it, `acquireGpu` throws an error that tells the user why. three.js would quietly fall back
  to WebGL2 on its own, so always pass it our device.
- **Import three.js from `three/webgpu` and `three/tsl`**, not `three`.
- **Draw on demand.** Call `requestRender()` after a visible change. Don't add a permanent loop.
- **The world is Z-up.** Layouts lie in the XY plane and layers stack along +Z.
- **Free what you allocate.** Geometries, materials and textures need `dispose()`.

## TypeScript

Stay on a version `eslint-config-next` supports. As of 16.5 that means below 6.1, so not 7.
