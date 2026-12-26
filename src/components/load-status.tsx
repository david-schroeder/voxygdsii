import { useSyncExternalStore } from "react";

import type { LoadStep } from "@/viewer/load-progress";
import type { Viewport } from "@/viewer/viewport";

import styles from "./load-status.module.css";

const STEPS: Record<LoadStep, string> = {
  read: "Reading the file",
  sort: "Finding standard cells",
  pack: "Preparing layers",
  show: "Drawing the first image",
};

/** Tells what is loading, and how far it is. */
export function LoadStatus({ viewport, name }: { viewport: Viewport; name: string }) {
  const progress = useSyncExternalStore(viewport.onProgress, viewport.getProgress);
  return (
    <div className={styles.loading}>
      {/* Only this is announced, because the rest changes all the time. */}
      <p role="status">Loading {name}…</p>
      <Bar
        label={`Loading ${name}`}
        step={progress && STEPS[progress.step]}
        share={progress && progress.share}
      />
    </div>
  );
}

/** Tells how far the search for large nets is. Everything else works meanwhile. */
export function SearchStatus({ viewport }: { viewport: Viewport }) {
  const share = useSyncExternalStore(viewport.onProgress, viewport.getSearched);
  if (share === null) return null;
  return (
    <div
      className={styles.loading}
      title="Nets like VDD and VSS can only be selected once this is done."
    >
      <Bar label="Finding supplies" step="Finding supplies" share={share} />
    </div>
  );
}

/** `share` is from 0 to 1, or null if it isn't known. */
function Bar(props: { label: string; step: string | null; share: number | null }) {
  const { label, step, share } = props;
  // A percent of a large design can take many seconds, so this has to be finer.
  const percent = share === null ? null : Math.floor(share * 1000) / 10;
  return (
    <>
      <p className={styles.step}>
        <span>{step}</span>
        {percent !== null && <span>{percent.toFixed(1)}%</span>}
      </p>
      {/* Without a value, it only shows that something is going on. */}
      <progress aria-label={label} value={percent ?? undefined} max={100} />
    </>
  );
}
