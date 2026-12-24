@AGENTS.md

# voxy_gds

A web-based 3D GDSII renderer for very large designs: a raytracer built on WebGPU compute shaders. So
far it shows standard cells from the bundled PDKs: a demo block of six million, or a single cell.
Opening your own GDSII files is not implemented yet.

## Commands

- `npm run dev`: dev server on http://localhost:3000
- `npm run check`: formatting, lint, types and unit tests. Run it before committing.
- `npm test`: unit tests only
- `npm run test:e2e`: browser tests against a production build on port 3100
- `BASE_URL=http://localhost:3000 npm run test:e2e`: the same tests against a running dev server
- `npm run format`: apply Prettier

To launch the app and look at it, use the `run-viewer` skill.

## Layout

- `src/viewer/`: the renderer. Plain TypeScript, no React.
  - `gpu.ts` gets the WebGPU device.
  - `viewport.ts` owns the canvas, camera, controls and frame loop.
  - `cell-library.ts` loads a PDK's standard cells once and packs them for the GPU.
  - `cell-rows.ts` packs rows of placed cells. A single cell is one row with one cell.
  - `raytracer.ts` uploads the packed cells and runs the passes. `raytracer.wgsl.ts` has the shaders.
- `src/gds/`: GDSII parser, and splitting polygons into rectangles
- `src/pdk/`: one tech file per PDK (layer heights and colors) and their validator
- `public/pdks/`: the PDKs' standard cells as gzipped GDSII, with their licenses
- `src/components/`: React UI. `viewer.tsx` mounts a `Viewport` and shows its status.
- `e2e/`: Playwright tests

## Rendering rules

- **Keep per-frame and per-shape work out of React.** React mounts the viewport and draws the UI
  around it. Scene state lives in `src/viewer/`.
- **WebGPU on real hardware only.** There is no WebGL2 or software fallback. When a browser can't
  provide it, `acquireGpu` throws an error that tells the user why.
- **three.js only provides the camera, controls and vector math.** Don't draw with it.
- **`CellLibrary`, `CellRows` and the WGSL structs describe the same bytes.** Change them together.
- **Rays find cells through the rows.** `intersectRows` gets the rows from the ray's path at cell
  height, `intersectRow` finds the first cell by binary search and walks to its neighbors, and
  `intersectCell` finds the shape. Shapes reach out of their row, so keep the overhang margins.
- **Shader coordinates are relative to a site and row near the camera.** 32-bit floats are too coarse
  for a whole layout. Go through `startOf` and `startOfRow`.
- **Distant cells are columns, not shapes.** `levelAt` picks a version of the cell whose columns are
  one to two pixels wide. `bakeMain` fills the columns once per PDK, by tracing the real shapes. They
  include all layers, so hiding a layer means baking again.
- **Compare columns with the real shapes after changing either.** Average many rays per pixel with
  and without columns. From above, the colors should match within about 4 of 255 at any angle.
- **Images refine while the camera rests.** Each frame adds a ray per pixel to the average, up to
  `REFINED_SAMPLES`. While the camera moves, edges are smoothed instead if there is time.
- **Every shape is a box.** Only rectangles are stored, in grid units. Heights belong to the layer.
- **Draw on demand.** Call `requestRender()` after a visible change. It starts a new image. Don't add
  a permanent loop. The canvas has `aria-busy="false"` once the image is finished.
- **The world is Z-up.** Layouts lie in the XY plane and layers stack along +Z.
- **Free what you allocate.** Destroy GPU textures and buffers that are replaced.
- **Effects go after the trace pass.** It stores the distance for every pixel, and the layer and side,
  or for columns the color.

## PDK data

- **Never estimate layer heights.** Every layer in a tech file names the published source of its
  height. The unit tests compare them with the PDKs in `~/asap7` and `~/IHP-Open-PDK` if present, or
  in `ASAP7_ROOT` and `SG13G2_ROOT`.
- **Layers must not overlap with visible faces in the same plane**, or it is arbitrary which one
  shows. Cut one with the other using `cutBy`, as LISD is cut by LIG. A unit test checks ASAP7.
- **Tech files for PDKs under NDA** go in `pdks/private/`, which git ignores.

## TypeScript

Stay on a version `eslint-config-next` supports. As of 16.5 that means below 6.1, so not 7.
