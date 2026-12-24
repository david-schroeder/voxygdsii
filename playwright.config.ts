import { defineConfig } from "@playwright/test";

import { GPU_FLAGS } from "./e2e/gpu";

// Tests run against a production build on their own port, so they can run next to
// `npm run dev`. Set BASE_URL to test a server that is already running instead.
const { BASE_URL } = process.env;
const PORT = 3100;

export default defineConfig({
  testDir: "e2e",
  fullyParallel: true,
  // The tests share the GPU, and on a busy computer they get slow.
  timeout: 60_000,
  // A cold browser can take a few seconds to bring up its GPU process.
  expect: { timeout: 15_000 },
  use: {
    baseURL: BASE_URL ?? `http://localhost:${PORT}`,
    // Selects full Chromium; the default headless shell has no GPU support.
    channel: "chromium",
    launchOptions: { args: GPU_FLAGS },
    // The panel with statistics is 288 wide, which leaves 1000 x 700 for the 3D view.
    viewport: { width: 1288, height: 700 },
  },
  webServer: BASE_URL
    ? undefined
    : {
        command: `npm run build && npm run start -- --port ${PORT}`,
        port: PORT,
      },
});
