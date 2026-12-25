# voxy_gds

A web-based 3D GDSII renderer for very large designs.

It raytraces placed and routed designs and single blocks made with ASAP7 or IHP SG13G2. Everything
is drawn, including off-track shapes and metal fill, except for shapes with slanted edges and cells
that are turned by 90° or off the rows. The panel on the right counts what is missing.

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

The list on the left shows and hides layers. Point at a layer and choose _only_ to hide all others.
Hidden layers stay hidden in other layouts of the same PDK, until you reload the page.

### Selecting nets and cells

Hold **Ctrl** and point at a shape to highlight its whole net: everything that is connected through metal,
vias and standard cells, up to the transistors. All else gets darker, and the net shines through what
covers it. A click selects the shape and its net, so that they stay highlighted, also while you point at
something else. Everything on the same layer that is connected counts as one shape.
Hold **Alt** and point anywhere to highlight a standard cell. This looks through all metal and everything
else that isn't part of a standard cell. A click selects the cell, with the shape in it that you see there.

To select several nets and cells, also hold **Shift** while you click. Clicking one of them again deselects
it. The panel on the right lists them, and can deselect them as well.

For the latest one, the panel tells the layer, size and position in the file, and which standard cell or repeated
block it is. If the file has names of nets and instances, as those from OpenROAD do, it shows them as well.
Labels on metal count as names of nets.

Power nets are too large to be followed right away. So the viewer searches them once after opening a file,
starting at the power rails of standard cells and at names like VDD or VSS. That takes a second to some 20
seconds, while you can look around already. Afterwards, the whole supply is highlighted a moment after the
shape that you point at, but it doesn't shine through what covers it. Other nets with more than 20,000
shapes aren't followed, so only the shape itself is highlighted.

### Controls

| Input                                                                                             | Action                     |
| ------------------------------------------------------------------------------------------------- | -------------------------- |
| Drag                                                                                              | Orbit                      |
| Right-drag or arrow keys                                                                          | Pan                        |
| Scroll                                                                                            | Zoom towards the cursor    |
| Ctrl + click                                                                                      | Select a shape and its net |
| Alt + click                                                                                       | Select a standard cell     |
| Shift + one of these                                                                              | Select more, or deselect   |
| Escape                                                                                            | Deselect everything        |
| Arrow keys work once you have clicked the viewport. The panel on the right shows which GPU is in  |
| use, how fast it draws, and what takes memory. The viewer asks for the discrete GPU, but browsers |
| treat that as a hint.                                                                             |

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
