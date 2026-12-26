@AGENTS.md

# voxy_gds

A web-based 3D GDSII renderer for very large designs: a raytracer built on WebGPU compute shaders. It
shows the user's own files, the standard cells of the bundled PDKs, and `gcd`, a small placed and
routed ASAP7 design, if its file is there.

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
  - `cell-library.ts` packs a PDK's standard cells for the GPU. `load-library.ts` loads them once, in
    `library.worker.ts`. Designs bring their own cells, so only the list of cells needs them.
  - `design.ts` finds the standard cells in a GDSII file, and sorts all other shapes by layer. It runs
    in `design.worker.ts`, which `load-design.ts` starts.
  - `pack-layer.ts` turns the shapes of a layer into wires and boxes. `pack-layers.ts` does that for
    all layers, in several `layer.worker.ts` if the design is large. Layers with many shapes are
    split into parts.
  - `track-origins.ts` finds out where the tracks of a layer begin in each tile.
  - `drawings.ts` has helpers for what a cell draws at all its places.
  - `masks.ts` finds what keeps or cuts a layer outside the standard cells, like gates cut S/D epi.
    `clip-layer.ts` applies that before the layer is packed.
  - `macros.ts` chooses large cells that repeat, like SRAMs, and finds their copies. `copy-list.ts`
    lists the copies in a design or in another macro. `changed-copies.ts` finds copies that look
    different, because something outside cuts them. `box-map.ts` finds boxes by where they are.
  - `rows.ts` finds the grids that standard cells are on, puts those on the same grid into a group of
    rows, and tells which cells are on none. `flat-cells.ts` lists those, so that they can still be
    selected. `row-lists.ts` lists all places of groups for the GPU, and `row-cells.ts` finds the cells
    of a group on the page.
  - `layout.ts` packs placed cells, in any order. It also makes rows of random cells.
  - `loose-layers.ts` cuts wires and boxes into square tiles, and packs them into batches for the GPU.
    `bins.ts` chooses the grid that the boxes of each tile are cut along.
  - `cell-cover.ts` finds shapes that cells hide, like the lowest power rails.
  - `sorter.ts` sorts cells and batches on the GPU, merges wires and marks where there is anything.
    `sorter.wgsl.ts` has the shaders.
  - `stored-layout.ts` keeps what has been sorted in the page's memory. While a design is loading, its
    `snapshot` has the layers that are done.
  - `previews.ts` decides how often to show such a snapshot.
  - `load-progress.ts` tells how far loading is, for the bar in `load-status.tsx`. That also has one for
    the search for large nets.
  - `tile-cache.ts` copies tiles to the GPU and drops them again. `tiles-in-view.ts` finds out which
    ones the camera needs.
  - `coverage.ts` draws maps of how much of each layer is covered, for distant views.
    `macro-stamps.ts` adds the copies of macros to them. `coverage.wgsl.ts` has the shaders.
  - `near-maps.ts` draws finer maps of what is near the camera, block by block, while it moves.
    `near-maps.wgsl.ts` has the shaders. `areas.wgsl.ts` has the part that both kinds of maps share.
  - `map-blocks.ts` cuts the finest maps of the whole layout into the same blocks, in the page's memory.
    `map-textures.ts` decides which layer of a texture has which map.
  - `tools.ts` knows what clicks select, and the keys for that. `hover.ts` tells where the mouse is, and
    `clicks.ts` tells clicks from drags. `shape-finder.ts` finds the shape or standard cell there, and
    `net-finder.ts` everything that is connected to it. `placed-shapes.ts` finds the shapes at a place for
    both, with `tiled-shapes.ts` for what is outside the cells. `shape-names.ts` finds the names of nets
    and instances. `store-for-test.ts` sorts layouts without a GPU, so that tests can use them.
  - `connections.ts` finds what is at the pins of cells and nets, and what comes next to a selection.
    `net-settings.ts` has the limits for that.
  - `pins.ts` finds the labels on the pins of standard cells. `named-layers.ts` tells which layers labels
    belong to.
  - `large-nets.ts` finds nets like those of power once, after a layout is shown, and numbers their
    shapes. `tile-nets.ts` finds what is connected within one tile, in several `tile.worker.ts` that
    `connect-tiles.ts` starts. `block-nets.ts` joins the tiles of the design or a macro, and `islands.ts`
    remembers which shapes belong together there. `cell-nets.ts` finds what is connected within a standard
    cell, and `runs.ts` what touches runs. `net-maps.ts` draws maps of such a net when it is selected.
  - `highlight.ts` draws the selected shapes over the image, and `outline.ts` finds their edges.
    `highlight.wgsl.ts` has the shaders.
  - `net-pass.ts` draws the selected nets and cells into what the rays have hit. `net-pass.wgsl.ts`
    has the shaders, and `projection.ts` the part that they share with those of `highlight.ts`.
  - `glow.ts` brightens what the mouse points at, over the image. `glow.wgsl.ts` has the shaders.
  - `raytracer.ts` uploads layouts and runs the passes. `raytracer.wgsl.ts` has the shaders.
  - `shaders.ts` compiles shaders in the background, several at a time.
  - `smooth-zoom.ts` spreads the steps of the mouse wheel over several frames.
  - `gpu-timer.ts` measures how long each pass takes, `frame-history.ts` remembers it for the latest
    frames, and `memory.ts` describes what takes memory.
