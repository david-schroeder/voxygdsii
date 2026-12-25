import { describe, expect, test } from "vitest";

import { MOST_EDGE_RAYS, Smoothing } from "./smoothing";

/** Draws frames on a GPU where tracing takes so many ms, and a ray at all edges `cost` times that. */
function draw(smoothing: Smoothing, count: number, trace: number, cost: number) {
  return Array.from({ length: count }, () => {
    const rays = smoothing.next();
    smoothing.add({ trace, shade: 0.1 + rays * trace * cost, show: 0.1 }, rays);
    return rays;
  });
}

describe("Smoothing", () => {
  test("uses as many rays as there is time for", () => {
    const raysFor = (trace: number, cost: number) => {
      const smoothing = new Smoothing();
      draw(smoothing, 20, trace, cost);
      return smoothing.edgeRays;
    };
    expect(raysFor(1.5, 1)).toBe(MOST_EDGE_RAYS);
    expect(raysFor(3.5, 1)).toBe(2);
    expect(raysFor(5, 1)).toBe(1);
    expect(raysFor(7, 1.2)).toBe(0);
    expect(raysFor(20, 0.1)).toBe(0);
  });

  test("follows the camera to where rays take longer, and back", () => {
    const smoothing = new Smoothing();
    draw(smoothing, 10, 2, 0.5);
    expect(smoothing.edgeRays).toBe(4);
    draw(smoothing, 3, 5, 1);
    expect(smoothing.edgeRays).toBe(1);
    draw(smoothing, 3, 2, 0.5);
    expect(smoothing.edgeRays).toBe(4);
  });

  test("ignores a single slow frame", () => {
    const smoothing = new Smoothing();
    draw(smoothing, 10, 2, 1);
    expect(smoothing.edgeRays).toBe(4);
    smoothing.add({ trace: 2, shade: 90, show: 0.1 }, 4);
    expect(smoothing.edgeRays).toBe(4);
  });

  test("doesn't change all the time where it only just fits", () => {
    const smoothing = new Smoothing();
    draw(smoothing, 10, 3.5, 1);
    const rays = [...Array(60).keys()].flatMap((i) => draw(smoothing, 1, i % 2 ? 3.6 : 3.8, 1));
    expect(new Set(rays).size).toBe(1);
  });

  test("tries again with single frames if there was no time before", () => {
    const smoothing = new Smoothing();
    // Rays take long at first, and then far less, but only a frame with some can tell.
    draw(smoothing, 10, 6, 1.4);
    expect(smoothing.edgeRays).toBe(0);
    const slow = draw(smoothing, 200, 6, 1.4);
    expect(slow.filter((rays) => rays > 0).length).toBeLessThanOrEqual(4);
    draw(smoothing, 70, 6, 0.1);
    expect(smoothing.edgeRays).toBe(4);
  });

  test("doesn't try if there is no time without extra rays", () => {
    const smoothing = new Smoothing();
    expect(draw(smoothing, 200, 15, 0.1).every((rays) => rays === 0)).toBe(true);
  });

  test("makes do with the time of whole frames", () => {
    const smoothing = new Smoothing();
    for (let i = 0; i < 10; i++) {
      const rays = smoothing.next();
      smoothing.addTotal(4 * (1 + rays), rays);
    }
    expect(smoothing.edgeRays).toBe(1);
  });
});
