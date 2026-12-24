"use client";

import { useEffect, useRef, useState } from "react";

import type { Viewport } from "@/viewer/viewport";

import styles from "./viewer.module.css";

type Status =
  | { state: "starting" }
  | { state: "ready"; viewport: Viewport }
  | { state: "failed"; message: string };

export function Viewer() {
  const containerRef = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<Status>({ state: "starting" });

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let cancelled = false;
    let viewport: Viewport | undefined;

    const fail = (message: string) => {
      if (!cancelled) setStatus({ state: "failed", message });
    };

    async function start(target: HTMLElement) {
      // Loaded here so three.js stays out of the server render and the initial bundle.
      const { Viewport } = await import("@/viewer/viewport");
      if (cancelled) return;
      const created = await Viewport.create(target, (reason) =>
        fail(`The GPU device was lost (${reason}). Reload the page to continue.`),
      );
      if (cancelled) {
        created.dispose();
        return;
      }
      viewport = created;
      setStatus({ state: "ready", viewport: created });
    }

    start(container).catch((error: unknown) =>
      fail(error instanceof Error ? error.message : String(error)),
    );

    return () => {
      cancelled = true;
      viewport?.dispose();
    };
  }, []);

  return (
    <div className={styles.viewer}>
      <div ref={containerRef} className={styles.canvas} />

      {status.state === "starting" && <p className={styles.message}>Starting GPU…</p>}
      {status.state === "failed" && (
        <p className={styles.message} role="alert">
          {status.message}
        </p>
      )}
      {status.state === "ready" && (
        <footer className={styles.bar}>
          <span>Drag to orbit · Right-drag or arrow keys to pan · Scroll to zoom</span>
          <button type="button" onClick={() => status.viewport.resetView()}>
            Reset view
          </button>
          <GpuLabel {...status.viewport.gpu} />
        </footer>
      )}
    </div>
  );
}

function GpuLabel({ backend, name, software }: Viewport["gpu"]) {
  return (
    <span className={software ? styles.warning : styles.gpu} data-testid="gpu">
      {backend === "webgpu" ? "WebGPU" : "WebGL2"} · {name}
      {software && " · software rendering, expect low performance"}
    </span>
  );
}