- `src/gds/`: reading GDSII files.
  - `load.ts` streams a file. `split.ts` cuts it into parts, which end with an element, and several
    `part.worker.ts` read them with `parse.ts`. That keeps them as plain numbers in `record-list.ts`.
  - `join-names.ts` gives the names in all parts the same numbers.
  - `ranges.ts` remembers the extent of long lists, which the part workers find.
  - `text-table.ts` keeps texts that come many times, like the names of nets, as bytes.
  - `walk.ts` finds all places of nested cells, and `rects.ts` splits polygons into rectangles.
    `clip.ts` does boolean operations on millions of rectangles.
  - `test-file.ts` writes files for the tests.
- `src/pdk/`: one tech file per PDK (layer heights, colors and tracks) and their validator
- `public/pdks/`: the PDKs' standard cells as gzipped GDSII, with their licenses. Git ignores the
  `designs` folders in it, because `gcd` has no clear license.
- `src/components/`: React UI. `viewer.tsx` mounts a `Viewport`, and `tool-bar.tsx` lies on top of it.
  `settings-panel.tsx` is on its left, with `layer-list.tsx` in it, and `stats-panel.tsx` on its right.
  `side-panel.tsx` is the frame for such panels.
- `e2e/`: Playwright tests

## UI rules

- **Side panels can be resized and collapsed.** Put new ones in a `SidePanel`. It has limits for its
  width, a button at the top that collapses it, and remembers both. What the user has to see at any time,
  like what is loading, goes on top of the image, because a collapsed panel shows nothing.
- **Settings are on the left, and what there is to know on the right.**

## Rendering rules

- **Keep per-frame and per-shape work out of React.** React mounts the viewport and draws the UI
  around it. Scene state lives in `src/viewer/`. Statistics go through `Viewport.onStats`, which
  calls React 4 times per second at most.
- **WebGPU on real hardware only.** There is no WebGL2 or software fallback. When a browser can't
  provide it, `acquireGpu` throws an error that tells the user why.
- **three.js only provides the camera, controls and vector math.** Don't draw with it.
- **`CellLibrary`, `Layout`, `LooseLayer` and the WGSL structs describe the same bytes.** Change them
  together.
- **Rays find cells through the rows.** `intersectRows` finds the groups of rows that a ray passes at cell
  height, and `intersectGroup` the rows. `intersectRow` finds the first cell by binary search and walks to
  its neighbors, and `intersectCell` finds the shape. Shapes reach out of their row, so keep the overhang
  margins.
- **Rows are in groups, and every group is stored once.** Rows run along x in the group's own space, starting
  with a corner of its first site. `Layout.placedGroups` has where the groups are, and in a macro each has a
  place per copy. For the search, rays are turned and moved like for copies of macros, and `outerSide` has
  the direction before that, for the light. Layouts with a single group at the corner have pipelines without
  all this (`HAS_GROUPS`).
- **Everything outside the cells is "loose".** Each layer has two lists: wires, which fill a track
  from side to side, and boxes for all else. Keep it at two. Every list that a ray has to search
  costs time, even an empty one.
- **Large cells that repeat are macros, and stored once.** `chooseMacros` picks those that save the
  most shapes, at any level of the file. A macro is like a small design with its own corner, tiles and
  tracks, and with groups of rows for its standard cells.
