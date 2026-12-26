import { useId, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";

import styles from "./side-panel.module.css";
import { useStored } from "./use-stored";

interface Props {
  title: string;
  /** Of the page. */
  side: "left" | "right";
  /** Widths in CSS pixels. */
  minWidth: number;
  defaultWidth: number;
  maxWidth: number;
  children: ReactNode;
}

/** How far an arrow key moves the edge, in pixels. */
const KEY_STEP = 16;

/**
 * A panel on the left or right of the page. The user can drag its edge and collapse it, and the browser
 * remembers both. While it is collapsed, its content isn't mounted and costs nothing.
 */
export function SidePanel({ title, side, minWidth, defaultWidth, maxWidth, children }: Props) {
  const contentId = useId();
  const [storedWidth, storeWidth] = useStored(`${title} width`);
  const [collapsed, storeCollapsed] = useStored(`${title} collapsed`);
  /** While the edge is dragged: the width, and how far the mouse is from the edge. */
  const [drag, setDrag] = useState<{ width: number; offset: number } | null>(null);
  const isCollapsed = collapsed === "true";
  /** Moving the mouse by one pixel to the right changes the width by this. */
  const growth = side === "left" ? 1 : -1;
  const clamp = (width: number) => Math.min(Math.max(Math.round(width), minWidth), maxWidth);
  const width = drag?.width ?? clamp(Number(storedWidth) || defaultWidth);

  function onPointerDown({ button, clientX, pointerId, currentTarget }: PointerEvent) {
    if (button !== 0) return;
    // Keeps the drag going when the mouse leaves the narrow edge.
    currentTarget.setPointerCapture(pointerId);
    setDrag({ width, offset: width - growth * clientX });
  }

  function onPointerMove({ clientX }: PointerEvent) {
    if (drag) setDrag({ ...drag, width: clamp(drag.offset + growth * clientX) });
  }

  function endDrag() {
    if (drag) storeWidth(String(drag.width));
    setDrag(null);
  }

  function onKeyDown(event: KeyboardEvent) {
    const widths: Record<string, number> = {
      ArrowLeft: width - growth * KEY_STEP,
      ArrowRight: width + growth * KEY_STEP,
      Home: minWidth,
      End: maxWidth,
    };
    if (!(event.key in widths)) return;
    event.preventDefault();
    storeWidth(String(clamp(widths[event.key])));
  }

  return (
    <aside
      className={styles.panel}
      aria-label={title}
      data-side={side}
      data-collapsed={isCollapsed}
      style={isCollapsed ? undefined : { width }}
    >
      {!isCollapsed && (
        <div
          className={styles.edge}
          data-dragged={drag !== null}
          role="separator"
          aria-label={`Width of ${title}`}
          aria-orientation="vertical"
          aria-controls={contentId}
          aria-valuemin={minWidth}
          aria-valuenow={width}
          aria-valuemax={maxWidth}
          tabIndex={0}
          title="Drag to resize, double-click to reset"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onLostPointerCapture={endDrag}
          onDoubleClick={() => storeWidth(String(defaultWidth))}
          onKeyDown={onKeyDown}
        />
      )}
      <header className={styles.header}>
        <button
          type="button"
          aria-label={`${isCollapsed ? "Show" : "Hide"} ${title}`}
          aria-expanded={!isCollapsed}
          aria-controls={contentId}
          title={`${isCollapsed ? "Show" : "Hide"} ${title}`}
          onClick={() => storeCollapsed(String(!isCollapsed))}
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d={isCollapsed === (side === "right") ? "M10 3 5 8l5 5" : "m6 3 5 5-5 5"} />
          </svg>
        </button>
        {!isCollapsed && <h1>{title}</h1>}
      </header>
      <div id={contentId} className={styles.content} hidden={isCollapsed}>
        {!isCollapsed && children}
      </div>
    </aside>
  );
}
