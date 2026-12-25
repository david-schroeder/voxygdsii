/** How long a frame took on the GPU, in ms. */
export interface FrameTime {
  /** Drawing maps near the camera, for the parts of the image that are new. */
  maps: number;
  /** Finding out what each ray hits. */
  trace: number;
  /** Turning that into colors. While the camera moves, this also uses the frames before. */
  shade: number;
  /** Copying the image to the canvas. */
  show: number;
}

/** How long a frame took in total, in ms. */
export function totalTimeOf({ maps, trace, shade, show }: FrameTime): number {
  return maps + trace + shade + show;
}

/** How many frames to remember. */
export const REMEMBERED_FRAMES = 120;
/** How many of the latest frames count for averages. */
const AVERAGED_FRAMES = 30;

/** Remembers how long the latest frames took. */
export class FrameHistory {
  /** From the oldest to the latest. */
  private times: FrameTime[] = [];
  /** Time from one frame to the next, in ms, while frames follow each other. */
  private intervals: number[] = [];
  private previous: number | null = null;

  /** Call this when a frame starts. `now` is in ms. */
  start(now: number): void {
    if (this.previous !== null) this.intervals.push(now - this.previous);
    this.intervals = this.intervals.slice(-AVERAGED_FRAMES);
    this.previous = now;
  }

  /** Call this when no other frame follows, so that the break doesn't count as a slow one. */
  pause(): void {
    this.previous = null;
  }

  add(time: FrameTime): void {
    this.times.push(time);
    if (this.times.length > REMEMBERED_FRAMES) this.times.shift();
  }

  clear(): void {
    this.times = [];
    this.intervals = [];
    this.previous = null;
  }

  get frames(): FrameTime[] {
    return this.times.slice();
  }

  /** Frames per second, or null if there were none in a row. */
  get rate(): number | null {
    const total = this.intervals.reduce((sum, interval) => sum + interval, 0);
    return total > 0 ? (this.intervals.length * 1000) / total : null;
  }

  /** The average of the latest frames, or null if there is none. */
  get average(): FrameTime | null {
    const latest = this.times.slice(-AVERAGED_FRAMES);
    if (latest.length === 0) return null;
    const averageOf = (part: keyof FrameTime) =>
      latest.reduce((sum, time) => sum + time[part], 0) / latest.length;
    return {
      ...{ maps: averageOf("maps"), trace: averageOf("trace") },
      ...{ shade: averageOf("shade"), show: averageOf("show") },
    };
  }
}
