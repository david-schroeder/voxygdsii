import type { FrameTime } from "./frame-history";

/** The most extra rays for a pixel on an edge. */
export const MOST_EDGE_RAYS = 4;
/** What a frame may take on the GPU for 60 of them per second, in ms. The browser needs the rest. */
const BUDGET = 13;
/** More rays have to fit into this share of the budget, or their number would change all the time. */
const MARGIN = 0.85;
/**
 * How long one ray at every edge takes, compared to tracing one for every pixel, until it is
 * measured. Where shapes are small, almost all pixels are on an edge.
 */
const TYPICAL_COST = 1;
/** How many of the latest frames count. With three, a single slow one makes no difference. */
const FRAMES = 3;
/** If there seems to be no time for any rays, a single frame tries again after this many. */
const FRAMES_TO_RETRY = 60;

/**
 * Decides how many rays pixels on an edge get while the camera moves: as many as there is time for
 * at 60 frames per second.
 */
export class Smoothing {
  private rays = 0;
  /** Like `TYPICAL_COST`. */
  private cost = TYPICAL_COST;
  private framesWithout = 0;
  /** Of the latest frames, how long everything but the extra rays took, and one ray at all edges. */
  private latest: { base: number; ray: number }[] = [];

  /** How many extra rays there is time for. */
  get edgeRays(): number {
    return this.rays;
  }

  /** Returns how many extra rays the next frame gets. Call this once for each. */
  next(): number {
    if (this.rays > 0) {
      this.framesWithout = 0;
      return this.rays;
    }
    this.framesWithout++;
    if (this.framesWithout < FRAMES_TO_RETRY || !this.hasTimeToTry()) return 0;
    // The camera sees something else by now, so find out how long a ray takes there.
    this.framesWithout = 0;
    return 1;
  }

  /** Takes how long a frame with so many extra rays took. */
  add({ trace, shade, show }: FrameTime, rays: number): void {
    // Without extra rays, shading takes next to no time.
    if (rays > 0 && trace > 0) this.cost = shade / rays / trace;
    const base = trace + show + (rays > 0 ? 0 : shade);
    this.latest.push({ base, ray: this.cost * trace });
    if (this.latest.length > FRAMES) this.latest.shift();
    const most = this.raysWithin(BUDGET);
    this.rays = most < this.rays ? most : Math.max(this.raysWithin(BUDGET * MARGIN), this.rays);
  }

  /** The same if it is only known how long the whole frame took. */
  addTotal(time: number, rays: number): void {
    const trace = time / (1 + rays * TYPICAL_COST);
    this.add({ trace, shade: time - trace, show: 0 }, rays);
  }

  /** Forgets everything about the frames so far. */
  clear(): void {
    this.rays = 0;
    this.cost = TYPICAL_COST;
    this.framesWithout = 0;
    this.latest = [];
  }

  private hasTimeToTry(): boolean {
    return this.latest.length > 0 && this.middleOf("base") < BUDGET * MARGIN;
  }

  private raysWithin(budget: number): number {
    const count = Math.floor((budget - this.middleOf("base")) / this.middleOf("ray"));
    return Math.min(Math.max(count, 0), MOST_EDGE_RAYS);
  }

  private middleOf(part: "base" | "ray"): number {
    const times = this.latest.map((frame) => frame[part]).sort((a, b) => a - b);
    return times[times.length >> 1];
  }
}
