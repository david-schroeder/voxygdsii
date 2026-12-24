import { expect, test, type Page } from "@playwright/test";

import { captureFrames, warmUpGpu } from "./gpu";

const CENTER = { x: 500, y: 350 };

/** Finds the cube on screen by looking for pixels that differ from the background. */
function measureCube(page: Page) {
  return page.evaluate(async () => {
    const { data, width, height } = await window.readFrame();
    let area = 0;
    let left = Infinity;
    let right = -Infinity;
    let top = Infinity;
    let bottom = -Infinity;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4;
        // The top left corner is always background.
        const difference =
          Math.abs(data[i] - data[0]) +
          Math.abs(data[i + 1] - data[1]) +
          Math.abs(data[i + 2] - data[2]);
        if (difference < 30) continue;
        area++;
        left = Math.min(left, x);
        right = Math.max(right, x);
        top = Math.min(top, y);
        bottom = Math.max(bottom, y);
      }
    }
    return { area, x: (left + right) / 2, y: (top + bottom) / 2 };
  });
}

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

test("renders a cube that can be orbited, panned, zoomed and reset", async ({ page }) => {
  await warmUpGpu(page);

  const problems: string[] = [];
  page.on("pageerror", (error) => problems.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") problems.push(message.text());
  });

  await captureFrames(page);
  await page.goto("/");
  await expect(page.getByTestId("gpu")).not.toBeEmpty();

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

const UNUSABLE_GPUS = [
  { name: "no WebGPU", gpu: undefined, message: "does not support WebGPU" },
  { name: "no adapter", gpu: { adapter: null }, message: "no GPU it can use" },
  {
    name: "only a software adapter",
    gpu: { adapter: { info: { isFallbackAdapter: true } } },
    message: "only offers WebGPU on the CPU",
  },
];

for (const { name, gpu, message } of UNUSABLE_GPUS) {
  test(`explains the problem when there is ${name}`, async ({ page }) => {
    await page.addInitScript((gpu) => {
      Object.defineProperty(navigator, "gpu", {
        value: gpu && { requestAdapter: async () => gpu.adapter },
      });
    }, gpu);
    await page.goto("/");
    await expect(page.getByRole("alert").filter({ hasText: message })).toBeVisible();
  });
}
