import { existsSync, readFileSync } from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";
import { expect, test, type Page } from "@playwright/test";

import {
  cellStart,
  cellEnd,
  END,
  gdsFile,
  label,
  named,
  polygon,
  rect,
  reference,
} from "../src/gds/test-file";
import { captureFrames, warmUpGpu } from "./gpu";

declare global {
  interface Window {
    gpuWork: { libraryBuffers: number; submits: number };
    savedFrame: ImageData;
    savedFrames: ImageData[];
    isSlow: boolean;
    isBroken?: boolean;
  }
}

/** Where the 3D view starts. Next to it are the settings. */
const LEFT = 272;
const CENTER = { x: LEFT + 500, y: 350 };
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
    const { x } = document.querySelector("canvas")!.getBoundingClientRect();
    return { area, x: x + (left + right) / 2, y: (top + bottom) / 2 };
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

function colorAtCenter(page: Page) {
  return page.evaluate(async () => {
    const { data, width, height } = await window.readFrame();
    const at = (Math.floor(height / 2) * width + Math.floor(width / 2)) * 4;
    return [...data.slice(at, at + 3)];
  });
}

/** The average difference between this frame and the saved one, from 0 to 255. */
function differenceFromSaved(page: Page) {
  return page.evaluate(async () => {
    const { data } = await window.readFrame();
    const sum = data.reduce((sum, v, i) => sum + Math.abs(v - window.savedFrame.data[i]), 0);
    return sum / data.length;
  });
}

/** How many pixels are as in the saved frame, give or take a bit, and how many changed a lot. */
function compareWithSaved(page: Page, tolerance = 0) {
  return page.evaluate(async (tolerance) => {
    const { data } = await window.readFrame();
    const before = window.savedFrame.data;
    const counts = { same: 0, darker: 0, brighter: 0 };
    for (let i = 0; i < data.length; i += 4) {
      const [now, then] = [data, before].map((of) => of[i] + of[i + 1] + of[i + 2]);
      // The background is as dark as that anyway.
      if (then < 150) continue;
      if (Math.abs(now - then) <= tolerance) counts.same++;
      else if (now < then / 2) counts.darker++;
      else if (now > then + 40) counts.brighter++;
    }
    return counts;
  }, tolerance);
}

const statistics = (page: Page) => page.getByRole("complementary", { name: "Statistics" });

/** A number in the panel with statistics, or in a part of it. */
function fact(page: Page, name: string, part = statistics(page)) {
  const term = page.getByRole("term").filter({ hasText: new RegExp(`^${name}$`) });
  return part.locator("dl > div", { has: term }).getByRole("definition");
}

const INVERTER = "INVx1_ASAP7_75t_R";

/** A file with ASAP7's inverter, copied from the library, besides other cells. */
function withInverter(cells: Record<string, number[][]>): Buffer {
  const library = gunzipSync(readFileSync("public/pdks/asap7/cells.gds.gz"));
  const start = library.indexOf(Buffer.from(cellStart(INVERTER)));
  const inverter = library.subarray(start, library.indexOf(Buffer.from(cellEnd), start));
  const file = gdsFile(cells, 0.25);
  const end = gdsFile({}).length - END.length;
  return Buffer.concat([file.slice(0, end), inverter, file.slice(end)]);
}

const toolBar = (page: Page) => page.getByRole("toolbar", { name: "Tools" });
const button = (page: Page, name: string) =>
  toolBar(page).getByRole("button", { name, exact: true });

/** Without a tool, nothing lights up where the mouse is. */
const turnOffTool = (page: Page) => button(page, "Net").click();
/** Moves the mouse off the image, so that it doesn't point at anything. */
const pointAway = (page: Page) => page.mouse.move(LEFT + 1200, 350);

/** Selects one more, or deselects it if it was selected. */
async function selectMore(page: Page, x = CENTER.x, y = CENTER.y) {
  await page.keyboard.down("Shift");
  await page.mouse.click(x, y);
  await page.keyboard.up("Shift");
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
    if (message.type() === "error") problems.push(`${message.text()} ${message.location().url}`);
  });

  await captureFrames(page);
  await page.goto("/");
  await expect(page.getByTestId("gpu")).not.toBeEmpty();
  await page.getByLabel("Layout").selectOption("INVx1_ASAP7_75t_R");

  const initial = await settledCell(page);
  expect(initial.area).toBeGreaterThan(10_000);
  // Perspective makes the near corner reach further out, so the outline of a centered
  // cell is not centered itself. This is where its bounding box projects to.
  expect(Math.abs(initial.x - (LEFT + 474))).toBeLessThan(15);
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
  await expect(fact(page, "Rows")).toHaveText(hasGcd ? "52" : "10");
  if (hasGcd) {
    await expect(fact(page, "Standard cells")).toHaveText("1,432");
    await expect(fact(page, "Shapes outside cells")).toHaveText("33,861");
  }
  await expect(statistics(page)).not.toContainText("not shown");
  await settle(page);
  await page.evaluate(async () => {
    window.savedFrame = await window.readFrame();
  });

  await page.getByLabel("Layout").selectOption("INVx1_ASAP7_75t_R");
  await expect.poll(() => differenceFromSaved(page)).toBeGreaterThan(10);

  await picker.selectOption("sg13g2");
  await expect(page.getByRole("listitem").filter({ hasText: "GatPoly" })).toBeVisible();
  await expect(fact(page, "Rows")).toHaveText("10");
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
  const layouts = page.getByLabel("Layout");
  const input = page.getByLabel("GDSII file");
  await expect(fact(page, "Standard cells")).toBeVisible();
  await page.getByLabel("PDK").selectOption("asap7");

  // Metal of SG13G2 without any standard cells, while ASAP7 is chosen.
  const block = gdsFile({ block: [rect(8, 0, 0, 5000, 5000), rect(10, 2000, -3000, 3000, 9000)] });
  const buffer = Buffer.from(block);
  await input.setInputFiles({ name: "block.gds", mimeType: "", buffer });
  await expect(fact(page, "Shapes outside cells")).toHaveText("2");
  await expect(fact(page, "Standard cells")).toBeHidden();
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
  await expect(fact(page, "Rows")).toHaveText("10");
  await settle(page);
  expect(await differenceFromSaved(page)).toBeGreaterThan(10);
  await layouts.selectOption("file");
  await expect(fact(page, "Shapes outside cells")).toHaveText("2");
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
  await expect(fact(page, "Shapes outside cells")).toHaveText("1");
  await expect(page.getByLabel("PDK")).toHaveValue("asap7");
  await expect(layouts.locator("option:checked")).toHaveText("dropped.gds.gz");
});

test("keeps the color of metal when zooming out to where maps replace the shapes", async ({
  page,
}) => {
  await warmUpGpu(page);
  await captureFrames(page);
  await page.goto("/");
  await expect(fact(page, "Standard cells")).toBeVisible();
  await turnOffTool(page);
  // A plate of ASAP7's M4 that fills the view at first.
  const buffer = Buffer.from(gdsFile({ plate: [rect(40, 0, 0, 40_000, 40_000)] }));
  await page.getByLabel("GDSII file").setInputFiles({ name: "plate.gds", mimeType: "", buffer });
  await expect(fact(page, "Shapes outside cells")).toHaveText("1");
  await settle(page);
  const near = await colorAtCenter(page);

  await page.mouse.move(CENTER.x, CENTER.y);
  await page.mouse.wheel(0, 3000);
  const plate = await settledCell(page);
  expect(plate.area).toBeGreaterThan(5_000);
  expect(plate.area).toBeLessThan(100_000);
  const far = await colorAtCenter(page);
  far.forEach((value, i) => expect(Math.abs(value - near[i])).toBeLessThan(4));
});

