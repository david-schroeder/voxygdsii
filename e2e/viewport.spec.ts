import { expect, test, type Page } from "@playwright/test";

import { captureFrames, warmUpGpu } from "./gpu";

declare global {
  interface Window {
    gpuWork: { libraryBuffers: number; submits: number };
  }
}

const CENTER = { x: 500, y: 350 };

/** Finds the cell on screen by looking for pixels that differ from the background. */
function measureCell(page: Page) {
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

/** Measures the cell once the camera has stopped moving. */
async function settledCell(page: Page) {
  let previous = await measureCell(page);
  await expect
    .poll(async () => {
      const current = await measureCell(page);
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

test("renders a cell that can be orbited, panned, zoomed and reset", async ({ page }) => {
  await warmUpGpu(page);

  const problems: string[] = [];
  page.on("pageerror", (error) => problems.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") problems.push(message.text());
  });

  await captureFrames(page);
  await page.goto("/");
  await expect(page.getByTestId("gpu")).not.toBeEmpty();
  await page.getByLabel("Cell").selectOption("INVx1_ASAP7_75t_R");

  const initial = await settledCell(page);
  expect(initial.area).toBeGreaterThan(10_000);
  // Perspective makes the near corner reach further out, so the outline of a centered
  // cell is not centered itself. This is where its bounding box projects to.
  expect(Math.abs(initial.x - 474)).toBeLessThan(15);
  expect(Math.abs(initial.y - 389)).toBeLessThan(15);

  // Seen from straight above, no sides are visible, so the cell covers less area, and it
  // is centered.
  await drag(page, "left", 0, 300);
  const orbited = await settledCell(page);
  expect(orbited.area).toBeLessThan(initial.area * 0.9);
  expect(Math.abs(orbited.x - CENTER.x)).toBeLessThan(10);

  await page.getByRole("button", { name: "Reset view" }).click();
  await drag(page, "right", 200, 0);
  const panned = await settledCell(page);
  expect(panned.x - initial.x).toBeGreaterThan(150);

  await page.keyboard.press("ArrowRight");
  const nudged = await settledCell(page);
  expect(nudged.x).not.toBe(panned.x);

  await page.getByRole("button", { name: "Reset view" }).click();
  await page.mouse.move(CENTER.x, CENTER.y);
  await page.mouse.wheel(0, -300);
  const zoomed = await settledCell(page);
  expect(zoomed.area).toBeGreaterThan(initial.area * 1.1);

  await page.getByRole("button", { name: "Reset view" }).click();
  const reset = await settledCell(page);
  expect(Math.abs(reset.area - initial.area)).toBeLessThan(initial.area * 0.01);

  expect(problems).toEqual([]);
});

test("shows random rows, switches cells and PDKs, loads each PDK once, rests when idle", async ({
  page,
}) => {
  await warmUpGpu(page);
  const downloads: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/pdks/")) downloads.push(new URL(request.url()).pathname);
  });
  await page.addInitScript(() => {
    window.gpuWork = { libraryBuffers: 0, submits: 0 };
    const { createBuffer } = GPUDevice.prototype;
    GPUDevice.prototype.createBuffer = function (descriptor) {
      if (descriptor.label === "cell library") window.gpuWork.libraryBuffers++;
      return createBuffer.call(this, descriptor);
    };
    const { submit } = GPUQueue.prototype;
    GPUQueue.prototype.submit = function (commands) {
      window.gpuWork.submits++;
      return submit.call(this, commands);
    };
  });
  await captureFrames(page);
  await page.goto("/");

  const picker = page.getByLabel("PDK");
  await expect(picker).toHaveValue("asap7");
  await expect(page.getByRole("listitem").filter({ hasText: "LISD" })).toContainText("77 to 104");
  await expect(page.getByText("cells in 2,000 rows")).toBeVisible();
  const asap7 = await settledCell(page);

  await page.getByLabel("Cell").selectOption("INVx1_ASAP7_75t_R");
  await expect.poll(() => measureCell(page)).not.toEqual(asap7);

  await picker.selectOption("sg13g2");
  await expect(page.getByRole("listitem").filter({ hasText: "GatPoly" })).toBeVisible();
  const sg13g2 = await settledCell(page);
  expect(sg13g2.area).toBeGreaterThan(10_000);
  expect(sg13g2).not.toEqual(asap7);

  await picker.selectOption("asap7");
  await expect(page.getByRole("listitem").filter({ hasText: "LISD" })).toBeVisible();
  expect(await settledCell(page)).toEqual(asap7);

  expect(downloads).toEqual(["/pdks/asap7/cells.gds.gz", "/pdks/sg13g2/cells.gds.gz"]);
  // Slow frames are smoothed a moment after the camera stops.
  await page.waitForTimeout(500);
  const work = await page.evaluate(() => ({ ...window.gpuWork }));
  // Four buffers for each PDK.
  expect(work.libraryBuffers).toBe(8);

  await page.waitForTimeout(500);
  expect(await page.evaluate(() => window.gpuWork.submits)).toBe(work.submits);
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
