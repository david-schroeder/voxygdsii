"use client";

import { useEffect, useRef, useState } from "react";

import { PDKS, type Pdk } from "@/pdk";
import type { View, Viewport } from "@/viewer/viewport";

import { LayerPanel } from "./layer-panel";
import styles from "./viewer.module.css";

interface Selection {
  pdk: Pdk;
  /** Null shows a block of random cells. */
  cellName: string | null;
}

export function Viewer() {
  const containerRef = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState<Viewport | null>(null);
  const [selection, setSelection] = useState<Selection>({ pdk: PDKS[0], cellName: null });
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
    viewport?.show(selection.pdk, selection.cellName).then(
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
          <LayerPanel view={view} onSelect={(pdk, cellName) => setSelection({ pdk, cellName })} />
          <footer className={styles.bar}>
            <span>Drag to orbit · Right-drag or arrow keys to pan · Scroll to zoom</span>
            <button type="button" onClick={() => viewport.resetView()}>
              Reset view
            </button>
            <span className={styles.stats}>
              {summaryOf(view)} · <span data-testid="gpu">{viewport.gpuName}</span>
            </span>
          </footer>
        </>
      )}
    </div>
  );
}

function summaryOf({ rows, cellName }: View): string {
  const { layerData, cellData, runData, rectData } = rows.library;
  const bytes = [layerData, cellData, runData, rectData].reduce((sum, d) => sum + d.byteLength, 0);
  const boxes = `${rows.boxCount.toLocaleString("en-US")} boxes`;
  const cells = rows.cellCount.toLocaleString("en-US");
  const rowCount = (rows.rowData.length - 1).toLocaleString("en-US");
  const shown = cellName ? boxes : `${cells} cells in ${rowCount} rows, ${boxes}`;
  return `${shown} · library ${Math.round(bytes / 1000)} kB`;
}

function messageOf(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}