// Half of the cells are in rows that are 81 nm off those of the others, or each row is off all others.
for (const [name, step] of [
  ["in other rows", 0],
  ["off the rows", 1],
] as const) {
  test(`shows cells above other layers, near and far, also ${name}`, async ({ page }) => {
    await warmUpGpu(page);
    await captureFrames(page);
    await page.goto("/");
    await expect(fact(page, "Standard cells")).toBeVisible();
    // ASAP7's STI lies below everything, like the outline of an SRAM. The cells are one site wide and
    // full of M1.
    const outline = [0, 0, 54, 270] as const;
    const [width, height] = [740, 148];
    const half = (y: number, step: number) =>
      Array.from({ length: height / 2 }, (_, i) =>
        reference("FULL", 0, y + i * (270 + step), { grid: [width, 1, 54, 270] }),
      );
    const buffer = Buffer.from(
      gdsFile({
        FULL: [rect(100, ...outline), rect(19, ...outline)],
        top: [
          rect(100, -500, -500, 40_460, 40_541),
          ...half(0, 0),
          ...half((height / 2) * 270 + 81, step),
        ],
      }),
    );
    await page.getByLabel("GDSII file").setInputFiles({ name: "rows.gds", mimeType: "", buffer });
    await expect(fact(page, "Standard cells")).toHaveText((width * height).toLocaleString("en-US"));
    const offRows = fact(page, "Cells off the rows");
    if (step === 0) await expect(offRows).toHaveCount(0);
    else await expect(offRows).toHaveText(((width * height) / 2).toLocaleString("en-US"));
    const colors = async () => {
      await settle(page);
      return page.evaluate(async () => {
        const { data, width, height } = await window.readFrame();
        return [-20, 20].map((dy) => {
          const at = (Math.floor(height / 2 + dy) * width + Math.floor(width / 2)) * 4;
          return [...data.slice(at, at + 3)];
        });
      });
    };
    const near = await colors();
    // Cells can be selected in both halves.
    await page.keyboard.press("c");
    const selected = page.getByRole("region", { name: "Selection" });
    const positions = [];
    for (const y of [CENTER.y - 60, CENTER.y + 60]) {
      await page.mouse.click(CENTER.x, y);
      await expect(fact(page, "Standard cell", selected)).toHaveText("FULL");
      positions.push(await fact(page, "Position", selected).innerText());
    }
    expect(positions[0]).not.toBe(positions[1]);
    await page.keyboard.press("Escape");

    await page.mouse.move(CENTER.x, CENTER.y);
    await page.mouse.wheel(0, 3000);
    const far = await colors();
    for (const color of [...near, ...far]) {
      color.forEach((value, i) => expect(Math.abs(value - near[0][i])).toBeLessThan(6));
    }
  });
}

test("hides layers near and far, and keeps them hidden in other layouts", async ({ page }) => {
  await warmUpGpu(page);
  await captureFrames(page);
  await page.goto("/");
  await expect(fact(page, "Standard cells")).toBeVisible();
  await turnOffTool(page);
  // Plates of ASAP7's M5 and M4, one above the other.
  const plates = [50, 40].map((layer) => rect(layer, 0, 0, 40_000, 40_000));
  const buffer = Buffer.from(gdsFile({ plates }));
  await page.getByLabel("GDSII file").setInputFiles({ name: "plates.gds", mimeType: "", buffer });
  await expect(fact(page, "Shapes outside cells")).toHaveText("2");
  const center = async () => {
    await settle(page);
    return colorAtCenter(page);
  };
  const isClose = (a: number[], b: number[]) => a.every((value, i) => Math.abs(value - b[i]) < 4);
  const layer = (name: string) => page.getByRole("checkbox", { name, exact: true });

  const near = { M5: await center(), M4: [0], nothing: [0] };
  await layer("M5").uncheck();
  near.M4 = await center();
  await layer("M4").uncheck();
  near.nothing = await center();
  expect(isClose(near.M5, near.M4)).toBe(false);
  expect(near.nothing).toEqual([14, 17, 22]);

  await page.mouse.move(CENTER.x, CENTER.y);
  await page.mouse.wheel(0, 3000);
  expect(await center()).toEqual(near.nothing);
  await layer("M4").check();
  expect(isClose(await center(), near.M4)).toBe(true);
  await page.getByRole("button", { name: "Show all" }).click();
  expect(isClose(await center(), near.M5)).toBe(true);

  await page.getByRole("listitem").filter({ hasText: "M4" }).hover();
  await page.getByRole("button", { name: "Show only M4" }).click();
  expect(isClose(await center(), near.M4)).toBe(true);
  await page.getByLabel("Layout").selectOption("INVx1_ASAP7_75t_R");
  await expect(fact(page, "Standard cells")).toHaveText("1");
  await expect(layer("Gate")).not.toBeChecked();
  expect((await settledCell(page)).area).toBe(0);
  await layer("Gate").check();
  expect((await settledCell(page)).area).toBeGreaterThan(1_000);
  await page.getByLabel("PDK").selectOption("sg13g2");
  await expect(layer("GatPoly")).toBeChecked();
});

test("shows the same from afar, no matter which layers were hidden before", async ({ page }) => {
  await warmUpGpu(page);
  await captureFrames(page);
  await page.goto("/");
  await expect(fact(page, "Standard cells")).toBeVisible();
  await turnOffTool(page);
  // Stripes of M3 to M6, side by side, and vias between M4 and M5. Those only have a map if metal is hidden.
  const stripes = [30, 40, 50, 60].flatMap((layer, i) =>
    [0, 1, 2].map((k) => {
      const left = (i + k * 4) * 10_000;
      return rect(layer, left, 0, left + 8000, 120_000);
    }),
  );
  const vias = Array.from({ length: 400 }, (_, i) => {
    const [x, y] = [10_000 + (i % 20) * 400, Math.floor(i / 20) * 6000];
    return rect(45, x, y, x + 96, y + 96);
  });
  const buffer = Buffer.from(gdsFile({ stripes: [...stripes, ...vias] }));
  await page.getByLabel("GDSII file").setInputFiles({ name: "stripes.gds", mimeType: "", buffer });
  await expect(fact(page, "Shapes outside cells")).toHaveText(/^4\d\d$/);
  await page.mouse.move(CENTER.x, CENTER.y);
  await page.mouse.wheel(0, 1500);
  await settle(page);
  const save = () =>
    page.evaluate(async () => {
      window.savedFrame = await window.readFrame();
    });
  const toggle = async (...names: string[]) => {
    for (const name of names) {
      await page.getByRole("checkbox", { name, exact: true }).click();
      await settle(page);
    }
  };

  await save();
  await toggle("M4");
  expect(await differenceFromSaved(page)).toBeGreaterThan(1);
  await toggle("M6", "M4", "M5", "M3", "M6", "M5", "M3");
  expect(await differenceFromSaved(page)).toBeLessThan(0.01);

  // All others are hidden at once, and come back one by one.
  await toggle("M5");
  await save();
  await page.getByRole("button", { name: "Hide all" }).click();
  await settle(page);
  expect(await differenceFromSaved(page)).toBeGreaterThan(1);
  await toggle("M6", "V4", "M3", "M4");
  expect(await differenceFromSaved(page)).toBeLessThan(0.01);
});

