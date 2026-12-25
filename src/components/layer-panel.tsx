import { useMemo, useRef } from "react";
import { PDKS, type Pdk } from "@/pdk";
import type { Content, View } from "@/viewer/viewport";

import styles from "./layer-panel.module.css";

interface Props {
  view: View;
  /** All cells of the PDK. Empty until they are known. */
  cellNames: string[];
  /** URLs of the designs whose files are there. */
  designs: string[];
  /** The user's own file, if it is made with this PDK. */
  file: File | null;
  /** What is going on, and what went wrong. */
  status: string | null;
  problem: string | null;
  onOpenFile: (file: File) => void;
  onSelectPdk: (pdk: Pdk) => void;
  onSelectContent: (content: Content) => void;
  /** Gets the layers to hide, as indices into `Tech.layers`. All others are shown. */
  onHideLayers: (hidden: ReadonlySet<number>) => void;
}

/** Lets the user pick a PDK, what to show, and which layers of it. */
export function LayerPanel(props: Props) {
  const { view, cellNames, designs, file, status, problem } = props;
  const { onOpenFile, onSelectPdk, onSelectContent, onHideLayers } = props;
  const fileInput = useRef<HTMLInputElement>(null);
  const { pdk } = view;
  const sortedNames = useMemo(
    () => cellNames.toSorted((a, b) => a.localeCompare(b, "en", { numeric: true })),
    [cellNames],
  );
  return (
    <aside className={styles.panel}>
      <select
        aria-label="PDK"
        value={pdk.id}
        onChange={(event) => {
          const chosen = PDKS.find(({ id }) => id === event.target.value);
          if (chosen) onSelectPdk(chosen);
        }}
      >
        {PDKS.map(({ id, tech }) => (
          <option key={id} value={id}>
            {tech.name}
          </option>
        ))}
      </select>
      <select
        aria-label="Layout"
        value={valueOf(view.content)}
        onChange={(event) => onSelectContent(contentOf(event.target.value, file))}
      >
        {file && <option value="file">{file.name}</option>}
        {pdk.designs
          .filter(({ url }) => designs.includes(url))
          .map(({ name }) => (
            <option key={name} value={valueOf({ kind: "design", name })}>
              {name}
            </option>
          ))}
        <option value={valueOf({ kind: "random" })}>Random rows</option>
        <optgroup label="Single cells">
          {sortedNames.map((name) => (
            <option key={name} value={valueOf({ kind: "cell", name })}>
              {name}
            </option>
          ))}
        </optgroup>
      </select>
      <button type="button" onClick={() => fileInput.current?.click()}>
        Open GDSII file…
      </button>
      <input
        ref={fileInput}
        type="file"
        accept=".gds,.gds2,.gdsii,.gz"
        aria-label="GDSII file"
        hidden
        onChange={({ target }) => {
          if (target.files?.[0]) onOpenFile(target.files[0]);
          // Otherwise, choosing the same file again would do nothing.
          target.value = "";
        }}
      />
      {status && (
        <p className={styles.status} role="status">
          {status}
        </p>
      )}
      {problem && (
        <p className={styles.problem} role="alert">
          {problem}
        </p>
      )}
      <LayerList view={view} onHide={onHideLayers} />
    </aside>
  );
}

/** All layers from top to bottom, with checkboxes to show and hide them. */
function LayerList({
  view: { pdk, layout, hidden },
  onHide,
}: {
  view: View;
  onHide: Props["onHideLayers"];
}) {
  const { layers } = pdk.tech;
  const all = [...layers.keys()];
  const highestFirst = all.toSorted((a, b) => layers[b].bottom - layers[a].bottom);

  function toggle(index: number) {
    const changed = new Set(hidden);
    if (!changed.delete(index)) changed.add(index);
    onHide(changed);
  }

  return (
    <section aria-label="Layers">
      <div className={styles.all}>
        <button type="button" disabled={hidden.size === 0} onClick={() => onHide(new Set())}>
          Show all
        </button>
        <button
          type="button"
          disabled={hidden.size === layers.length}
          onClick={() => onHide(new Set(all))}
        >
          Hide all
        </button>
      </div>
      <ul>
        {highestFirst.map((index) => {
          const { name, color, bottom, thickness, source } = layers[index];
          const top = Number((bottom + thickness).toFixed(1));
          return (
            <li key={name} data-unused={!layout.layers.has(index)} title={`Height from: ${source}`}>
              <label>
                <input
                  type="checkbox"
                  style={{ color }}
                  checked={!hidden.has(index)}
                  onChange={() => toggle(index)}
                />
                {name}
              </label>
              <button
                type="button"
                aria-label={`Show only ${name}`}
                onClick={() => onHide(new Set(all.filter((other) => other !== index)))}
              >
                only
              </button>
              <span className={styles.heights}>
                {bottom} to {top} nm
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** Content as the value of an option, like `cell/INVx1_ASAP7_75t_R`. */
function valueOf(content: Content): string {
  if (content.kind === "random" || content.kind === "file") return content.kind;
  return `${content.kind}/${content.name}`;
}

function contentOf(value: string, file: File | null): Content {
  if (value === "file" && file) return { kind: "file", file };
  const [kind, ...name] = value.split("/");
  if (kind !== "design" && kind !== "cell") return { kind: "random" };
  return { kind, name: name.join("/") };
}
