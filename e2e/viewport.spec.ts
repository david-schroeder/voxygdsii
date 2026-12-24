import { existsSync } from "node:fs";
import { gzipSync } from "node:zlib";

import { expect, test, type Page } from "@playwright/test";

import { gdsFile, rect, reference } from "../src/gds/test-file";
import { captureFrames, warmUpGpu } from "./gpu";

declare global {
  interface Window {
    gpuWork: { libraryBuffers: number; submits: number };
    savedFrame: ImageData;
  }
}

const CENTER = { x: 500, y: 350 };
const GCD = "/pdks/asap7/designs/gcd.gds.gz";
/** Without the file, the viewer shows random cells first. */
const hasGcd = existsSync(`public${GCD}`);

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

/** Waits until the camera has stopped moving and the image is finished. */
async function settle(page: Page) {
  await expect(page.getByLabel("3D viewport")).toHaveAttribute("aria-busy", "false");
}

async function settledCell(page: Page) {
  await settle(page);
  return measureCell(page);
}

/** The average difference between this frame and the saved one, from 0 to 255. */
function differenceFromSaved(page: Page) {
  return page.evaluate(async () => {
    const { data } = await window.readFrame();
    const sum = data.reduce((sum, v, i) => sum + Math.abs(v - window.savedFrame.data[i]), 0);
    return sum / data.length;
  });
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
  await page.getByLabel("Layout").selectOption("INVx1_ASAP7_75t_R");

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

test("shows a layout, switches layouts and PDKs, loads each file once, rests when idle", async ({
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
  const summary = page.locator("footer");
  await expect(summary).toContainText(hasGcd ? "1,432 cells in 52 rows" : "cells in 10 rows");
  if (hasGcd) await expect(summary).toContainText("33,861 wires and vias");
  await expect(summary).not.toContainText("not shown");
  await settle(page);
  await page.evaluate(async () => {
    window.savedFrame = await window.readFrame();
  });

  await page.getByLabel("Layout").selectOption("INVx1_ASAP7_75t_R");
  await expect.poll(() => differenceFromSaved(page)).toBeGreaterThan(10);

  await picker.selectOption("sg13g2");
  await expect(page.getByRole("listitem").filter({ hasText: "GatPoly" })).toBeVisible();
  await expect(summary).toContainText("cells in 10 rows");
  await settle(page);
  expect(await differenceFromSaved(page)).toBeGreaterThan(10);

  await picker.selectOption("asap7");
  await expect(page.getByRole("listitem").filter({ hasText: "LISD" })).toBeVisible();
  await settle(page);
  expect(await differenceFromSaved(page)).toBeLessThan(1);

  expect(downloads.sort()).toEqual([
    "/pdks/asap7/cells.gds.gz",
    ...(hasGcd ? [GCD] : []),
    "/pdks/sg13g2/cells.gds.gz",
  ]);
  const work = await page.evaluate(() => ({ ...window.gpuWork }));
  // Five buffers for each PDK, and for the design, which brings its own cells.
  expect(work.libraryBuffers).toBe(hasGcd ? 15 : 10);

  await page.waitForTimeout(500);
  expect(await page.evaluate(() => window.gpuWork.submits)).toBe(work.submits);
});

test("opens the user's own files, picked or dropped, and explains what it can't read", async ({
  page,
}) => {
  await warmUpGpu(page);
  await captureFrames(page);
  await page.goto("/");
  const summary = page.locator("footer");
  const layouts = page.getByLabel("Layout");
  const input = page.getByLabel("GDSII file");
  await expect(summary).toContainText("cells in");
  await page.getByLabel("PDK").selectOption("asap7");

  // Metal of SG13G2 without any standard cells, while ASAP7 is chosen.
  const block = gdsFile({ block: [rect(8, 0, 0, 5000, 5000), rect(10, 2000, -3000, 3000, 9000)] });
  const buffer = Buffer.from(block);
  await input.setInputFiles({ name: "block.gds", mimeType: "", buffer });
  await expect(summary).toContainText("2 wires and vias");
  await expect(summary).not.toContainText("cells in");
  await expect(page.getByLabel("PDK")).toHaveValue("sg13g2");
  await expect(layouts.locator("option:checked")).toHaveText("block.gds");
  await settle(page);
  await page.evaluate(async () => {
    window.savedFrame = await window.readFrame();
  });

  const problem = page.getByRole("alert").filter({ hasText: "notes.gds" });
  await input.setInputFiles({ name: "notes.gds", mimeType: "", buffer: Buffer.from("Hello") });
  await expect(problem).toContainText("This is not a GDSII file");
  expect(await differenceFromSaved(page)).toBe(0);

  await layouts.selectOption("random");
  await expect(problem).toBeHidden();
  await expect(summary).toContainText("cells in 10 rows");
  await settle(page);
  expect(await differenceFromSaved(page)).toBeGreaterThan(10);
  await layouts.selectOption("file");
  await expect(summary).toContainText("2 wires and vias");
  await settle(page);
  expect(await differenceFromSaved(page)).toBeLessThan(1);

  const transfer = await page.evaluateHandle(
    (bytes) => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([Uint8Array.from(bytes)], "dropped.gds.gz"));
      return transfer;
    },
    [...gzipSync(gdsFile({ block: [rect(20, 0, 0, 900, 72)] }))],
  );
  await page.locator("canvas").first().dispatchEvent("drop", { dataTransfer: transfer });
  await expect(summary).toContainText("1 wires and vias");
  await expect(page.getByLabel("PDK")).toHaveValue("asap7");
  await expect(layouts.locator("option:checked")).toHaveText("dropped.gds.gz");
});