test("tells what a clicked shape is, and highlights it until it is deselected", async ({
  page,
}) => {
  await warmUpGpu(page);
  await captureFrames(page);
  await page.goto("/");
  await expect(fact(page, "Standard cells")).toBeVisible();
  // A small plate of ASAP7's M5 above the middle of a large one of M4.
  const plates = [
    named("clk", rect(50, 16_000, 16_000, 24_000, 24_000)),
    named("data[3]", rect(40, 0, 0, 40_000, 40_000)),
  ];
  const buffer = Buffer.from(gdsFile({ plates }));
  await page.getByLabel("GDSII file").setInputFiles({ name: "plates.gds", mimeType: "", buffer });
  await expect(fact(page, "Shapes outside cells")).toHaveText("2");
  await settle(page);
  await page.evaluate(async () => {
    window.savedFrame = await window.readFrame();
  });
  const selected = page.getByRole("region", { name: "Selection" });
  const known = (name: string) => fact(page, name, selected);
  const hint = selected.getByText("Click to select what is highlighted.");
  await expect(hint).toBeVisible();

  // Without a tool, clicks don't select anything.
  await turnOffTool(page);
  await page.mouse.click(CENTER.x, CENTER.y);
  await expect(hint).toBeVisible();
  expect(await differenceFromSaved(page)).toBeLessThan(0.0001);
  await button(page, "Net").click();
  await page.mouse.click(CENTER.x, CENTER.y);
  await expect(known("Layer")).toHaveText("M5");
  await expect(known("Net")).toHaveText("clk");
  await expect(known("Size")).toHaveText("8 µm × 8 µm");
  await expect(known("Position")).toHaveText("16 µm, 16 µm");
  await expect(hint).toBeHidden();
  // The highlight is drawn although the image was finished before.
  await expect.poll(() => differenceFromSaved(page)).toBeGreaterThan(1);

  await page.keyboard.press("Escape");
  await expect(hint).toBeVisible();
  await pointAway(page);
  await settle(page);
  // The first image after loading can start with maps, so a few values can be off by one.
  expect(await differenceFromSaved(page)).toBeLessThan(0.0001);
  // Clicks on the background deselect everything, but not with Shift.
  const background = [CENTER.x, 10] as const;
  await page.mouse.click(CENTER.x, CENTER.y);
  await selectMore(page, ...background);
  await expect(known("Layer")).toHaveText("M5");
  await page.mouse.click(...background);
  await expect(hint).toBeVisible();
  // Without M5, the same place has M4. Hiding that as well leaves nothing to select.
  const layer = (name: string) => page.getByRole("checkbox", { name, exact: true });
  await layer("M5").uncheck();
  await page.mouse.click(CENTER.x, CENTER.y);
  await expect(known("Net")).toHaveText("data[3]");
  await layer("M4").uncheck();
  await expect(hint).toBeVisible();
  await page.mouse.click(CENTER.x, CENTER.y);
  await expect(hint).toBeVisible();
  // Moving the camera is not a click, and keeps what is selected.
  await page.getByRole("button", { name: "Show all" }).click();
  await drag(page, "left", 60, 0);
  await expect(hint).toBeVisible();
  await page.mouse.click(CENTER.x, CENTER.y);
  await expect(known("Layer")).toHaveText("M5");
  await drag(page, "left", 60, 0);
  await expect(known("Layer")).toHaveText("M5");
  await page.getByRole("button", { name: "Deselect" }).click();
  await expect(hint).toBeVisible();
});

test("highlights the whole net of a clicked shape", async ({ page }) => {
  await warmUpGpu(page);
  await captureFrames(page);
  await page.goto("/");
  await expect(fact(page, "Standard cells")).toBeVisible();
  // A plate on ASAP7's M5 is connected to one of two on M4 below it.
  const plates = [
    named("clk", rect(50, 16_000, 16_000, 24_000, 24_000)),
    rect(45, 18_000, 18_000, 19_000, 19_000),
    named("clk", rect(40, 0, 0, 20_000, 40_000)),
    named("data", rect(40, 21_000, 0, 40_000, 40_000)),
  ];
  const buffer = Buffer.from(gdsFile({ plates }));
  await page.getByLabel("GDSII file").setInputFiles({ name: "net.gds", mimeType: "", buffer });
  await expect(fact(page, "Shapes outside cells")).toHaveText("4");
  await settle(page);
  await page.evaluate(async () => {
    window.savedFrame = await window.readFrame();
  });
  const selected = page.getByRole("region", { name: "Selection" });

  // What the mouse points at gets brighter, also where M5 covers it, and nothing else changes.
  const other = [CENTER.x + 290, CENTER.y + 194] as const;
  const compare = () => compareWithSaved(page);
  await page.mouse.move(...other);
  await expect.poll(async () => (await compare()).brighter).toBeGreaterThan(5000);
  await settle(page);
  const pointedAt = await compare();
  expect(pointedAt.same).toBeGreaterThan(5000);
  // Its edge is dark.
  expect(pointedAt.darker).toBeLessThan(2000);
  await expect(fact(page, "Net", selected)).toHaveCount(0);
  await pointAway(page);
  await expect.poll(async () => (await compare()).brighter).toBe(0);
  expect(await differenceFromSaved(page)).toBeLessThan(0.0001);

  await page.mouse.click(CENTER.x, CENTER.y);
  await expect(fact(page, "Net", selected)).toHaveText("clk");
  await pointAway(page);
  await settle(page);
  const net = await compare();
  // The plate on M4 stays as it is, and the other one gets darker.
  expect(net.same).toBeGreaterThan(5000);
  expect(net.darker).toBeGreaterThan(5000);
  // Pointing at what is selected changes nothing.
  await page.mouse.move(CENTER.x, CENTER.y);
  await page.waitForTimeout(200);
  expect(await compare()).toEqual(net);

  // It stays as it is while the mouse points at the other plate, so that both are bright.
  await page.mouse.move(...other);
  await expect
    .poll(async () => (await compare()).brighter)
    .toBeGreaterThan(net.brighter + net.darker * 0.95);
  expect((await compare()).same).toBeGreaterThan(net.same * 0.95);
  await expect(fact(page, "Net", selected)).toHaveText("clk");
  await pointAway(page);
  await expect.poll(compare).toEqual(net);

  // With Shift, a click selects both, and another one deselects one of them. That gets dark at once,
  // although the mouse still points at it.
  await selectMore(page, ...other);
  await expect(selected.getByRole("listitem")).toHaveCount(2);
  await expect(selected.getByRole("listitem").last()).toContainText("clk");
  // Some of the outline is dark.
  await expect.poll(async () => (await compare()).darker).toBeLessThan(net.darker * 0.05);
  await selectMore(page, ...other);
  await expect(selected.getByRole("listitem")).toHaveCount(0);
  await expect.poll(compare).toEqual(net);

  // Without the layer of the other plate, there is only what is selected.
  const m4 = page.getByRole("checkbox", { name: "M4", exact: true });
  await m4.uncheck();
  await expect(fact(page, "Net", selected)).toHaveText("clk");
  await m4.check();
  await settle(page);
  expect(await compare()).toEqual(net);

  // The rest can also vanish, so that only what is selected is left, or be nearly as bright as before.
  const opacity = page.getByRole("slider", { name: "Opacity of the rest" });
  const colorAt = (x: number, y: number) =>
    page.evaluate(
      async ([x, y]) => {
        const { data, width } = await window.readFrame();
        return [...data.slice((y * width + x) * 4, (y * width + x) * 4 + 3)];
      },
      [x - LEFT, y] as const,
    );
  const background = await colorAt(LEFT + 5, 5);
  const usual = await colorAt(...other);
  await opacity.fill("0");
  await settle(page);
  // It is made of several rays, so allow for rounding.
  for (const [i, v] of (await colorAt(...other)).entries()) {
    expect(Math.abs(v - background[i])).toBeLessThan(3);
  }
  expect((await compare()).same).toBeGreaterThan(net.same * 0.95);
  await opacity.fill("90");
  await settle(page);
  expect(Math.max(...(await colorAt(...other)))).toBeGreaterThan(Math.max(...usual) * 1.5);
  // Keys still choose tools after using the slider.
  await page.keyboard.press("s");
  await expect(button(page, "Shape")).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("n");
  await opacity.fill("30");
  await settle(page);
  expect(await compare()).toEqual(net);

  // The rest doesn't have to get darker. The selection is brighter then.
  await page.keyboard.press("d");
  await expect(button(page, "Darken rest")).toHaveAttribute("aria-pressed", "false");
  await expect
    .poll(async () => (await compare()).brighter)
    .toBeGreaterThan(net.brighter + net.same * 0.95);
  await settle(page);
  const light = await compare();
  expect(light.same).toBeGreaterThan(net.darker * 0.95);
  expect(light.darker).toBeLessThan(net.darker * 0.05);
  await button(page, "Darken rest").click();
  await expect(button(page, "Darken rest")).toHaveAttribute("aria-pressed", "true");
  await pointAway(page);
  await expect.poll(async () => (await compare()).brighter).toBe(net.brighter);
  await settle(page);
  expect(await compare()).toEqual(net);

  // The shape alone doesn't have the plate on M4 below it.
  await page.keyboard.press("s");
  await page.mouse.click(CENTER.x, CENTER.y);
  await expect(selected.getByRole("heading")).toContainText("Selected shape");
  await expect(fact(page, "Layer", selected)).toHaveText("M5");
  await expect(fact(page, "Net", selected)).toHaveCount(0);
  await pointAway(page);
  await settle(page);
  const shape = await compare();
  expect(shape.darker).toBeGreaterThan(net.darker + 5000);
  expect(shape.same).toBeLessThan(net.same - 5000);

  await page.keyboard.press("Escape");
  await settle(page);
  // The first image after loading can start with maps, so a few values can be off by one.
  expect(await differenceFromSaved(page)).toBeLessThan(0.0001);
});

