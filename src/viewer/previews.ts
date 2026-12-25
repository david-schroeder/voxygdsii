/** How long loading has to take before there is a first preview, in ms. Most designs are done sooner. */
const FIRST_DELAY = 400;
/** The shortest time between two previews, in ms. */
const SHORTEST_PAUSE = 250;
/** How much longer the pause is than what comes before it, so that previews don't hold up loading. */
const PAUSE_FACTOR = 2;

/**
 * Shows what there is while something is loading, but not each time that more comes in. If it can't
 * keep up, it leaves out all but the latest.
 */
export class Previews<T> {
  private latest: T | null = null;
  private running: Promise<void> | null = null;
  private hasEnded = false;
  private next: number;
  /** Ends what `untilEnd` waits for. */
  private wake = () => {};

  /** `settle` waits until the GPU is done with a preview, too. That isn't needed at the end. */
  constructor(
    private readonly show: (item: T) => Promise<void>,
    private readonly settle: () => Promise<unknown>,
    firstDelay = FIRST_DELAY,
  ) {
    this.next = performance.now() + firstDelay;
  }

  add(item: T): void {
    if (this.hasEnded) return;
    this.latest = item;
    this.running ??= this.run().finally(() => (this.running = null));
  }

  /** There are no more previews after this. Waits for the one that has begun, if any. */
  async end(): Promise<void> {
    this.hasEnded = true;
    this.wake();
    await this.running;
  }

  private async run(): Promise<void> {
    while (this.latest !== null) {
      const pause = this.next - performance.now();
      await this.untilEnd(new Promise((resolve) => setTimeout(resolve, pause)));
      if (this.hasEnded) return;
      const item = this.latest;
      this.latest = null;
      const start = performance.now();
      try {
        await this.show(item);
        await this.untilEnd(this.settle());
      } catch (error) {
        // If there is a real problem, it comes up again with the complete one.
        console.error("There are no previews while this is loading.", error);
        this.hasEnded = true;
      }
      const now = performance.now();
      this.next = now + Math.max(SHORTEST_PAUSE, PAUSE_FACTOR * (now - start));
    }
  }

  /** Waits for something, but not after the end. */
  private async untilEnd(done: Promise<unknown>): Promise<void> {
    if (this.hasEnded) return;
    await Promise.race([done, new Promise<void>((resolve) => (this.wake = resolve))]);
  }
}
