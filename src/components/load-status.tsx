import { useSyncExternalStore } from "react";

import type { LoadStep } from "@/viewer/load-progress";
import type { Viewport } from "@/viewer/viewport";

import styles from "./load-status.module.css";

const STEPS: Record<LoadStep, string> = {
  read: "Reading the file",
  sort: "Finding standard cells",
  pack: "Preparing layers",
};

/** Tells what is loading, and how far it is. */
export function LoadStatus({ viewport, name }: { viewport: Viewport; name: string }) {
  const progress = useSyncExternalStore(viewport.onProgress, viewport.getProgress);
  const percent = progress && Math.floor(progress.share * 100);
  return (
    <div className={styles.loading}>
      {/* Only this is announced, because the rest changes all the time. */}
      <p role="status">Loading {name}…</p>
      <p className={styles.step}>
        <span>{progress && STEPS[progress.step]}</span>
        {percent !== null && <span>{percent}%</span>}
      </p>
      {/* Without a value, it only shows that something is going on. */}
      <progress aria-label={`Loading ${name}`} value={percent ?? undefined} max={100} />
    </div>
  );
}
