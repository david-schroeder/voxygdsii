# voxy_gds

A web-based 3D GDSII renderer for very large designs.

So far it raytraces the standard cells of ASAP7 and IHP SG13G2, and `gcd`, a small placed and routed
ASAP7 design, if you [add its file](#example-design). Everything in the design is drawn, including
off-track shapes and metal fill, except for shapes with slanted edges. The status bar counts what is
missing. Opening your own GDSII files is not implemented yet.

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

### Controls

| Input                    | Action                  |
| ------------------------ | ----------------------- |
| Drag                     | Orbit                   |
| Right-drag or arrow keys | Pan                     |
| Scroll                   | Zoom towards the cursor |

Arrow keys work once you have clicked the viewport. The status bar shows which GPU is in use. The
viewer asks for the discrete one, but browsers treat that as a hint.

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
