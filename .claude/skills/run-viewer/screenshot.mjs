// Usage: node .claude/skills/run-viewer/screenshot.mjs <output.png> [url]
import { chromium } from "@playwright/test";

import { GPU_FLAGS, warmUpGpu } from "../../../e2e/gpu-flags.mjs";

const [output, baseURL = "http://localhost:3000"] = process.argv.slice(2);
if (!output) {
  console.error("Usage: screenshot.mjs <output.png> [url]");
  process.exit(1);
}

const browser = await chromium.launch({ channel: "chromium", args: GPU_FLAGS });
try {
  const page = await browser.newPage({ baseURL, viewport: { width: 1280, height: 800 } });
  page.on("pageerror", (error) => console.error("Page error:", error.message));
  await warmUpGpu(page);
  // WebGPU canvases are blank in headless screenshots, so hide WebGPU to get WebGL2.
  await page.addInitScript(() => {
    navigator.gpu.requestAdapter = async () => null;
  });
  await page.goto("/");
  await page.getByTestId("gpu").waitFor();
  await page.screenshot({ path: output });
  console.log(`Saved ${output} (${await page.getByTestId("gpu").innerText()})`);
} finally {
  await browser.close();
}