test("finds standard cells below other shapes", async ({ page }) => {
  await warmUpGpu(page);
  await captureFrames(page);
  await page.goto("/");
  await expect(fact(page, "Standard cells")).toBeVisible();
  // Rows of ASAP7's inverters, copied from the library, below a plate of M4.
  const cells = Array.from({ length: 240 }, (_, i) => {
    const [x, row] = [(i % 20) * 648, Math.floor(i / 20)];
    const isFlipped = row % 2 === 1;
    const y = (row + (isFlipped ? 1 : 0)) * 1080;
    return named(`u_${i}`, reference(INVERTER, x, y, { mirrored: isFlipped }));
  });
  const plate = named("clk", rect(40, -2000, -2000, 15_000, 15_000));
  const buffer = withInverter({ top: [...cells, plate] });
  await page.getByLabel("GDSII file").setInputFiles({ name: "cells.gds", mimeType: "", buffer });
  await expect(fact(page, "Standard cells")).toHaveText("240");
  await settle(page);
  await page.evaluate(async () => {
    window.savedFrame = await window.readFrame();
  });
  const selected = page.getByRole("region", { name: "Selection" });
  const known = (name: string) => fact(page, name, selected);

  const plateArea = (await compareWithSaved(page)).same;

  // For the tool that finds nets, that is the plate.
  await page.mouse.click(CENTER.x, CENTER.y);
  await expect(known("Net")).toHaveText("clk");
  await expect(known("Layer")).toHaveText("M4");
  await page.keyboard.press("Escape");
  await pointAway(page);
  await settle(page);
  expect(await differenceFromSaved(page)).toBeLessThan(0.0001);

  // The other tool looks through it. Holding its key uses that until it is released.
  await page.mouse.move(CENTER.x, CENTER.y);
  await page.keyboard.down("c");
  await expect(button(page, "Cell")).toHaveAttribute("aria-pressed", "true");
  // The cell shows through the plate, which stays as it is.
  await expect.poll(async () => (await compareWithSaved(page)).same).toBeLessThan(plateArea - 500);
  expect((await compareWithSaved(page)).same).toBeGreaterThan(plateArea * 0.9);
  await expect(known("Standard cell")).toHaveCount(0);
  await page.mouse.down();
  await page.mouse.up();
  await expect(known("Standard cell")).toHaveText(INVERTER);
  await expect(known("Size")).toHaveText("162 nm × 270 nm");
  const name = await known("Instance").innerText();
  expect(name).toMatch(/^u_\d+$/);
  await page.keyboard.up("c");
  await expect(button(page, "Net")).toHaveAttribute("aria-pressed", "true");
  await expect.poll(async () => (await compareWithSaved(page)).brighter).toBeGreaterThan(50_000);

  // The next cell is close, and pointing at it doesn't select it.
  await page.keyboard.press("c");
  await page.mouse.move(CENTER.x + 60, CENTER.y);
  await expect(known("Instance")).toHaveText(name);
  await page.mouse.click(CENTER.x + 60, CENTER.y);
  await expect(known("Instance")).not.toHaveText(name);

  // Without the shape that was clicked, the cell is still there.
  const layer = await known("Layer").innerText();
  await page.getByRole("checkbox", { name: layer, exact: true }).uncheck();
  await expect(known("Standard cell")).toHaveText(INVERTER);
  await page.getByRole("checkbox", { name: layer, exact: true }).check();

  // More cells and a net can be selected together.
  const items = selected.getByRole("listitem");
  await selectMore(page);
  await expect(items).toHaveText([new RegExp(`^${name} `), /^u_\d+ /]);
  await expect(known("Instance")).toHaveText(name);
  await page.keyboard.press("n");
  await selectMore(page);
  await expect(items).toHaveCount(3);
  await expect(items.first()).toContainText("clk");
  await expect(known("Layer")).toHaveText("M4");
  await pointAway(page);
  // The plate covers nearly everything, and it is bright now.
  await expect.poll(async () => (await compareWithSaved(page)).darker).toBeLessThan(20_000);

  // They can be deselected in the panel, or with another click.
  await selected.getByRole("button", { name: "Deselect clk" }).click();
  await expect(items).toHaveCount(2);
  await expect.poll(async () => (await compareWithSaved(page)).darker).toBeGreaterThan(50_000);
  await page.keyboard.press("c");
  await selectMore(page);
  await expect(items).toHaveCount(0);
  await expect(known("Instance")).not.toHaveText(name);
  await selectMore(page);
  await selected.getByRole("button", { name: "Deselect all" }).click();
  await settle(page);
  expect(await differenceFromSaved(page)).toBeLessThan(0.0001);
});

test("chooses tools with keys and buttons, and moves the camera to what is selected", async ({
  page,
}) => {
  await warmUpGpu(page);
  await captureFrames(page);
  await page.goto("/");
  await expect(fact(page, "Standard cells")).toBeVisible();
  // Something small, away from the center of a large plate.
  const plates = [
    named("clk", rect(50, 21_000, 21_000, 22_000, 21_500)),
    named("data", rect(40, 0, 0, 40_000, 40_000)),
  ];
  const buffer = Buffer.from(gdsFile({ plates }));
  await page.getByLabel("GDSII file").setInputFiles({ name: "small.gds", mimeType: "", buffer });
  await expect(fact(page, "Shapes outside cells")).toHaveText("2");
  await settle(page);

  const active = toolBar(page).locator("[aria-pressed=true]");
  await expect(active).toHaveText([/^Net/, /^Darken rest/]);
  for (const [key, tools] of [
    ["s", [/^Shape/, /^Darken rest/]],
    ["s", [/^Darken rest/]],
    ["C", [/^Cell/, /^Darken rest/]],
    ["d", [/^Cell/]],
    ["d", [/^Cell/, /^Darken rest/]],
    // That is for the browser.
    ["Control+Shift+S", [/^Cell/, /^Darken rest/]],
  ] as const) {
    await page.keyboard.press(key);
    await expect(active).toHaveText([...tools]);
  }
  // Keys choose something in a menu, and work again after a click on a checkbox.
  await page.getByLabel("PDK").focus();
  await page.keyboard.press("n");
  await expect(active).toHaveText([/^Cell/, /^Darken rest/]);
  await page.getByRole("checkbox", { name: "M9", exact: true }).click();
  await page.keyboard.press("n");
  await expect(active).toHaveText([/^Net/, /^Darken rest/]);
  await button(page, "Shape").click();
  await expect(active).toHaveText([/^Shape/, /^Darken rest/]);
  await expect(button(page, "Shape")).toHaveAttribute("title", /Hold the key/);

  for (const name of ["Zoom to selection", "Clear"]) {
    await expect(button(page, name)).toBeDisabled();
  }
  await settle(page);
  await page.evaluate(async () => {
    window.savedFrame = await window.readFrame();
  });
  // Hiding the plate leaves only the small shape, and tells where that is.
  const m4 = page.getByRole("checkbox", { name: "M4", exact: true });
  await m4.uncheck();
  const before = await settledCell(page);
  expect(before.area).toBeGreaterThan(0);
  expect(before.area).toBeLessThan(5000);
  await page.mouse.click(before.x, before.y);
  const selected = page.getByRole("region", { name: "Selection" });
  await expect(fact(page, "Size", selected)).toHaveText("1 µm × 500 nm");
  await button(page, "Zoom to selection").click();
  await expect.poll(async () => (await settledCell(page)).area).toBeGreaterThan(50_000);
  const { x, y } = await settledCell(page);
  expect(Math.hypot(x - CENTER.x, y - CENTER.y)).toBeLessThan(60);
  await button(page, "Clear").click();
  await expect(button(page, "Clear")).toBeDisabled();
  await m4.check();
  // This does nothing without a selection.
  await page.keyboard.press("f");
  await page.keyboard.press("r");
  await pointAway(page);
  await settle(page);
  await expect.poll(() => differenceFromSaved(page)).toBeLessThan(0.0001);

  // In a narrow window, the tools take several lines.
  await page.setViewportSize({ width: 700, height: 500 });
  for (const name of ["Shape", "Darken rest", "Reset view"]) {
    await expect(button(page, name)).toBeInViewport({ ratio: 1 });
    await button(page, name).click({ trial: true });
  }
  await expect(page.getByLabel("PDK")).toBeInViewport({ ratio: 1 });
});