- **Cells are in line if they are on the same grid** of sites and rows. `splitByGrid` makes a group for each
  grid that has enough cells, like the second half of an SRAM, or a block that is turned. Too many groups
  would slow down rays, so cells on other grids are drawn like everything outside of cells. To check that,
  compare a design with one where no cell counts as standard. Groups also end after 2^17 sites, because cells
  have no more bits for their place.
- **Cells off the rows are known twice:** as shapes outside of cells, which is what gets drawn, and in lists
  of places, once per macro. `PlacedShapes` numbers each place of a cell, first those in rows and then these,
  which have `OFF_ROWS` as their row.
  `kindOf` and `orientationOf` work for both, and `storedCell` only for those in rows.
- **Macros can be inside of others, but only while loading.** A macro has the shapes that aren't in
  macros inside of it, and the design lists the copies at any depth. So the GPU knows nothing about
  levels: a ray that hits a block with SRAMs finds the block and the SRAM as two copies in one list.
  `sortDesign` goes from the inner macros to the outer ones, and then to the design.
- **Rays search the design first, and then the copies that they hit.** `intersectOutside` finds those in
  a grid of squares, turns the ray instead of the shapes, and searches the macro's tiles with the same
  code. `Frame` has which tiles that are. Positions stay exact, because copies are moved and turned as
  whole numbers. Keep it at one call of `intersectLoose`: a second one is compiled in again, and made
  everything up to a third slower.
- **Layouts without macros have pipelines without them** (`HAS_MACROS`), so that they cost nothing.
- **Copies that differ are stored flat.** Where a mask from outside, or from another macro, changes a
  copy, `ChangeFinder` finds it, and `takeChanged` makes it a part of the block that the mask is in. In
  a macro, that happens once for all of its copies. Macros can be whole cores with many millions of
  gates, so this only cuts the shapes near what reaches into a copy.
- **Images are the same with and without macros.** To check that, compare a design with one where every
  copy has a cell with a name of its own. Rays that just touch an edge can differ, in a few pixels per
  million. So can the shapes that cells hide: a macro only drops those that all copies hide.
- **Only tiles near the camera are on the GPU.** Everything outside the cells is cut into tiles of
  65.5 µm. The page's memory has all of them, and `TileCache` one buffer for those that rays need.
  Where one is missing, rays read the maps, so images are blurred there but have no holes. Don't add
  buffers for all shapes of a design.
- **Large tiles are copied in parts.** Those of dense designs have several MB, and copying some at once made
  frames take 100 ms. Rays find a tile once all of it is there. While the camera moves, less is copied per frame.
- **The GPU sorts one batch at a time**, because that takes several times the memory of its shapes.
  Every tile is in one batch per layer. Its map is drawn right after sorting it. On each layer, macros
  come first, because the maps of the design need them. Their cells or lists stay on the GPU until all maps
  are done.
- **Macros are only measured once for maps**, if they have several copies. `MacroStamps` divides them into cells
  that are 8 times narrower than the map's squares, and adds these up for each copy. That takes cells for evenly
  covered, so it isn't exact on the edges of squares, but compression changes more. Macros with few
  shapes keep their lists and stay exact. For each batch, only copies in its own tiles may be added up.
- **Buffers can be larger than what is in them,** because bindings have a smallest size. Don't take the
  number of tiles or shapes from it.
- **Wires are (start, end) pairs** within a tile, sorted along their track, and they never overlap.
  `intersectTrack` finds them by binary search. Vias are short wires on the tracks of the metal above.
  A track on the edge between two tiles is in both.
- **Ends of wires and the second numbers of boxes have bits for a net** (`NET_SHIFT`), up to 7 per macro
  and in the design. They are 0 until `LargeNets` are known, so mask them off with `WIRE_END` or
  `extractBits`.
- **Tracks can begin at another place in each tile.** Blocks can have several groups of rows that aren't in
  line, and then neither are the wires above them. With one place for a whole block, half of its vias were
  boxes, which took ten times as long to pack. All tiles of a batch have the same one, and
  `StoredTile.wires.origin` keeps it. The one in `LooseLayer.tracks` is only where the PDK has them.
- **Repeating wires are stored as runs**, such as the vias of power rails and metal fill. A run is one
  pair for many equal shapes. Each layer has one length and step for all its runs. Where a run
  overlaps anything else, `splitRuns` takes the runs on that track apart.
- **Boxes are cut along a grid of bins** and sorted by row and column. `intersectPieces` finds those in
  a bin.
