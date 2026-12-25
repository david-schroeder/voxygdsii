"use client";

import { useEffect, useRef, useState, type DragEvent } from "react";

import { PDKS, type Pdk } from "@/pdk";
import type { Content, View, Viewport } from "@/viewer/viewport";

import { LayerPanel } from "./layer-panel";
import { StatsPanel } from "./stats-panel";
import styles from "./viewer.module.css";

interface Selection {
  pdk: Pdk;
  content: Content;
}

/** Why a selection can't be shown. */
interface Failure {
  selection: Selection;
  message: string;
}

const NO_NAMES: string[] = [];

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
  const [cells, setCells] = useState<{ pdk: Pdk; names: string[] } | null>(null);
  /** The user's own file, and the PDK it is made with. */
  const [opened, setOpened] = useState<{ pdk: Pdk; file: File } | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [isDropping, setIsDropping] = useState(false);
  /** Something that can only be solved by reloading the page. */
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
    // While a design is loading, there can be several views with more and more of it.
    const take = (shown: View | null) => {
      setView(shown);
      if (shown?.content.kind === "file") {
        setOpened({ pdk: shown.pdk, file: shown.content.file });
      }
    };
    viewport?.show(selection.pdk, selection.content, take).then(
      (shown) => {
        if (shown) take(shown);
      },
      (reason: unknown) => setFailure({ selection, message: messageOf(reason) }),
    );
  }, [viewport, selection]);

  const shownPdk = view?.pdk;
  useEffect(() => {
    if (!viewport || !shownPdk) return;
    let cancelled = false;
    // Only the menu needs them, so this comes after the first image. If it fails, there is a message
    // once something needs these cells.
    viewport.cellNamesOf(shownPdk).then(
      (names) => {
        if (!cancelled) setCells({ pdk: shownPdk, names });
      },
      () => {},
    );
    return () => {
      cancelled = true;
    };
  }, [viewport, shownPdk]);

  const problem = failure?.selection === selection ? failure.message : null;
  const isLoading = !problem && !(view?.content === selection.content && view.isComplete);
  const openFile = (file: File) =>
    setSelection({ pdk: view?.pdk ?? selection.pdk, content: { kind: "file", file } });

  function onDrag(event: DragEvent) {
    // Without this, the browser would leave the page and open the file itself.
    event.preventDefault();
    const { currentTarget, relatedTarget } = event;
    const isInside = relatedTarget instanceof Node && currentTarget.contains(relatedTarget);
    setIsDropping(event.type === "dragover" || (event.type === "dragleave" && isInside));
    const [file] = event.type === "drop" ? event.dataTransfer.files : [];
    if (file) openFile(file);
  }

  return (
    <div
      className={styles.viewer}
      data-dropping={isDropping}
      onDragOver={onDrag}
      onDragLeave={onDrag}
      onDrop={onDrag}
    >
      <div className={styles.viewport}>
        <div ref={containerRef} className={styles.canvas} />

        {(error || (!view && problem)) && (
          <p className={styles.message} role="alert">
            {error ?? problem}
          </p>
        )}
        {!error && !problem && !view && <p className={styles.message}>Starting GPU…</p>}
        {!error && viewport && view && (
          <>
            <LayerPanel
              view={view}
              cellNames={cells?.pdk === view.pdk ? cells.names : NO_NAMES}
              designs={designs}
              file={opened?.pdk === view.pdk ? opened.file : null}
              status={isLoading ? `Loading ${nameOf(selection.content)}…` : null}
              problem={problem}
              onOpenFile={openFile}
              onSelectPdk={(pdk) => setSelection(defaultOf(pdk, designs))}
              onSelectContent={(content) => setSelection({ pdk: view.pdk, content })}
              onHideLayers={(hidden) => setView({ ...view, ...viewport.hideLayers(hidden) })}
            />
            <footer className={styles.bar}>
              <span>
                Drag to orbit · Right-drag or arrow keys to pan · Scroll to zoom · Ctrl+click to
                select a net · Alt+click to select a cell · Shift to select more
              </span>
              <button type="button" onClick={() => viewport.resetView()}>
                Reset view
              </button>
            </footer>
          </>
        )}
      </div>
      {!error && <StatsPanel viewport={viewport} view={view} />}
    </div>
  );
}

function nameOf(content: Content): string {
  if (content.kind === "random") return "random rows";
  return content.kind === "file" ? content.file.name : content.name;
}

function messageOf(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}