test("shows what is connected to a cell, and grows the selection along nets", async ({ page }) => {
  await warmUpGpu(page);
  await captureFrames(page);
  await page.goto("/");
  await expect(fact(page, "Standard cells")).toBeVisible();
  // Seven of ASAP7's inverters in a row. The first one drives three, and the last of those the rest.
  const nets = { n1: [0, 1, 2, 3], n2: [3, 4, 5, 6] };
  const [input, output] = [
    [188, 546],
    [542, 458],
  ];
  const around = (layer: number, x: number, y: number, size: number) =>
    rect(layer, x - size, y - size, x + size, y + size);
  const wires = Object.entries(nets).flatMap(([name, ends], i) => {
    const line = 1400 + i * 200;
    const places = ends.map((cell, i) => {
      const [x, y] = i === 0 ? output : input;
      return [cell * 648 + x, y];
    });
    const across = places.map(([x]) => x);
    return [
      ...places.flatMap(([x, y]) => [
        ...[around(21, x, y, 8), around(20, x, y, 8), around(25, x, y, 8)],
        ...[rect(30, x - 20, y - 20, x + 20, line + 20), around(35, x, line, 20)],
      ]),
      named(
        name,
        rect(40, Math.min(...across) - 20, line - 20, Math.max(...across) + 20, line + 20),
      ),
    ];
  });
  const cells = Array.from({ length: 7 }, (_, i) =>
    named(`u_${i}`, reference(INVERTER, i * 648, 0)),
  );
  // As much below the cells as above them, so that they are in the middle.
  const below = rect(40, 0, -540, 96, -500);
  const buffer = withInverter({ top: [...cells, ...wires, below] });
  await page.getByLabel("GDSII file").setInputFiles({ name: "chain.gds", mimeType: "", buffer });
  await expect(fact(page, "Standard cells")).toHaveText("7");
  await settle(page);

  const selected = page.getByRole("region", { name: "Selection" });
  const list = selected.getByRole("list", { name: "Connected" });
  const [drivers, loads] = [/^Drivers/, /^Loads/].map((name) =>
    toolBar(page).getByRole("button", { name }),
  );
  const pick = async () => {
    await page.keyboard.press("Escape");
    await page.mouse.click(CENTER.x, CENTER.y);
    await expect(fact(page, "Instance", selected)).toHaveText("u_3");
  };
  await expect(loads).toBeDisabled();
  await page.keyboard.press("c");
  await pick();
  await expect(drivers).toHaveText(/\+1 /);
  await expect(loads).toHaveText(/\+3 /);
  await expect(list).toHaveCount(0);

  // What is connected gets brighter, but not as bright as if it were selected.
  await pointAway(page);
  await settle(page);
  await page.evaluate(async () => {
    window.savedFrame = await window.readFrame();
  });
  await page.keyboard.press("x");
  await expect(list.getByRole("listitem")).toHaveText([/^Y.*n2/, /^A.*n1/]);
  await settle(page);
  expect(await differenceFromSaved(page)).toBeGreaterThan(0.05);
  await page.keyboard.press("x");
  await expect(list).toHaveCount(0);
  await settle(page);
  expect(await differenceFromSaved(page)).toBeLessThan(0.01);
  await page.keyboard.press("x");

  // Only the driver is added, and not what else it goes to.
  await page.keyboard.press("q");
  await expect(selected.getByRole("heading").first()).toHaveText(/^3 selected/);
  for (const name of ["u_0", "u_3", "n1"]) {
    await expect(
      selected.getByRole("button", { name: `Deselect ${name}`, exact: true }),
    ).toBeVisible();
  }
  // Nothing drives the net at its input.
  await expect(drivers).toHaveText(/\+1 net /);
  await loads.click();
  // The other two at n1 as well.
  await expect(selected.getByRole("heading").first()).toHaveText(/^9 selected/);

  // With a lower limit, it asks first.
  const settings = page.getByRole("region", { name: "Nets" });
  const limit = settings.getByRole("spinbutton", { name: "Ask before adding more than" });
  await limit.fill("0");
  await expect(limit).toHaveJSProperty("validity.valid", false);
  await limit.fill("2");
  await limit.blur();
  await pick();
  await expect(loads).toHaveText(/>2 /);
  await page.keyboard.press("e");
  const question = page.getByRole("status");
  await expect(question).toHaveText(/^This adds 3 cells/);
  await expect(fact(page, "Instance", selected)).toHaveText("u_3");
  await page.keyboard.press("e");
  await expect(selected.getByRole("heading").first()).toHaveText(/^5 selected/);
  await expect(question).toHaveCount(0);

  // A net can be selected in the list, and then be excluded.
  await pick();
  await list.getByRole("button", { name: /n2/ }).click();
  await expect(fact(page, "Net", selected)).toHaveText("n2");
  await expect(list.getByRole("listitem")).toHaveCount(4);
  await selected.getByRole("button", { name: "Don’t follow it" }).click();
  await pick();
  await expect(loads).toBeDisabled();
  await expect(drivers).toBeEnabled();
  await settings.getByRole("button", { name: "Follow n2 again" }).click();
  await expect(loads).toBeEnabled();

  await page.reload();
  await expect(limit).toHaveValue("2");
});