- **Each tile has bins of its own size,** and says so in its header. `BinChooser` in `bins.ts` takes the ones
  that need the least memory and have at most about one shape each. They can be up to 32 times as long as they are
  wide, because straps of a power grid would be cut into very many pieces otherwise. `LooseLayer.binBits` is
  only the least size on a layer. All tiles of a batch have the same bins, and small batches cost time, so layers
  with few tiles have few kinds.
- **Measure frames at a constant clock.** At 60 fps, the GPU is half idle and runs at any speed from a third of its
  clock on, so times differ by more than a factor of two. Let the next frame start as soon as the one before is
  finished, and compare versions in turns. While no display is active, the driver can stay at the low clock
  even under full load, so look at `nvidia-smi` first.
- **Boxes of a layer never overlap each other.** `LayerPacker` merges them, because cells next to each
  other often draw the same ones. So areas can be added up, and rays have less to search. Only fill
  stays apart. Boxes can still overlap wires.
- **Rays step from bin to bin** in `intersectLooseLayer`. A map with one bit per bin and list tells
  them where there is nothing.
- **Hidden layers cost nothing.** `Raytracer.hide` leaves them out of the list of loose layers, and
  gives them a height in the cells that no ray reaches. It also bakes the columns again if cells have the
  layer. With a layer hidden, images should be the same as if nothing had been drawn on it.
- **Hiding a layer doesn't touch the maps of the others.** `placeMaps` keeps them where they are in both
  textures, so their order there says nothing. Only maps that are new are copied or drawn, like those of vias
  whose metal is hidden, and only for the blocks in view. Copying all of them took 0.1 s in large designs.
  The image before stays until the next one replaces it.
- **Loose shapes come first.** Some layers overlap in height, so all layers are searched up to the
  closest hit. Cells are then only searched up to it.
- **Handle all places of a cell at once.** `placeCells` lists them by cell and orientation. Designs
  place a few cells millions of times, so work and memory per place are what loading time is made
  of. Don't create objects or look things up by name for each.
- **Shapes that cells hide are dropped**, and counted in `Layout.hiddenCount`. Only what lies fully
  inside the metal of the cells in one row is hidden. Of long boxes, `visibleIn` keeps what is visible,
  and they still count as one shape. Otherwise, a rail across a chip would be stored as a box per bin in
  every tile, just because it is visible in one gap. What replaces a rail has to stay connected, or
  supplies fall apart.
- **`keepInside` and `cutBy` apply across cells.** Blocks like SRAMs draw fins, gates and gate cuts in
  different cells, so `clipJob` works on the placed shapes of all of them, and of standard cells next
  to them. It doesn't work the other way: standard cells are shared by all their places, so nothing
  outside can cut them. After changing it, compare the layers with KLayout's boolean operations.
- **Never drop shapes silently.** Count what can't be drawn in `Layout.skipped`. The panel
  with statistics shows it.
- **All loose shapes share one buffer**, the one with the tiles. It also has the lists that find copies
  of macros. The trace pass uses all 8 storage buffers that WebGPU guarantees per stage.
- **Check WGSL on a GPU.** Type checks and unit tests don't compile the shaders. `move`, `from`
  and `common` are reserved words, and `a < b, c > d` is read as a template.
- **Shader coordinates are relative to a site and row near the camera.** 32-bit floats are too coarse
  for a whole layout. Go through `startOf` and `startOfRow`. For wires, subtract
  `cameraCorner` as whole numbers first.
- **Distant cells are columns, not shapes.** `levelAt` picks a version of the cell whose columns are
  one to two pixels wide. `bakeMain` fills the columns once per PDK, by tracing the real shapes. They
  average the visible layers, so hiding one means baking again.
- **Sharp images come before frames.** A map may only replace shapes if its squares are at most as wide
  as a pixel. Where there is none, rays search the real shapes, even if that takes longer. Coarser maps
  are only for places where the shapes aren't in GPU memory, or too far away to search.
- **Rays look for cells at their height.** `blendLayers` goes through the layers from above, and searches
  the cells when it gets to them. SRAMs also have layers beside and below the cells, and those hid the cells
  while the camera was moving when they were blended first. To check that, compare moving images with
  finished ones from the same place.
- **Distant wires and boxes are maps.** Each layer has one, with squares that hold which share of
  them is covered, and coarser versions of it. `blendLayers` reads them instead of searching shapes.
  It treats layers as independent of each other. The maps of the whole layout are used once a pixel is
  wider than a third of a square.
