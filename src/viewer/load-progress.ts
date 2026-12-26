/** What loading a design takes, and at which share of the time each step ends, from 0 to 1. */
const ENDS = { read: 0.65, sort: 0.72, pack: 1 };
/** In this order. */
const STEPS = ["read", "sort", "pack"] as const;
export type LoadStep = (typeof STEPS)[number];

/** The shortest time between two reports of the same step, in ms. */
const SHORTEST_PAUSE = 100;

/** How far loading a design has got. */
export interface LoadProgress {
  step: LoadStep;
  /** How much of everything is done, from 0 to 1. */
  share: number;
}

/** Passes on how far each step is, but not more often than anybody can see. */
export class ProgressReporter {
  private latest: LoadProgress | null = null;
  private time = 0;

  constructor(private readonly report: (progress: LoadProgress) => void) {}

  /** `share` is how much of this step is done. It isn't always known exactly, so it can be over 1. */
  update(step: LoadStep, share: number): void {
    const now = performance.now();
    if (step === this.latest?.step && now - this.time < SHORTEST_PAUSE) return;
    const before = STEPS[STEPS.indexOf(step) - 1];
    const start = before ? ENDS[before] : 0;
    const done = start + Math.min(Math.max(share, 0), 1) * (ENDS[step] - start);
    // It never goes back.
    this.latest = { step, share: Math.max(done, this.latest?.share ?? 0) };
    this.time = now;
    this.report(this.latest);
  }
}
