import { useState, type PointerEvent } from "react";

import { REMEMBERED_FRAMES, type FrameTime } from "@/viewer/frame-history";

import { formatTime } from "./format";
import styles from "./frame-chart.module.css";

interface Props {
  /** From the oldest to the latest. */
  frames: FrameTime[];
}

/** Frames that take longer than this many ms can't reach 60 per second. */
const LIMIT = 1000 / 60;

/** Shows how long the latest frames took on the GPU. The latest one is on the right. */
export function FrameChart({ frames }: Props) {
  /** Which frame the mouse points at, counted from the latest. */
  const [pointed, setPointed] = useState<number | null>(null);
  const times = frames.map(({ trace, shade, show }) => trace + shade + show);
  const slowest = Math.max(...times, 0);
  // Leaves room for the label above the limit.
  const top = Math.max(slowest, LIMIT * 1.25) * 1.05;
  // Coordinates are frames and ms.
  const right = REMEMBERED_FRAMES - 1;
  const left = right - (times.length - 1);
  const points = times.map((time, i) => `${left + i},${top - time}`).join(" ");
  const age = pointed !== null && pointed < times.length ? pointed : null;

  function onPointerMove({ clientX, currentTarget }: PointerEvent) {
    const { left, width } = currentTarget.getBoundingClientRect();
    setPointed(Math.round((1 - (clientX - left) / width) * right));
  }

  return (
    <figure className={styles.chart}>
      <div
        className={styles.plot}
        onPointerMove={onPointerMove}
        onPointerLeave={() => setPointed(null)}
      >
        <svg
          viewBox={`0 0 ${right} ${top}`}
          preserveAspectRatio="none"
          role="img"
          aria-label={`GPU time of the latest ${times.length} frames, at most ${formatTime(slowest)}`}
        >
          <line className={styles.limit} x1={0} x2={right} y1={top - LIMIT} y2={top - LIMIT} />
          {times.length > 1 && (
            <>
              <polygon
                className={styles.area}
                points={`${left},${top} ${points} ${right},${top}`}
              />
              <polyline className={styles.line} points={points} />
            </>
          )}
          {age !== null && (
            <line className={styles.pointer} x1={right - age} x2={right - age} y1={0} y2={top} />
          )}
        </svg>
        <span className={styles.label} style={{ bottom: `${(LIMIT / top) * 100}%` }}>
          60 fps, {formatTime(LIMIT)}
        </span>
      </div>
      <figcaption>
        {age === null
          ? `GPU time of the last ${REMEMBERED_FRAMES} frames`
          : `${formatTime(times[times.length - 1 - age])}, ${age === 0 ? "latest frame" : `${age} before the latest`}`}
      </figcaption>
    </figure>
  );
}
