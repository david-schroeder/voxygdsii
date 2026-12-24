// Usage: node .claude/skills/run-viewer/screenshot.mjs <output.png> [url]
import { chromium } from "@playwright/test";

import { captureFrames, GPU_FLAGS, showCapturedFrame, warmUpGpu } from "../../../e2e/gpu.ts";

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
  await captureFrames(page);
  await page.goto("/");
  await page.getByTestId("gpu").waitFor();
  await showCapturedFrame(page);
  await page.screenshot({ path: output });
  console.log(`Saved ${output} (${await page.getByTestId("gpu").innerText()})`);
} finally {
  await browser.close();
}
