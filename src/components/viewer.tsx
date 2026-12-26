"use client";

import { useEffect, useRef, useState, type DragEvent } from "react";

import { PDKS, type Pdk } from "@/pdk";
import type { Content, View, Viewport } from "@/viewer/viewport";

import { LoadStatus, SearchStatus } from "./load-status";
import { SettingsPanel } from "./settings-panel";
import { StatsPanel } from "./stats-panel";
import { ToolBar } from "./tool-bar";
import { useStored } from "./use-stored";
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
/** How much shows of what isn't selected, in percent. */
const REST_OPACITY = 30;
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

  const [storedOpacity, storeOpacity] = useStored("rest opacity");
  const restOpacity = storedOpacity === null ? REST_OPACITY : Number(storedOpacity);
  // This also has to happen while the panel with the setting is collapsed.
  useEffect(() => viewport?.setRestOpacity(restOpacity / 100), [viewport, restOpacity]);

  const [storedNets, storeNets] = useStored("nets");
  useEffect(() => viewport?.setNetSettings(storedNets), [viewport, storedNets]);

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
      {!error && (
        <SettingsPanel
          view={view}
          cellNames={cells && cells.pdk === shownPdk ? cells.names : NO_NAMES}
          designs={designs}
          restOpacity={restOpacity}
          onRestOpacity={(percent) => storeOpacity(`${percent}`)}
          viewport={viewport}
          onNetSettings={(settings) => storeNets(JSON.stringify(settings))}
          file={opened && opened.pdk === shownPdk ? opened.file : null}
          onOpenFile={openFile}
          onSelectPdk={(pdk) => setSelection(defaultOf(pdk, designs))}
          onSelectContent={(content) => view && setSelection({ pdk: view.pdk, content })}
          onHideLayers={(hidden) =>
            view && viewport && setView({ ...view, ...viewport.hideLayers(hidden) })
          }
        />
      )}
      <div className={styles.viewport}>
        <div ref={containerRef} className={styles.canvas} />

        {(error || (!view && problem)) && (
          <p className={styles.message} role="alert">
            {error ?? problem}
          </p>
        )}
        {!error && !problem && !view && <p className={styles.message}>Starting GPU…</p>}
        {!error && viewport && view && (
          <div className={styles.controls}>
            {isLoading ? (
              <LoadStatus viewport={viewport} name={nameOf(selection.content)} />
            ) : (
              <SearchStatus viewport={viewport} />
            )}
            {problem && (
              <p className={styles.problem} role="alert">
                {problem}
              </p>
            )}
            <ToolBar viewport={viewport} />
          </div>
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