test("keeps the color of metal when zooming out to where maps replace the shapes", async ({
  page,
}) => {
  await warmUpGpu(page);
  await captureFrames(page);
  await page.goto("/");
  await expect(page.locator("footer")).toContainText("cells in");
  // A plate of ASAP7's M4 that fills the view at first.
  const buffer = Buffer.from(gdsFile({ plate: [rect(40, 0, 0, 40_000, 40_000)] }));
  await page.getByLabel("GDSII file").setInputFiles({ name: "plate.gds", mimeType: "", buffer });
  // The design before it has cells, and the number of its wires can end in 1, too.
  await expect(page.locator("footer")).not.toContainText("cells in");
  await expect(page.locator("footer")).toContainText("1 wires and vias");
  const colorAtCenter = () =>
    page.evaluate(async () => {
      const { data, width, height } = await window.readFrame();
      const at = (Math.floor(height / 2) * width + Math.floor(width / 2)) * 4;
      return [...data.slice(at, at + 3)];
    });
  await settle(page);
  const near = await colorAtCenter();

  await page.mouse.move(CENTER.x, CENTER.y);
  await page.mouse.wheel(0, 3000);
  const plate = await settledCell(page);
  expect(plate.area).toBeGreaterThan(5_000);
  expect(plate.area).toBeLessThan(100_000);
  const far = await colorAtCenter();
  far.forEach((value, i) => expect(Math.abs(value - near[i])).toBeLessThan(4));
});

test("opens designs with millions of shapes, which several workers read", async ({ page }) => {
  await warmUpGpu(page);
  await captureFrames(page);
  await page.goto("/");
  const summary = page.locator("footer");
  await expect(summary).toContainText("cells in");
  // A via with metal on both ends, 1000 x 1400 times.
  const via = [19, 21, 20].map((layer) => rect(layer, -36, -36, 36, 36));
  const grid = reference("VIA", 180, 180, { grid: [1000, 1400, 144, 1080] });
  const buffer = Buffer.from(gdsFile({ VIA: via, top: [grid] }, 0.25));
  await page.getByLabel("GDSII file").setInputFiles({ name: "vias.gds", mimeType: "", buffer });
  await expect(summary).toContainText("4,200,000 wires and vias");
  expect((await settledCell(page)).area).toBeGreaterThan(10_000);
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
