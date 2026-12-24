# voxy_gds

A web-based 3D GDSII renderer for very large designs.

Early scaffold: the root page shows a 3D viewport with a cube you can orbit, pan and zoom. Loading
GDSII files is not implemented yet.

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
npm run check                     # formatting, lint, types
npx playwright install chromium   # once, before the first test run
npm run test:e2e                  # browser tests
```

The tests need a GPU. See [CLAUDE.md](CLAUDE.md) for the code layout and rendering rules.
