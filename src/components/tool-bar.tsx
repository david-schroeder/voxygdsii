import { useSyncExternalStore } from "react";

import type { Tool } from "@/viewer/tools";
import type { Viewport } from "@/viewer/viewport";

import styles from "./tool-bar.module.css";

const TOOLS: { tool: Tool; name: string; hint: string }[] = [
  { tool: "shape", name: "Shape", hint: "Click to select a shape alone." },
  { tool: "net", name: "Net", hint: "Click to select a shape and everything connected to it." },
  {
    ...{ tool: "cell", name: "Cell" },
    hint: "Click to select a standard cell. This looks through all metal above it.",
  },
];
const ABOUT_TOOLS =
  "Shift+click selects more, or deselects. Hold the key to use this tool only until you release it.";

/** Chooses what clicks select, and does things with the selection and the camera. */
export function ToolBar({ viewport }: { viewport: Viewport }) {
  const { tool: active, darkensRest } = useSyncExternalStore(
    viewport.onHandling,
    viewport.getHandling,
  );
  const selection = useSyncExternalStore(viewport.onSelection, viewport.getSelection);
  const isEmpty = selection.length === 0;
  return (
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
  );
}

interface ButtonProps {
  name: string;
  /** The key that does the same. */
  shortcut: string;
  title: string;
  /** Only for buttons that switch something. */
  isOn?: boolean;
  isDisabled?: boolean;
  onClick: () => void;
}

function Button({ name, shortcut, title, isOn, isDisabled, onClick }: ButtonProps) {
  return (
    <button
      type="button"
      {...{ title, onClick }}
      disabled={isDisabled}
      aria-pressed={isOn}
      aria-keyshortcuts={shortcut === "Esc" ? "Escape" : shortcut}
    >
      {name} <kbd aria-hidden="true">{shortcut}</kbd>
    </button>
  );
}
