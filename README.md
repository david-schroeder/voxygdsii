# voxy_gds

A web-based 3D GDSII renderer for very large designs.

Early scaffold: the root page shows a 3D viewport with a cube you can orbit, pan and zoom. Loading
GDSII files is not implemented yet.

## Getting started

Requires Node.js 20.9 or newer.

```bash
npm install
npm run dev
```

Then open http://localhost:3000.

| Input                    | Action                  |
| ------------------------ | ----------------------- |
| Drag                     | Orbit                   |
| Right-drag or arrow keys | Pan                     |
| Scroll                   | Zoom towards the cursor |

Arrow keys work once you have clicked the viewport.

## GPU support

The viewer uses WebGPU when the browser offers a hardware adapter, and hardware WebGL2 otherwise. It
asks for the high-performance GPU, which is the discrete one on dual-GPU machines. Browsers treat
that as a hint, so check the status bar to see which backend and GPU you got.

On Linux, Chromium may not offer WebGPU by default. To try it, start a separate profile:

```bash
chromium --user-data-dir=/tmp/voxy-webgpu \
  --enable-unsafe-webgpu --enable-features=Vulkan --use-angle=vulkan \
  http://localhost:3000
```

Keep these flags out of your everyday profile. They are experimental, and on an NVIDIA/X11 machine
they turned WebGL2 off for every site.

## Development

```bash
npm run check                     # formatting, lint, types
npx playwright install chromium   # once, before the first test run
npm run test:e2e                  # browser tests on WebGPU and WebGL2
```

The tests need a GPU. See [CLAUDE.md](CLAUDE.md) for the code layout and rendering rules.