- **Maps near the camera have squares of half a pixel to one pixel.** `NearMaps` draws them in blocks
  from the tiles in GPU memory, in the time that tracing leaves free in a frame. Blocks come first
  where rays can't find the shapes instead, because images are blurred there without them. A view needs
  about the same number of blocks from any distance, so they share a fixed room. Blocks in view are
  never replaced.
- **The finest maps of the whole layout aren't a texture.** They would take three quarters of the
  memory for maps. `NearMaps` copies the blocks that the camera needs from the page's memory, and some
  more ahead. The texture only has the coarser versions.
- **Rays notice walls in maps.** With squares that are finer than shapes, `blendLayers` goes through a
  layer in steps, and takes a rise in coverage for a wall. For shapes smaller than squares, it uses
  the average length of walls.
- **While the camera rests, rays go back to the real shapes.** Only the first frame uses near maps
  where there are shapes. Farther away, rays pick maps by the width of a pixel, not by their own width,
  because only those blocks are there for sure. So images don't depend on where the camera was before.
- **Rays of a workgroup choose together between shapes and maps.** The GPU traces them together, and
  takes the time for both otherwise. Call `blendLayers` in one place only, for the same reason as
  `intersectLoose`.
- **Vias only have a map if they are taller than a square is wide,** like SG13G2's TopVia2, or if the
  metal above or below them is hidden. Without one, gaps open below TopVia2's wide straps, and vias
  whose metal is hidden vanish. In ASAP7, maps for all vias would double the memory without getting
  colors closer to the real ones. Only the walls count where metal covers an end. A layer is a via if
  its tracks are those `of` another one.
- **Maps are a texture,** because all storage buffers are taken. It is compressed (BC4) if the GPU can.
  All maps together stay below `MAX_BYTES` in the page's memory, so large layouts get wider squares. It
  has the maps of all layers, and the GPU those of the visible ones. The textures grow if more are visible,
  but don't shrink again.
- **Coverage is exact,** apart from the cells of macros. `measureSquares` counts overlapping shapes once. SRAM cells overlap a lot, and
  counting them twice changes their colors. It measures 4 x 4 squares with one search, which is many
  times faster than one by one. To check near maps, let them draw the same squares as the maps of the
  whole layout, instead of copying those: all bytes should be equal. Only where a macro overlaps something outside of it, that
  counts twice, because `MacroStamps` adds up the shares of each. This is also so inside of another
  macro. SG13G2's SRAMs have a few such places on Metal3.
- **Compare columns with the real shapes after changing either.** Average many rays per pixel with
  and without columns. From above, the colors should match within about 4 of 255 at any angle. The
  same goes for maps.
- **Images refine while the camera rests.** Each frame adds a ray per pixel to the average, up to
  `REFINED_SAMPLES`.
- **While the camera moves, images use the rays of the frames before.** `followMain` looks for what
  the rays of the last `OLD_FRAMES` frames hit, and takes what lies in the pixel now. That smooths
  edges for about 1 ms, no matter what is in view. Extra rays cost as much as the frame itself, and how
  much isn't known before: when shapes came into view, frames took 60 ms.
- **Don't mix images while the camera moves.** Reading an image between its pixels blurs it, and it
  gets worse with every frame. What single rays have hit stays exact.
- **Rays in moving images are in a random order** (`movingOffset`). With a fixed step between frames,
  rays can hit the same places again and again, because the camera also moves by the same step.
- **One tool is active, or none.** It decides whether clicks select a shape, its net or a standard cell.
  Tapping its key switches, and holding it down only uses it until it is released. Keys with Ctrl, Alt or
  Meta are the browser's, and `isShortcut` has to know about every key that does something.
- **Pointing brightens, and a selection darkens the rest.** What the mouse points at is drawn over the
  image by `Glow`, so it takes no rays, and the image stays refined. Only large nets take a new one. With
  "Darken rest" off, the selection is brightened in the same way. `Raytracer.look` has both looks for what
  rays, maps and columns know of large nets. Everything in `NetMarks` has the same one, so a large net
  that the mouse points at looks as if it were selected as well.
- **The selection is a list of shapes, nets and cells,** and Shift+click adds one or removes it. All of it
  stays highlighted while the mouse points at something else. `isSameGroup` tells whether two shapes are
  on the same net or cell, which is never in the list twice. A shape alone isn't the same as its net.
  `NetMarks` can be for several large nets together, because rays only know one mark. Such a group has its
  own maps.
