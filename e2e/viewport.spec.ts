import { expect, test, type Page } from "@playwright/test";

import { warmUpGpu } from "./gpu-flags.mjs";
import { captureWebGpuFrames, measureCube } from "./measure-cube";

const CENTER = { x: 500, y: 350 };

test.beforeEach(async ({ page }, testInfo) => {
  await warmUpGpu(page);
  if (testInfo.project.name === "webgpu") {
    await captureWebGpuFrames(page);
  } else {
    // Offer only a software WebGPU adapter. The viewer has to turn it down.
    await page.addInitScript(() => {
      navigator.gpu.requestAdapter = async () =>
        ({ info: { isFallbackAdapter: true } }) as GPUAdapter;
    });
  }
});

/** Measures the cube once the camera has stopped moving. */
async function settledCube(page: Page) {
  let previous = await measureCube(page);
  await expect
    .poll(async () => {
      const current = await measureCube(page);
      const settled = JSON.stringify(current) === JSON.stringify(previous);
      previous = current;
      return settled;
    })
    .toBe(true);
  return previous;
}

async function drag(page: Page, button: "left" | "right", dx: number, dy: number) {
  await page.mouse.move(CENTER.x, CENTER.y);
  await page.mouse.down({ button });
  await page.mouse.move(CENTER.x + dx, CENTER.y + dy, { steps: 10 });
  await page.mouse.up({ button });
}

test("renders a cube that can be orbited, panned, zoomed and reset", async ({ page }, testInfo) => {
  const problems: string[] = [];
  page.on("pageerror", (error) => problems.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") problems.push(message.text());
  });

  await page.goto("/");
  const gpu = page.getByTestId("gpu");
  await expect(gpu).toContainText(testInfo.project.name === "webgpu" ? "WebGPU" : "WebGL2");
  await expect(gpu).not.toContainText("software rendering");

  const initial = await settledCube(page);
  expect(initial.area).toBeGreaterThan(10_000);
  expect(Math.abs(initial.x - CENTER.x)).toBeLessThan(30);
  expect(Math.abs(initial.y - CENTER.y)).toBeLessThan(30);

  // Seen from straight above, only one face is visible, so the cube covers less area.
  await drag(page, "left", 0, 300);
  const orbited = await settledCube(page);
  expect(orbited.area).toBeLessThan(initial.area * 0.9);
  expect(Math.abs(orbited.x - initial.x)).toBeLessThan(10);

  await page.getByRole("button", { name: "Reset view" }).click();
  await drag(page, "right", 200, 0);
  const panned = await settledCube(page);
  expect(panned.x - initial.x).toBeGreaterThan(150);

  await page.keyboard.press("ArrowRight");
  const nudged = await settledCube(page);
  expect(nudged.x).not.toBe(panned.x);

  await page.getByRole("button", { name: "Reset view" }).click();
  await page.mouse.move(CENTER.x, CENTER.y);
  await page.mouse.wheel(0, -300);
  const zoomed = await settledCube(page);
  expect(zoomed.area).toBeGreaterThan(initial.area * 1.1);

  await page.getByRole("button", { name: "Reset view" }).click();
  const reset = await settledCube(page);
  expect(Math.abs(reset.area - initial.area)).toBeLessThan(initial.area * 0.01);

  expect(problems).toEqual([]);
});