test("highlights a whole supply, which is too large to follow, near and far", async ({ page }) => {
  await warmUpGpu(page);
  await captureFrames(page);
  await page.goto("/");
  await expect(fact(page, "Standard cells")).toBeVisible();
  // As above, but with 4000 vias on each plate of M4. The right one only has a label.
  const vias = (x: number) =>
    Array.from({ length: 4000 }, (_, i) => {
      const [left, bottom] = [x + (i % 40) * 400, 200 + Math.floor(i / 40) * 398];
      return rect(45, left, bottom, left + 100, bottom + 100);
    });
  const plates = [
    named("VDD", rect(50, 16_000, 16_000, 24_000, 24_000)),
    ...[rect(40, 0, 0, 20_000, 40_000), ...vias(200)],
    ...[rect(40, 21_000, 0, 40_000, 40_000), label(40, 251, 30_000, 8000, "VSS"), ...vias(24_100)],
    rect(45, 18_000, 18_000, 19_000, 19_000),
  ];
  const buffer = Buffer.from(gdsFile({ plates }));
  await page.getByLabel("GDSII file").setInputFiles({ name: "supply.gds", mimeType: "", buffer });
  await expect(fact(page, "Shapes outside cells")).toHaveText("8,004");
  const selected = page.getByRole("region", { name: "Selection" });
  const m5 = page.getByRole("checkbox", { name: "M5", exact: true });
  const maps = statistics(page)
    .getByRole("row", { name: /^Distant views/ })
    .first();
  const usedMemory = () => maps.innerText();

  // Close shapes come from the lists of the rays, and distant ones from maps.
  for (const { zoom, area, other } of [
    { zoom: 0, area: 5000, other: [290, 194] },
    { zoom: 3000, area: 500, other: [50, 15] },
  ]) {
    await page.mouse.move(CENTER.x, CENTER.y);
    await page.mouse.wheel(0, zoom);
    await page.waitForTimeout(300);
    await pointAway(page);
    await settle(page);
    const memory = await usedMemory();
    await page.evaluate(async () => {
      window.savedFrame = await window.readFrame();
    });
    const compare = () => compareWithSaved(page, 6);
    // All of it gets brighter as soon as the mouse is there, and the other supply stays as it is.
    await page.mouse.move(CENTER.x, CENTER.y);
    await expect.poll(async () => (await compare()).brighter).toBeGreaterThan(area);
    await settle(page);
    const pointedAt = await compare();
    expect(pointedAt.darker).toBeLessThan(area / 2);
    expect(pointedAt.same).toBeGreaterThan(area);

    await page.mouse.click(CENTER.x, CENTER.y);
    await expect(fact(page, "Net", selected)).toHaveText("VDD");
    await expect(selected.getByRole("paragraph")).toHaveCount(0);
    await expect.poll(async () => (await compare()).darker).toBeGreaterThan(area);
    // At first, it is only the shape that was clicked.
    await expect.poll(async () => (await compare()).same).toBeGreaterThan(area);
    await settle(page);
    const { same, darker } = await compare();
    expect(same).toBeGreaterThan(area);

    // Pointing at the other supply highlights both.
    const there = [CENTER.x + other[0], CENTER.y + other[1]] as const;
    await page.mouse.move(...there);
    await expect.poll(async () => (await compare()).same).toBeGreaterThan(same + darker * 0.8);
    await expect(fact(page, "Net", selected)).toHaveText("VDD");
    await pointAway(page);
    await expect.poll(async () => (await compare()).darker).toBeGreaterThan(darker * 0.95);

    // Without darkening, the selection is as bright as when the mouse was there.
    await page.keyboard.press("d");
    await expect
      .poll(async () => (await compare()).brighter)
      .toBeGreaterThan(pointedAt.brighter * 0.9);
    await page.keyboard.press("d");

    // It is what was darker before. The shape that was clicked is brighter.
    await page.mouse.click(...there);
    await expect(fact(page, "Net", selected)).toHaveText("VSS");
    await expect
      .poll(async () => {
        const { same, brighter } = await compare();
        return same + brighter;
      })
      .toBeGreaterThan(darker * 0.8);

    // A layer can be hidden meanwhile.
    await m5.uncheck();
    await expect(fact(page, "Net", selected)).toHaveText("VSS");
    await m5.check();
    await page.keyboard.press("Escape");
    await settle(page);
    expect(await differenceFromSaved(page)).toBeLessThan(0.01);
    await expect.poll(usedMemory).toBe(memory);
  }
});

test("shows all of a supply where what covers it has faded away, near and far", async ({
  page,
}) => {
  await warmUpGpu(page);
  await captureFrames(page);
  await page.goto("/");
  await expect(fact(page, "Standard cells")).toBeVisible();
  const vias = Array.from({ length: 4000 }, (_, i) => {
    const [x, y] = [200 + (i % 40) * 400, 200 + Math.floor(i / 40) * 398];
    return rect(35, x, y, x + 100, y + 100);
  });
  const plates = [
    ...[named("VDD", rect(40, 0, 0, 20_000, 40_000)), ...vias],
    // The plate and the wires on M5 cover some of it, but don't touch it.
    rect(50, 12_000, 4000, 30_000, 30_000),
    ...Array.from({ length: 8 }, (_, i) => rect(50, 1000 + i * 1152, 0, 1096 + i * 1152, 40_000)),
    rect(40, 21_000, 0, 40_000, 40_000),
  ];
  const buffer = Buffer.from(gdsFile({ plates }));
  await page.getByLabel("GDSII file").setInputFiles({ name: "cover.gds", mimeType: "", buffer });
  await expect(fact(page, "Shapes outside cells")).toHaveText("4,011");
  const selected = page.getByRole("region", { name: "Selection" });
  const opacity = page.getByRole("slider", { name: "Opacity of the rest" });
  const m5 = page.getByRole("checkbox", { name: "M5", exact: true });

  for (const zoom of [0, 3000]) {
    await page.mouse.move(CENTER.x, CENTER.y);
    await page.mouse.wheel(0, zoom);
    await page.waitForTimeout(300);
    await settle(page);
    await m5.uncheck();
    await opacity.fill("0");
    await settle(page);
    await page.mouse.click(CENTER.x - (zoom ? 15 : 150), CENTER.y);
    await expect(fact(page, "Net", selected)).toHaveText("VDD");
    await pointAway(page);
    await settle(page);
    // Large nets come a moment later.
    await page.waitForTimeout(500);
    await settle(page);
    await page.evaluate(async () => {
      window.savedFrame = await window.readFrame();
    });
    await opacity.fill("30");
    await m5.check();
    await settle(page);
    expect((await compareWithSaved(page, 6)).darker).toBeGreaterThan(zoom ? 100 : 5000);
    await opacity.fill("0");
    await settle(page);
    const { same, darker, brighter } = await compareWithSaved(page, 6);
    expect(same).toBeGreaterThan(zoom ? 500 : 20_000);
    expect(darker + brighter).toBeLessThan(same * 0.02);
    await opacity.fill("30");
    await page.keyboard.press("Escape");
  }
});

test("opens designs with millions of shapes, which several workers read", async ({ page }) => {
  await warmUpGpu(page);
  await captureFrames(page);
  await page.goto("/");
  await expect(fact(page, "Standard cells")).toBeVisible();
  // V1, and LIG that cuts LISD in half, 1000 x 1400 times. Two workers need the shapes of LIG.
  const via = [21, 17].map((layer) => rect(layer, -36, -36, 36, 36));
  via.push(rect(16, -12, -36, 12, 36));
  const grid = reference("VIA", 180, 180, { grid: [1000, 1400, 144, 1080] });
  const buffer = Buffer.from(gdsFile({ VIA: via, top: [grid] }, 0.25));
  await page.getByLabel("GDSII file").setInputFiles({ name: "vias.gds", mimeType: "", buffer });
  await expect(fact(page, "Shapes outside cells")).toHaveText("5,600,000");
  expect((await settledCell(page)).area).toBeGreaterThan(10_000);
});

