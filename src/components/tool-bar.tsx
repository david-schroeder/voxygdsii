import { useSyncExternalStore } from "react";

import type { Direction, Step } from "@/viewer/connections";
import { MOST_ADDED } from "@/viewer/net-settings";
import type { Tool } from "@/viewer/tools";
import type { Viewport } from "@/viewer/viewport";

import { formatCount } from "./format";
import styles from "./tool-bar.module.css";
const TOOLS: { tool: Tool; name: string; hint: string }[] = [
  { tool: "shape", name: "Shape", hint: "Click to select a shape alone." },
  { tool: "net", name: "Net", hint: "Click to select a shape and everything connected to it." },
  {
    ...{ tool: "cell", name: "Cell" },
    hint: "Click to select a standard cell. This looks through all metal above it.",
  },
];
const GROWING: { direction: Direction; name: string; shortcut: string; hint: string }[] = [
  {
    ...{ direction: "drivers", name: "Drivers", shortcut: "Q" },
    hint: "Also selects the cells that drive the selection, and the nets on the way there.",
  },
  {
    ...{ direction: "loads", name: "Loads", shortcut: "E" },
    hint: "Also selects the cells that the selection goes to, and the nets on the way there.",
  },
];
const ABOUT_GROWING = "The settings for nets have the limits, and where this ends.";
const ABOUT_TOOLS =
  "Shift+click selects more, or deselects. Hold the key to use this tool only until you release it.";

/** Chooses what clicks select, and does things with the selection and the camera. */
export function ToolBar({ viewport }: { viewport: Viewport }) {
  const handling = useSyncExternalStore(viewport.onHandling, viewport.getHandling);
  const { tool: active, darkensRest, showsConnected } = handling;
  const { next, asked, isWaiting } = useSyncExternalStore(
    viewport.onSelection,
    viewport.getSurroundings,
  );
  const selection = useSyncExternalStore(viewport.onSelection, viewport.getSelection);
  const isEmpty = selection.length === 0;
  return (
    <div className={styles.area}>
      {asked && next[asked] && (
        <p role="status">{question(next[asked], asked === "drivers" ? "Q" : "E")}</p>
      )}
      <div className={styles.bar} role="toolbar" aria-label="Tools">
        <div>
          {TOOLS.map(({ tool, name, hint }) => (
            <Button
              {...{ name, shortcut: name[0], title: `${hint} ${ABOUT_TOOLS}` }}
              key={tool}
              isOn={tool === active}
              onClick={() => viewport.toggleTool(tool)}
            />
          ))}
        </div>
        <div>
          <Button
            {...{ name: "Darken rest", shortcut: "D", isOn: darkensRest }}
            title="Makes everything darker that isn’t selected. Otherwise, the selection is brighter."
            onClick={() => viewport.toggleDarkening()}
          />
          <Button
            {...{ name: "Connected", shortcut: "X", isOn: showsConnected }}
            title="Also highlights what is connected to the selection: the cells that a net goes to, or the nets at a cell’s pins. The panel on the right lists them."
            onClick={() => viewport.toggleConnected()}
          />
        </div>
        <div>
          {GROWING.map(({ direction, name, shortcut, hint }) => {
            const count = isWaiting ? "…" : countIn(next[direction]);
            return (
              <Button
                {...{ name, shortcut, count, isDisabled: isWaiting || !count }}
                key={direction}
                title={`${hint} ${ABOUT_GROWING}`}
                onClick={() => viewport.grow(direction)}
              />
            );
          })}
        </div>
        <div>
          <Button
            {...{ name: "Zoom to selection", shortcut: "F", isDisabled: isEmpty }}
            title="Moves the camera to what is selected. It keeps looking in the same direction."
            onClick={() => viewport.zoomToSelection()}
          />
          <Button
            {...{ name: "Clear", shortcut: "Esc", isDisabled: isEmpty }}
            title="Deselects everything."
            onClick={() => viewport.select([])}
          />
          <Button
            {...{ name: "Reset view", shortcut: "R" }}
            title="Moves the camera back to the start. Drag to orbit, drag with the right button or use the arrow keys to pan, and scroll to zoom."
            onClick={() => viewport.resetView()}
          />
        </div>
      </div>
    </div>
  );
}

/** How much growing would add. Undefined if that is nothing, or not known yet. */
function countIn(step: Step | null): string | undefined {
  if (!step) return undefined;
  const { cells, nets, isComplete } = step;
  if (!isComplete) return `>${formatCount(cells.length - 1)}`;
  if (cells.length > 0) return `+${formatCount(cells.length)}`;
  return nets.length > 0 ? `+${nets.length} ${nets.length === 1 ? "net" : "nets"}` : undefined;
}

/** What to say before adding many cells. */
function question({ cells, isComplete }: Step, key: string): string {
  if (isComplete) {
    return `This adds ${formatCount(cells.length)} cells. Press ${key} or the button again to add them.`;
  }
  const isTooMany = cells.length > MOST_ADDED;
  const rest = isTooMany ? "That is too many to add at once." : "Counting them…";
  return `More than ${formatCount(cells.length - 1)} cells come next. ${rest}`;
}
interface ButtonProps {
  name: string;
  /** The key that does the same. */
  shortcut: string;
  title: string;
  /** How much it would do. */
  count?: string;
  /** Only for buttons that switch something. */
  isOn?: boolean;
  isDisabled?: boolean;
  onClick: () => void;
}

function Button({ name, shortcut, title, count, isOn, isDisabled, onClick }: ButtonProps) {
  return (
    <button
      type="button"
      {...{ title, onClick }}
      disabled={isDisabled}
      aria-pressed={isOn}
      aria-keyshortcuts={shortcut === "Esc" ? "Escape" : shortcut}
    >
      {name} {count && <span>{count}</span>} <kbd aria-hidden="true">{shortcut}</kbd>
    </button>
  );
}