- **Pointing at something has to be fast,** because it happens in every frame. Finding a shape may take a
  few ms at most. Following its net can take 30 ms, so `Viewport.followNet` does that step by step, and
  only the shape lights up until then. Nothing is searched while the camera moves. Names take longer in
  large designs, so they are `lazy`, and only looked up when the panel shows them. Images only change if
  there is another net or cell (`isSameGroup`).
- **Images wait for the GPU while the camera rests** (`isBehind`). Otherwise, more and more of them were
  waiting, and what was highlighted came up to a second behind the mouse.
- **Clicks search the page's memory, not the GPU.** That has all shapes, so it works from any distance,
  where the GPU only has maps. `ShapeFinder` has to find the same shapes as the shaders. To check that,
  compare it with what the rays of the second resting frame hit. The first one can use maps.
- **Without a selection, highlights cost nothing.** The selected shapes are drawn over the finished image,
  in the pass that shows it. Only a net takes a new image and textures of its own, and what is brightened
  some for `Glow`. What rays need for large nets is in pipelines of their own (`HAS_NET`). To check that,
  compare images and times with those of the commit before.
- **Nets are drawn into the hits of each frame**, between tracing and coloring. So they get smooth edges
  like all else, and moving images can use them. Their boxes come from the page's memory, so nets are
  sharp where rays only read maps. Hits have bits for what is part of the net, and for what of it is
  covered. All else fades into the background by `Camera.others`, which is 1 without a net. The user
  chooses how much. What has faded also covers less of the net (`Camera.covered`). Large nets don't shine
  through, so rays go through what has faded away completely (`isNetAlone`).
- **Small nets are searched when the mouse gets to them**, and only the latest one is kept. Two layers
  touch if one starts where the other ends in height. The search ends at transistors, because only metal
  and polysilicon conduct. What is connected inside a standard cell is found once per kind of cell.
- **Power isn't followed like that.** It goes nearly everywhere. `NetSearch` first finds what is connected
  within each tile, for all shapes, and then joins the tiles along their edges. After that, it only looks at
  what is connected to rails of standard cells, or to names like VDD. Until it is done, a net is power if it
  gets to a rail, so the lowest layers come first in `NetFinder`. To check either search, compare it with the
  names in a design from OpenROAD.
- **Workers find what is connected in a tile.** They get a copy of its lists and return a number per shape,
  what is at the edges, and the rails. Following nets across a whole layout instead took minutes with 600
  million cells. What belongs to a tile is everything that starts in it, so a cell in one tile can have its
  upper rail in the next one. After changing this, compare the net of every shape and rail with the version
  before: unit tests with few tiles missed that.
- **Macros are only searched once for large nets.** Their shapes have the same number in all copies, but
  it can stand for another net in each. `NetMarks.masks` has a bit per number for each copy, and rays get
  it with the copy. All places share the shapes of a cell, so a shape there only tells which rail it is on.
  `NetMarks.rows` has the numbers of the rails of all rows in the same way, one list for all nets.
- **Runs can have vias on several nets.** `splitRuns` takes them apart, so tiles can grow a bit.
  `TileCache` has spare room for that, and only copies tiles again if a net needs their numbers.
- **Large nets come a moment later** (`LARGE_NET_DELAY`), because their maps take up to half a second, and
  the mouse may just be passing over. Until then, there is only the shape. `Raytracer.netMaps` keeps the
  maps of the latest two.
- **From afar, a large net has maps and columns of its own**, next to those of all shapes, until it is
  deselected. Rays blend by both shares. Columns have four versions: with none, one or both of the rails
  in the net. Compare them with the real shapes like the others.
- **Growing stops at pins, not at nets.** Nets of the clock tree look like all others, but clock pins are known.
  `Tech.pins` has what they do, and unit tests compare it with the LEF and Liberty files. `Connections.grow`
  goes one cell further, in one direction. Going back, it only takes the drivers, or else every net would add
  all of its loads. Cells that the user has clicked aren't ends, even if they are registers.
- **Nothing is searched next to the selection before large nets are known.** The search could end up in the
  supplies otherwise. `Viewport.explore` starts again whenever the selection or a limit changes. Most of the
  time, it is done before the next image, and else it goes on in short steps.