test("shows what is there while a design loads, and goes back if that fails", async ({ page }) => {
  await warmUpGpu(page);
  await captureFrames(page);
  // Makes reading designs slow, layer by layer. Broken ones fail at the end.
  await page.addInitScript(() => {
    window.isSlow = false;
    const onMessage = Object.getOwnPropertyDescriptor(Worker.prototype, "onmessage")!;
    Object.defineProperty(Worker.prototype, "onmessage", {
      set(this: Worker, handler: (event: MessageEvent) => void) {
        let before = Promise.resolve();
        onMessage.set!.call(this, (event: MessageEvent) => {
          const { kind } = event.data as { kind: string };
          const delay = window.isSlow && ["layer", "layout"].includes(kind) ? 700 : 0;
          const isBroken = window.isBroken && kind === "layout";
          const data = isBroken ? { kind: "error", error: "It broke" } : event.data;
          before = before
            .then(() => new Promise((resolve) => setTimeout(resolve, delay)))
            .then(() => handler(new MessageEvent("message", { data })));
        });
      },
    });
  });
  await page.goto("/");
  await settle(page);
  const plates = [30, 40, 50].map((layer, i) => rect(layer, 0, i * 9000, 40_000, i * 9000 + 8000));
  // The small one is only there because it makes the extent larger than what is on the other layers.
  const small = rect(60, -20_000, 0, -19_000, 1000);
  // Slanted shapes can't be drawn, so the design turns out smaller than it seems at first.
  const slanted = polygon(60, 0, [60_000, 0, 60_000, 1000, 61_000, 0]);
  const design = gdsFile({ plates: [...plates, small, slanted] });
  const open = async (name: string, isSlow: boolean) => {
    await page.evaluate((isSlow) => void (window.isSlow = isSlow), isSlow);
    const file = { name, mimeType: "", buffer: Buffer.from(design) };
    await page.getByLabel("GDSII file").setInputFiles(file);
  };
  const shapes = fact(page, "Shapes outside cells");
  const status = page.getByRole("status");
  const chosen = page.getByLabel("Layout").locator("option:checked");
  const save = () =>
    page.evaluate(async () => {
      window.savedFrame = await window.readFrame();
    });

  await open("fast.gds", false);
  await expect(chosen).toHaveText("fast.gds");
  await settle(page);
  await save();

  await open("slow.gds", true);
  // The finished image of the other design doesn't count.
  expect(await page.getByLabel("3D viewport").getAttribute("aria-busy")).toBe("true");
  await expect(shapes).toHaveText("1");
  await expect(chosen).toHaveText("slow.gds");
  await expect(status).toHaveText("Loading slow.gds…");
  const bar = page.getByRole("progressbar", { name: "Loading slow.gds" });
  await expect(bar).toHaveAttribute("value", /^[1-9]\d+$/);
  await expect(page.getByLabel("3D viewport")).toHaveAttribute("aria-busy", "true");
  // Meanwhile, the camera can move and layers can be hidden.
  await drag(page, "left", 120, 40);
  const m5 = page.getByRole("checkbox", { name: "M5", exact: true });
  await m5.uncheck();
  await expect(shapes).toHaveText("2");
  await expect(shapes).toHaveText("4");
  await expect(status).toHaveCount(0);
  await settle(page);
  await expect(m5).not.toBeChecked();
  expect(await differenceFromSaved(page)).toBeGreaterThan(1);
  await m5.check();
  await settle(page);
  // Only the camera is different.
  expect(await differenceFromSaved(page)).toBeGreaterThan(1);
  await page.getByRole("button", { name: "Reset view" }).click();
  await settle(page);
  expect(await differenceFromSaved(page)).toBeLessThan(0.01);

  // Without moving the camera, the view is the same as if there hadn't been any previews.
  await open("still.gds", true);
  await expect(chosen).toHaveText("still.gds");
  await expect(status).toHaveCount(0);
  await settle(page);
  expect(await differenceFromSaved(page)).toBeLessThan(0.01);

  await page.evaluate(() => void (window.isBroken = true));
  await open("broken.gds", true);
  await expect(chosen).toHaveText("broken.gds");
  await expect(page.getByRole("alert").filter({ hasText: "It broke" })).toBeVisible();
  await expect(chosen).toHaveText("still.gds");
  await expect(shapes).toHaveText("4");
  await settle(page);
  expect(await differenceFromSaved(page)).toBeLessThan(0.01);
});

test("reads large files in several parts, with the names in them", async ({ page }) => {
  await warmUpGpu(page);
  await captureFrames(page);
  await page.goto("/");
  await expect(fact(page, "Standard cells")).toBeVisible();
  // Plates of M9, with 250 of them in each of 1000 cells. All have the same bytes, apart from their name.
  const plates = Array.from({ length: 250 }, (_, i) =>
    named(`net${i}`, rect(90, i * 400, 0, i * 400 + 380, 9900)),
  );
  const content = Buffer.from(plates.flat());
  const cells = Array.from({ length: 1000 }, (_, i) => [
    Buffer.from(cellStart(`part${i}`)),
    content,
  ]);
  const places = cells.map((_, i) =>
    reference(`part${i}`, (i % 25) * 100_000, Math.floor(i / 25) * 10_000),
  );
  const whole = gdsFile({ top: places });
  const start = gdsFile({}).length - END.length;
  const buffer = Buffer.concat([whole.slice(0, start), ...cells.flat(), whole.slice(start)]);
  expect(buffer.length).toBeGreaterThan(17e6);
  await page.getByLabel("GDSII file").setInputFiles({ name: "flat.gds", mimeType: "", buffer });
  await expect(fact(page, "Shapes outside cells")).toHaveText("250,000");
  await settle(page);
  await expect.poll(() => statistics(page).getByText("Names", { exact: true }).count()).toBe(1);
  await page.mouse.click(CENTER.x, CENTER.y);
  const selected = page.getByRole("region", { name: "Selection" });
  await expect(fact(page, "Net", selected)).toHaveText(/^net\d+$/);
});

for (const isNested of [false, true]) {
  const title = isNested ? "large cells inside of others" : "a large cell";
  test(`draws copies of ${title} like shapes of their own`, async ({ page }) => {
    await warmUpGpu(page);
    await captureFrames(page);
    await page.goto("/");
    await expect(fact(page, "Standard cells")).toBeVisible();
    await turnOffTool(page);
    // Wires of M4 with steps in their length, and plates of M3 and M5 that aren't symmetric.
    const wires = Array.from({ length: 24 }, (_, i) =>
      rect(40, 0, i * 192, 2000 + i * 90, i * 192 + 96),
    );
    const plates = [rect(30, 0, 0, 1500, 800), rect(50, 3000, 2500, 3600, 4500)];
    const part = [...wires, ...plates];
    const block = [reference("part", 0, 0, { grid: [20, 20, 5000, 5000] })];
    const dot = [rect(60, 0, 0, 500, 256)];
    const dots = reference("dot", 0, 0, { grid: [100, 100, 1000, 1000] });
    const orientations = [false, true].flatMap((mirrored) =>
      [0, 90, 180, 270].map((angle) => ({ mirrored, angle })),
    );
    /**
     * Twelve blocks, with a wire over some of them. If `isNested`, there are twelve more that are in
     * other cells, which also have dots of M6. Without `isRepeated`, all have names of their own.
     */
    const design = (isRepeated: boolean) => {
      const columns = isNested ? 8 : 4;
      const cells: Record<string, number[][]> = { part, dot };
      const top = Array.from({ length: isNested ? 24 : 12 }, (_, i) => {
        const [inner, outer] = ["block", "bank"].map((name) => (isRepeated ? name : name + i));
        cells[inner] = block;
        // A quarter turn inside of cells that are turned themselves.
        if (i >= 12) cells[outer] = [reference(inner, 100_000, 0, { angle: 90 }), dots];
        const place = [(i % columns) * 110_000, Math.floor(i / columns) * 110_000];
        return reference(i < 12 ? inner : outer, place[0], place[1], orientations[i % 8]);
      });
      const strap = rect(70, -110_000, 60_000, 440_000, 64_000);
      return Buffer.from(gdsFile({ ...cells, top: [...top, strap] }, 0.25));
    };
    const show = async (name: string, buffer: Buffer) => {
      await page.getByLabel("GDSII file").setInputFiles({ name, mimeType: "", buffer });
      await expect(page.getByLabel("Layout").locator("option:checked")).toHaveText(name);
      const count = isNested ? "369,601" : "124,801";
      await expect(fact(page, "Shapes outside cells")).toHaveText(count);
      await settle(page);
    };
    const repeated = page.getByRole("term").filter({ hasText: "Repeated blocks" });
    // Compares images in the page, because it takes long to get them out of there.
    const save = () =>
      page.evaluate(async () => {
        window.savedFrames = [...(window.savedFrames ?? []), await window.readFrame()];
      });
    const look = async (name: string, buffer: Buffer) => {
      await show(name, buffer);
      await save();
      await page.mouse.move(CENTER.x + 60, CENTER.y - 40);
      // Both closer, where rays see the shapes, and far away, where they see the maps.
      for (const distance of [-2500, 4500]) {
        await page.mouse.wheel(0, distance);
        await settle(page);
        await save();
      }
    };
    // With names of their own, the blocks aren't copies of each other.
    await look("apart.gds", design(false));
    await expect(repeated).toHaveCount(0);
    await look("copies.gds", design(true));
    await expect(fact(page, "Repeated blocks")).toHaveText(
      isNested ? "36 copies of 2" : "12 copies of 1",
    );
    const shares = await page.evaluate(() => {
      const frames = window.savedFrames.map(({ data }) => data);
      const views = frames.length / 2;
      return frames.slice(views).map((frame, i) => {
        const apart = frames[i];
        const off = frame.filter((value, at) => Math.abs(value - apart[at]) > 8).length;
        const drawn = frame.filter((value, at) => Math.abs(value - frame[at % 4]) > 20).length;
        return { off: off / frame.length, drawn: drawn / frame.length };
      });
    });
    expect(shares).toHaveLength(3);
    for (const { off, drawn } of shares) {
      expect(drawn).toBeGreaterThan(0.02);
      expect(off).toBeLessThan(0.001);
    }
  });
}

