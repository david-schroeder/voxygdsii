import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { SmoothZoom } from "./smooth-zoom";

const MOUSE_STEP = 120;

let turnWheel: (event: Partial<WheelEvent>) => void;
let steps: WheelEvent[];
/** How far it got in each frame. */
let frames: number[];
let zoom: SmoothZoom;

beforeEach(() => {
  vi.stubGlobal(
    "WheelEvent",
    class {
      constructor(_type: string, init: WheelEventInit) {
        Object.assign(this, init);
      }
    },
  );
  steps = [];
  frames = [];
  const canvas = { dispatchEvent: (event: WheelEvent) => steps.push(event) };
  const container = {
    addEventListener: (_: string, listener: (event: Partial<WheelEvent>) => void) => {
      const event = { target: canvas as unknown as EventTarget, deltaMode: 0, clientX: 0 };
      const rest = { clientY: 0, ctrlKey: false, preventDefault() {}, stopPropagation() {} };
      turnWheel = (changes) => listener({ ...event, ...rest, ...changes });
    },
  };
  zoom = new SmoothZoom(
    container as unknown as HTMLElement,
    canvas as unknown as HTMLElement,
    () => {},
  );
});

afterEach(() => vi.unstubAllGlobals());

const total = () => steps.reduce((sum, { deltaY }) => sum + deltaY, 0);
const run = (from: number, to: number, frameTime: number) => {
  for (let now = from; now < to; now += frameTime) {
    const before = total();
    zoom.step(now);
    if (total() !== before) frames.push(total() - before);
  }
};

test("spreads a step of the wheel over several frames", () => {
  turnWheel({ deltaY: MOUSE_STEP, clientX: 30, clientY: 40 });
  expect(steps).toHaveLength(0);
  run(0, 1000, 16);
  expect(frames.length).toBeGreaterThan(10);
  expect(total()).toBe(MOUSE_STEP);
  // It slows down, and never goes back.
  expect(frames.slice(1)).toEqual(frames.slice(1).sort((a, b) => b - a));
  expect(frames.at(-1)).toBeGreaterThan(0);
  expect(steps[0]).toMatchObject({ clientX: 30, clientY: 40 });
});

test("zooms as fast at a low frame rate", () => {
  const zoomWith = (frameTime: number) => {
    steps = [];
    turnWheel({ deltaY: 1010 });
    zoom.step(0);
    const start = total();
    run(frameTime, 97, frameTime);
    const done = (total() - start) / (1010 - start);
    run(100, 2000, 16);
    return { done, parts: steps.map(({ deltaY }) => deltaY) };
  };
  const [slow, fast] = [32, 8].map(zoomWith);
  expect(slow.done).toBeCloseTo(fast.done, 1);
  // The way there is the same, too.
  expect(slow.parts).toEqual(fast.parts);
});

test("adds up steps, and turns around at once", () => {
  turnWheel({ deltaY: MOUSE_STEP });
  zoom.step(0);
  turnWheel({ deltaY: MOUSE_STEP });
  const before = total();
  turnWheel({ deltaY: -MOUSE_STEP });
  run(16, 1000, 16);
  expect(total() - before).toBe(-MOUSE_STEP);
});

test("knows wheels that count in lines, and pinching", () => {
  turnWheel({ deltaY: 3, deltaMode: 1, ctrlKey: true });
  run(0, 1000, 16);
  expect(total()).toBe(48);
  expect(steps.every(({ ctrlKey }) => ctrlKey)).toBe(true);
});
