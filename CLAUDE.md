@AGENTS.md

# voxy_gds

A web-based 3D GDSII renderer for very large designs. So far it is a scaffold: the root page shows a
viewport with a placeholder cube, and nothing loads GDSII yet.

## Commands

- `npm run dev`: dev server on http://localhost:3000
- `npm run check`: formatting, lint and types. Run it before committing.
- `npm run test:e2e`: browser tests on WebGPU and WebGL2, against a production build on port 3100
- `BASE_URL=http://localhost:3000 npm run test:e2e`: the same tests against a running dev server
- `npm run format`: apply Prettier

To launch the app and look at it, use the `run-viewer` skill.

## Layout

- `src/viewer/`: the renderer. Plain TypeScript, no React.
  - `gpu.ts` picks the GPU and backend.
  - `viewport.ts` owns the canvas, scene, camera, controls and frame loop.
- `src/components/viewer.tsx`: mounts a `Viewport` and shows its status
- `e2e/`: Playwright tests

## Rendering rules

- **Keep per-frame and per-shape work out of React.** React mounts the viewport and draws the UI
  around it. Scene state lives in `src/viewer/`.
- **Both backends have to work.** WebGPU is the main target, but many Linux browsers only offer
  hardware WebGL2. Write shaders in TSL, which three.js compiles for both, not in raw WGSL or GLSL.
  Import from `three/webgpu` and `three/tsl`, not `three`.
- **Leave GPU selection to `acquireGpu`.** three.js on its own accepts software WebGPU adapters and
  drops the discrete GPU hint on WebGL2.
- **Draw on demand.** Call `requestRender()` after a visible change. Don't add a permanent loop.
- **The world is Z-up.** Layouts lie in the XY plane and layers stack along +Z.
- **Free what you allocate.** Geometries, materials and textures need `dispose()`.

## TypeScript

Stay on a version `eslint-config-next` supports. As of 16.5 that means below 6.1, so not 7.