test("loads the shapes of a large design only where the camera is close", async ({ page }) => {
  await warmUpGpu(page);
  await captureFrames(page);
  await page.goto("/");
  await expect(fact(page, "Standard cells")).toBeVisible();
  await turnOffTool(page);
  // Patches of small plates, 80 µm from each other. Tiles are 65.5 µm wide.
  const patch = reference("plate", 0, 0, { grid: [200, 200, 512, 512] });
  const plate = [rect(40, 0, 0, 256, 256)];
  // With a name of its own, each patch is stored on its own.
  const names = Array.from({ length: 25 }, (_, i) => `patch${i}`);
  const patches = Object.fromEntries(names.map((name) => [name, [patch]]));
  const top = names.map((name, i) =>
    reference(name, (i % 5) * 320_000, Math.floor(i / 5) * 320_000),
  );
  const buffer = Buffer.from(gdsFile({ plate, ...patches, top }, 0.25));
  await page.getByLabel("GDSII file").setInputFiles({ name: "patches.gds", mimeType: "", buffer });
  await expect(fact(page, "Shapes outside cells")).toHaveText("1,000,000");
  await settle(page);
  const tiles = async () =>
    (await fact(page, "Tiles loaded").innerText()).split(" of ").map(Number);
  // Only those next to the camera, in the corner of the design.
  const [near, all] = await tiles();
  expect(near).toBeLessThan(all / 4);

  // Until the gaps between the plates are clearly visible.
  await page.mouse.move(CENTER.x, CENTER.y);
  const background = () =>
    page.evaluate(async () => {
      const { data } = await window.readFrame();
      let count = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (data[i] === 14 && data[i + 1] === 17 && data[i + 2] === 22) count++;
      }
      return (count * 4) / data.length;
    });
  for (let i = 0; i < 2; i++) {
    await page.mouse.wheel(0, -1000);
    await settle(page);
  }
  // The maps would blur the plates with the gaps between them.
  const share = await background();
  expect(share).toBeGreaterThan(0.1);
  expect(share).toBeLessThan(0.8);
  const [loaded] = await tiles();
  expect(loaded).toBeGreaterThan(0);
  expect(loaded).toBeLessThan(all / 2);
});

test("tells how fast it draws and what takes memory", async ({ page }) => {
  await warmUpGpu(page);
  await captureFrames(page);
  await page.goto("/");
  await settle(page);
  await expect(fact(page, "Rays per pixel")).toHaveText("32");
  await expect(fact(page, "Image")).toHaveText("1000 × 700");
  const image = statistics(page).getByRole("row", { name: /^Image/ });
  await expect(image).toContainText("33.6 MB");

  const numberOf = async (name: string) => parseFloat(await fact(page, name).innerText());
  expect(await numberOf("Frames per second")).toBeGreaterThan(1);
  if (
    await page.evaluate(async () =>
      (await navigator.gpu.requestAdapter())!.features.has("timestamp-query"),
    )
  ) {
    expect(await numberOf("GPU time per frame")).toBeGreaterThan(0);
    await expect(page.getByRole("img", { name: "GPU time" })).toBeVisible();
  }
});

test("resizes and collapses the panel with statistics, and remembers it", async ({ page }) => {
  await warmUpGpu(page);
  await page.goto("/");
  await expect(fact(page, "Image")).toHaveText("1000 × 700");
  const edge = page.getByRole("separator", { name: "Width of Statistics" });
  const dragEdgeTo = async (x: number) => {
    const { x: left } = (await edge.boundingBox())!;
    await page.mouse.move(Math.round(left) + 4, 300);
    await page.mouse.down();
    await page.mouse.move(x, 300, { steps: 5 });
    await page.mouse.up();
  };
  await dragEdgeTo(LEFT + 888);
  await expect(fact(page, "Image")).toHaveText("888 × 700");
  await dragEdgeTo(LEFT + 100);
  await expect(fact(page, "Image")).toHaveText("768 × 700");
  await dragEdgeTo(LEFT + 1280);
  await expect(fact(page, "Image")).toHaveText("1048 × 700");
  await edge.press("ArrowLeft");
  await expect(fact(page, "Image")).toHaveText("1032 × 700");

  await page.reload();
  await expect(fact(page, "Image")).toHaveText("1032 × 700");
  await page.getByRole("button", { name: "Hide Statistics" }).click();
  await expect(fact(page, "Image")).toBeHidden();
  await page.reload();
  await expect(page.getByLabel("3D viewport")).toHaveAttribute("aria-busy", "false");
  await expect(edge).toBeHidden();
  const canvas = (await page.getByLabel("3D viewport").boundingBox())!;
  expect(canvas.width).toBeGreaterThan(1240);
  await page.getByRole("button", { name: "Show Statistics" }).click();
  await expect(fact(page, "Image")).toHaveText("1032 × 700");
  await edge.dblclick();
  await expect(fact(page, "Image")).toHaveText("1000 × 700");
});

test("has a panel with settings on the left, and says what is going on without it", async ({
  page,
}) => {
  await warmUpGpu(page);
  await page.goto("/");
  await expect(fact(page, "Image")).toHaveText("1000 × 700");
  const settings = page.getByRole("complementary", { name: "Settings" });
  const sections = settings.getByRole("heading", { level: 2 });
  await expect(sections).toHaveText(["File", "Highlighting", "Layers", "Nets"]);
  const edge = page.getByRole("separator", { name: "Width of Settings" });
  await page.mouse.move(LEFT, 300);
  await page.mouse.down();
  await page.mouse.move(LEFT + 100, 300, { steps: 5 });
  await page.mouse.up();
  await expect(fact(page, "Image")).toHaveText("900 × 700");
  await edge.press("ArrowLeft");
  await expect(fact(page, "Image")).toHaveText("916 × 700");
  await edge.press("End");
  await expect(fact(page, "Image")).toHaveText("852 × 700");
  await edge.press("Home");
  await expect(fact(page, "Image")).toHaveText("1052 × 700");

  await settings.getByRole("slider", { name: "Opacity of the rest" }).fill("55");

  await page.getByRole("button", { name: "Hide Settings" }).click();
  await expect(settings.getByRole("checkbox")).toHaveCount(0);
  // Files can still be dropped, and there is a message if that goes wrong.
  const dropped = await page.evaluateHandle(() => {
    const data = new DataTransfer();
    data.items.add(new File(["no GDSII"], "notes.gds"));
    return data;
  });
  await page.getByLabel("3D viewport").dispatchEvent("drop", { dataTransfer: dropped });
  await expect(page.getByRole("alert").filter({ hasText: "notes.gds" })).toBeVisible();
  await page.reload();
  await page.getByRole("button", { name: "Show Settings" }).click();
  await expect(sections).toHaveText(["File", "Highlighting", "Layers", "Nets"]);
  await expect(settings.getByRole("slider")).toHaveValue("55");
  await expect(fact(page, "Image")).toHaveText("1052 × 700");
});
test.describe("on a screen with a high resolution", () => {
  test.use({ deviceScaleFactor: 2 });

  test("draws more pixels in the same space", async ({ page }) => {
    await warmUpGpu(page);
    await page.goto("/");
    await expect(fact(page, "Image")).toHaveText("2000 × 1400");
    const canvas = await page.getByLabel("3D viewport").boundingBox();
    expect(canvas).toEqual({ x: LEFT, y: 0, width: 1000, height: 700 });
  });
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