- **What is connected is drawn over the image** by `Glow`, so it takes no rays. Cells and nets share the
  shapes of pins, and those of the selection win.
- **Names are points in shapes of the file.** Boxes and wires don't know their names, because loading
  merges and cuts them. Most nets only keep one, because the search finds the rest. Nets that are too
  large for that keep one per stretch of each line.
- **Every shape is a box.** Only rectangles are stored, in grid units. Heights belong to the layer.
- **Compile shaders in the background.** Compiling one after the other held up the first image by a second.
  What is needed later, like for a selected net, is compiled after the first image.
- **Designs show up layer by layer** if loading takes longer than 0.4 s: first the standard cells, and
  then each layer once all of it is packed and has its map. So previews are as sharp as the finished
  image, and only layers are missing. The last image stays until the next one has all of its tiles.
  Previews only have a few rays per pixel and little GPU memory, because the GPU is still sorting. The
  pauses between them also count the GPU's time, or else large designs load much slower with previews.
  `aria-busy` is "true" from the moment a layout is chosen until nothing is missing.
- **The thread that reads a design also passes on all batches,** so workers wait while it is busy.
  Splitting large layers there, to spread the work evenly, made loading slower.
- **Finish each layer as soon as its last batch is there.** Copying the maps of all layers at the end took
  half a second.
- **Draw on demand.** Call `requestRender()` after a visible change. It starts a new image. Don't add
  a permanent loop. The canvas has `aria-busy="false"` once the image is finished.
- **The world is Z-up.** Layouts lie in the XY plane and layers stack along +Z.
- **Free what you allocate.** Destroy GPU textures and buffers that are replaced.
- **Count what you allocate.** `GpuMemory` and `imageBytes` should add up to everything on the GPU,
  except for buffers of a few kB.
- **Effects go after the trace pass.** `packHit` puts the distance for every pixel and the layer and
  side, or for columns the color, into 32 bits.

## Reading files

- **Never hold a whole file in memory, or an object per shape.** Files can have several GB. `GdsParser`
  takes them in pieces, and shapes and places of cells go into `RecordList`s, 16 and 8 bytes each.
- **One thread reads the file and cuts it, and that is fast enough.** Letting every worker read its own
  slice of the file wasn't faster, neither from memory nor from a hard disk. More workers didn't help
  either.
- **Flat designs are the hard case.** Their top cell has nearly all shapes. Nested copies of a small
  cell hide problems with memory and speed, so measure with flat ones.
- **Parts have their own numbers** for names, layers of names and cells that are placed. `joinParts`
  replaces those of cells. A part can start in the middle of a cell, and belongs to the last one before it.
- **Names come after the first image.** Nobody needs them to draw a layout, and joining millions takes a
  while. So `Layout.names` is null at first, and the search for large nets waits for them.
- **Reserve before writing.** `RecordList.reserve` can replace `current`, so get `current` afterwards.
- **Standard cells come first,** and then one job per layer, because cells hide some of the shapes.
- **Workers only get what they need.** `cutJob` copies the shapes and places near a part of a layer,
  and jobs let go of theirs. Lists of places can take more memory than the shapes.

## PDK data

- **Never estimate layer heights.** Every layer in a tech file names the published source of its
  height. The unit tests compare them with the PDKs in `~/asap7` and `~/IHP-Open-PDK` if present, or
  in `ASAP7_ROOT` and `SG13G2_ROOT`.
- **Tracks come from the PDK's LEF or its OpenROAD platform**, and name that source as well. The
  unit tests compare directions and widths with the LEF.
- **Pins have roles**, by name: output, input, clock or reset. A name does the same in all cells of a PDK,
  apart from a few `exceptions`. The unit tests compare them with LEF and Liberty. Pins without a role, like
  those of power, are where the search for neighbors ends.
- **Metal fill can have its own datatype**, which goes in `fill`. ASAP7 draws it like other metal.
- **Layers must not overlap with visible faces in the same plane**, or it is arbitrary which one
  shows. Cut one with the other using `cutBy`, as LISD is cut by LIG. A unit test checks ASAP7.
- **Tech files for PDKs under NDA** go in `pdks/private/`, which git ignores.

## TypeScript

Stay on a version `eslint-config-next` supports. As of 16.5 that means below 6.1, so not 7.

Don't end the body of a `for` loop with `return` after a `continue`. Turbopack takes the loop's step for
unreachable then, and an import in there isn't defined in the browser. Types and unit tests don't notice.
