# voxy_gds

A web-based 3D GDSII renderer for very large designs.

It raytraces placed and routed designs and single blocks made with ASAP7 or IHP SG13G2. Everything
is drawn, including off-track shapes and metal fill, except for shapes with slanted edges. The panel on
the right counts what is missing.

## Opening the viewer

Requires Node.js 22.18 or newer and a browser with hardware WebGPU.

```bash
npm install
npm run dev
```

Then open http://localhost:3000. Current Chrome and Edge on Windows and macOS need no setup.

### Linux

Chrome offers WebGPU without any flags on Intel Gen12+ GPUs, and on NVIDIA in a Wayland session with
driver 535.183 or newer. Anywhere else, start Chromium or Chrome with WebGPU turned on:

```bash
chromium --user-data-dir=/tmp/voxy-webgpu \
  --enable-unsafe-webgpu --enable-features=Vulkan --use-angle=vulkan \
  http://localhost:3000
```

The separate profile matters. The flags are experimental and can turn WebGL off for every site opened
in that browser. The snap version of Chromium needs them on Wayland too, or it finds no GPU.

### Opening a design

Choose _Open GDSII file…_ or drop a file on the page. It can be gzipped, and it stays on your
computer. The viewer finds out by itself which PDK the file is made with. If the file has several cells
that are in no other, it shows the largest. Large designs show up layer by layer while they load, and
you can already move around.

If your files are on a hard disk, zip them with `gzip -1`. Reading from the disk takes the most time
then, and a gzipped file is several times smaller. A design with 416 MB showed up after 2.7 instead
of 6 seconds.

The whole design has to fit into the browser's memory, but not into the GPU's. The GPU only gets the
shapes near the camera. Moving on can look blurred for a moment, until those there are loaded.
Large cells that repeat, like SRAMs, are only stored once.

Without a file of your own, you can look at the PDKs' standard cells, or [add an
example](#example-design).

### Layers

The settings on the left have a list that shows and hides layers. Point at a layer and choose _only_ to
hide all others.
Hidden layers stay hidden in other layouts of the same PDK, until you reload the page.

### Selecting shapes, nets and cells

The bar below the image has three tools, which decide what a click selects:

- **Shape** (S) selects a shape alone. Everything on the same layer that is connected counts as one shape.
- **Net** (N) selects a shape with its whole net: everything that is connected through metal, vias and
  standard cells, up to the transistors. This one is active at first.
- **Cell** (C) selects a standard cell. It looks through all metal and everything else that isn't part of
  one.

What you point at gets brighter, and a click selects it. **Shift** + click selects more, and deselects what
was selected already. A click on the background deselects everything, and so does **Escape**. Tap a key to
switch to its tool, or hold it down to use the tool only until you release it. The key or button of the
active tool turns it off, so that clicks do nothing.

All else gets darker while something is selected, and the selection shines through what covers it. Turn off
**Darken rest** (D) to keep the rest as it is. The selection is brighter then. **Opacity of the rest** in
the settings chooses how dark it gets. With 0%, there is only the selection. **Zoom to selection** (F)
moves the camera to everything that is selected, without turning it. A supply that is only inside of large
blocks that repeat, like SRAMs, counts as those blocks, and any other as the whole layout.
The panel on the right lists what is selected, and can deselect it as well.

For the latest one, the panel tells the layer, size and position in the file, and which standard cell or repeated
block it is. If the file has names of nets and instances, as those from OpenROAD do, it shows them as well.
Labels on metal count as names of nets.

Power nets are too large to be followed right away. So the viewer searches them once after opening a file,
starting at the power rails of standard cells and at names like VDD or VSS. That takes a second to some 20
seconds, while you can look around already. Afterwards, the whole supply is highlighted a moment after the
shape that you point at, but it doesn't shine through what covers it. Other nets with more than 20,000
shapes aren't followed, so only the shape itself is highlighted.

### Following signals

**Connected** (X) also highlights what is connected to the selection, less bright: the cells that a net goes
to, or the nets at a cell's pins. The panel on the right lists them with the names of the pins. A click there
selects one instead, and Shift + click adds it.

**Drivers** (Q) and **Loads** (E) let the selection grow. Drivers adds the cells that drive it, and Loads
those that it goes to, with the nets on the way. Every press goes one cell further, and the buttons tell how
many cells that would add. Drivers doesn't add what else the drivers go to.

So that this doesn't end up in the whole chip, it ends at some places. **Nets** in the settings has the rules:

- Flip-flops and latches are added, but it doesn't go on behind them. Click one to go on from there.
- It doesn't go through clock and reset pins, so it stays out of the clock tree.
- It never follows supplies, nets with too many shapes, or nets that you exclude with **Don't follow it** in
  their details.
- If a press would add more than 200 cells, it tells how many, and only adds them if you press again. It never
  adds more than 5,000 at once.

This only knows standard cells, so it ends at blocks like SRAMs. What each pin does comes from the PDK.

### Controls

| Input                    | Action                                                |
| ------------------------ | ----------------------------------------------------- |
| Drag                     | Orbit                                                 |
| Right-drag or arrow keys | Pan                                                   |
| Scroll                   | Zoom towards the cursor                               |
| Click                    | Select what is brighter                               |
| Shift + click            | Select more, or deselect                              |
| S, N, C                  | Choose a tool, or hold it down to use it for a moment |
| D                        | Darken what isn't selected, or not                    |
| F                        | Zoom to what is selected                              |
| X                        | Highlight what is connected, or not                   |
| Q, E                     | Also select the drivers, or the loads                 |
| Escape                   | Deselect everything                                   |
| R                        | Reset the view                                        |

Arrow keys work once you have clicked the viewport. The panel on the right shows which GPU is
in use, how fast it draws, and what takes memory. The viewer asks for the discrete GPU, but browsers
treat that as a hint.

## Development

```bash
npm run check                     # formatting, lint, types, unit tests
npx playwright install chromium   # once, before the first test run
npm run test:e2e                  # browser tests
```

The browser tests need a GPU. See [CLAUDE.md](CLAUDE.md) for the code layout and rendering rules.

## Bundled PDK data

| PDK    | Standard cells                      | License                                          |
| ------ | ----------------------------------- | ------------------------------------------------ |
| ASAP7  | `asap7sc7p5t_28`, regular threshold | [BSD 3-Clause](public/pdks/asap7/LICENSE)        |
| SG13G2 | `sg13g2_stdcell`                    | [Apache License 2.0](public/pdks/sg13g2/LICENSE) |

## Example design

`gcd` is not in this repository, because its source code names no license. To add it, build it with
[OpenROAD-flow-scripts](https://github.com/The-OpenROAD-Project/OpenROAD-flow-scripts) and copy the
result. Then restart or rebuild the viewer:

```bash
make -C OpenROAD-flow-scripts/flow DESIGN_CONFIG=./designs/asap7/gcd/config.mk
mkdir -p public/pdks/asap7/designs
gzip -c OpenROAD-flow-scripts/flow/results/asap7/gcd/base/6_final.gds \
  > public/pdks/asap7/designs/gcd.gds.gz
```

Another version of the flow can give a slightly different layout. The tests that compare exact numbers
only run if the file is there, and may then need new ones.
