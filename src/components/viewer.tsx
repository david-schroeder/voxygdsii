"use client";

import { useEffect, useRef, useState, type DragEvent } from "react";

import { PDKS, type Pdk } from "@/pdk";
import type { Content, View, Viewport } from "@/viewer/viewport";

import { LayerPanel } from "./layer-panel";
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

interface Props {
  /** URLs of the designs whose files are there. */
  designs: string[];
}

/** How many missing cells to list by name. */
const LISTED_NAMES = 20;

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
    viewport?.show(selection.pdk, selection.content).then(
      (shown) => {
        if (!shown) return;
        setView(shown);
        const { pdk, content } = shown;
        if (content.kind === "file") setOpened({ pdk, file: content.file });
      },
      (reason: unknown) => setFailure({ selection, message: messageOf(reason) }),
    );
  }, [viewport, selection]);

  const problem = failure?.selection === selection ? failure.message : null;
  const isLoading = !problem && view?.content !== selection.content;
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
            designs={designs}
            file={opened?.pdk === view.pdk ? opened.file : null}
            status={isLoading ? `Loading ${nameOf(selection.content)}…` : null}
            problem={problem}
            onOpenFile={openFile}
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

function nameOf(content: Content): string {
  if (content.kind === "random") return "random rows";
  return content.kind === "file" ? content.file.name : content.name;
}

function summaryOf({ layout, content }: View): string {
  const parts: string[] = [];
  if (layout.cellCount > 0) {
    const { cellCount, rowCount } = layout;
    const cells = `${format(cellCount)} cells in ${format(rowCount)} rows, `;
    parts.push(`${content.kind === "cell" ? "" : cells}${format(layout.boxCount)} boxes`);
  }
  if (layout.looseCount > 0) parts.push(`${format(layout.looseCount)} wires and vias`);
  const { cells, shapes, other, missing, tops } = layout.skipped;
  const counts = [cells, other, tops, ...shapes.values(), ...missing.values()];
  const skipped = counts.reduce((sum, count) => sum + count, 0);
  if (skipped > 0) parts.push(`${format(skipped)} not shown`);
  parts.push(`library ${(layout.library.bytes / 1e6).toFixed(1)} MB`);
  return parts.join(" · ");
}

/** Says what is missing from the picture. */
function skippedIn({ layout }: View): string | undefined {
  const { cells, shapes, other, missing, tops } = layout.skipped;
  const { layers } = layout.library.tech;
  const lines = [...shapes]
    .sort(([a], [b]) => layers[a].bottom - layers[b].bottom)
    .map(
      ([layer, count]) =>
        `${layers[layer].name}: ${format(count)} shapes with slanted edges or cut by other layers`,
    );
  if (cells > 0) lines.push(`${format(cells)} cells off the rows`);
  if (other > 0) lines.push(`${format(other)} paths or cells at odd angles`);
  if (tops > 0) lines.push(`${format(tops)} cells outside the largest one`);
  if (missing.size > 0) {
    const names = [...missing].map(([name, count]) => `  ${name} × ${format(count)}`);
    const listed = names.slice(0, LISTED_NAMES);
    lines.push("Cells that the file doesn't have:", ...listed);
    if (names.length > listed.length) lines.push(`  and ${names.length - listed.length} others`);
  }
  return lines.length > 0 ? `Not shown yet:\n${lines.join("\n")}` : undefined;
}

function format(count: number): string {
  return count.toLocaleString("en-US");
}

function messageOf(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}
