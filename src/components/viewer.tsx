"use client";

import { useEffect, useRef, useState } from "react";

import { PDKS, type Pdk } from "@/pdk";
import type { Content, View, Viewport } from "@/viewer/viewport";

import { LayerPanel } from "./layer-panel";
import styles from "./viewer.module.css";

interface Selection {
  pdk: Pdk;
  content: Content;
}

interface Props {
  /** URLs of the designs whose files are there. */
  designs: string[];
}

/** What to show first: a design if there is one. */
function defaultOf(pdk: Pdk, designs: string[]): Selection {
  const design = pdk.designs.find(({ url }) => designs.includes(url));
  return { pdk, content: design ? { kind: "design", name: design.name } : { kind: "random" } };
}

export function Viewer({ designs }: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState<Viewport | null>(null);
  const [selection, setSelection] = useState(() => defaultOf(PDKS[0], designs));
  const [view, setView] = useState<View | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let cancelled = false;
    let created: Viewport | undefined;
    const fail = (message: string) => {
      if (!cancelled) setError(message);
    };

    async function start(target: HTMLElement) {
      // Loaded here so the renderer stays out of the server render and the initial bundle.
      const { Viewport } = await import("@/viewer/viewport");
      if (cancelled) return;
      created = await Viewport.create(target, fail);
      if (cancelled) created.dispose();
      else setViewport(created);
    }

    start(container).catch((reason: unknown) => fail(messageOf(reason)));

    return () => {
      cancelled = true;
      created?.dispose();
    };
  }, []);

  useEffect(() => {
    viewport?.show(selection.pdk, selection.content).then(
      (shown) => shown && setView(shown),
      (reason: unknown) => setError(messageOf(reason)),
    );
  }, [viewport, selection]);

  return (
    <div className={styles.viewer}>
      <div ref={containerRef} className={styles.canvas} />

      {error && (
        <p className={styles.message} role="alert">
          {error}
        </p>
      )}
      {!error && !view && <p className={styles.message}>Starting GPU…</p>}
      {!error && viewport && view && (
        <>
          <LayerPanel
            view={view}
            designs={designs}
            onSelectPdk={(pdk) => setSelection(defaultOf(pdk, designs))}
            onSelectContent={(content) => setSelection({ pdk: view.pdk, content })}
          />
          <footer className={styles.bar}>
            <span>Drag to orbit · Right-drag or arrow keys to pan · Scroll to zoom</span>
            <button type="button" onClick={() => viewport.resetView()}>
              Reset view
            </button>
            <span className={styles.stats} title={skippedIn(view)}>
              {summaryOf(view)} · <span data-testid="gpu">{viewport.gpuName}</span>
            </span>
          </footer>
        </>
      )}
    </div>
  );
}

function summaryOf({ layout, content }: View): string {
  const parts = [`${format(layout.boxCount)} boxes`];
  if (content.kind !== "cell") {
    parts[0] = `${format(layout.cellCount)} cells in ${format(layout.rowCount)} rows, ${parts[0]}`;
  }
  if (layout.looseCount > 0) parts.push(`${format(layout.looseCount)} wires and vias`);
  const { cells, shapes, other } = layout.skipped;
  const skipped = [...shapes.values()].reduce((sum, count) => sum + count, cells + other);
  if (skipped > 0) parts.push(`${format(skipped)} not shown`);
  parts.push(`library ${(layout.library.bytes / 1e6).toFixed(1)} MB`);
  return parts.join(" · ");
}

/** Says what is missing from the picture. */
function skippedIn({ layout }: View): string | undefined {
  const { cells, shapes, other } = layout.skipped;
  const { layers } = layout.library.tech;
  const lines = [...shapes]
    .sort(([a], [b]) => layers[a].bottom - layers[b].bottom)
    .map(
      ([layer, count]) =>
        `${layers[layer].name}: ${format(count)} shapes with slanted edges or cut by other layers`,
    );
  if (cells > 0) lines.push(`${format(cells)} cells off the rows`);
  if (other > 0) lines.push(`${format(other)} paths or cells at odd angles`);
  return lines.length > 0 ? `Not shown yet:\n${lines.join("\n")}` : undefined;
}

function format(count: number): string {
  return count.toLocaleString("en-US");
}

function messageOf(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}
