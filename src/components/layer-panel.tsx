import { useRef } from "react";

import { PDKS, type Pdk } from "@/pdk";
import type { Content, View } from "@/viewer/viewport";

import styles from "./layer-panel.module.css";

interface Props {
  view: View;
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
}

/** Lets the user pick a PDK and what to show, and lists the layers from top to bottom. */
export function LayerPanel(props: Props) {
  const { view, designs, file, status, problem } = props;
  const { onOpenFile, onSelectPdk, onSelectContent } = props;
  const fileInput = useRef<HTMLInputElement>(null);
  const { pdk, layout } = view;
  const { layers } = pdk.tech;
  const cellNames = view.cellNames.toSorted((a, b) => a.localeCompare(b, "en", { numeric: true }));
  const highestFirst = [...layers.keys()].sort((a, b) => layers[b].bottom - layers[a].bottom);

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
          {cellNames.map((name) => (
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
      <ul>
        {highestFirst.map((index) => {
          const { name, color, bottom, thickness, source } = layers[index];
          const top = Number((bottom + thickness).toFixed(1));
          return (
            <li
              key={name}
              className={layout.layers.has(index) ? undefined : styles.unused}
              title={`Height from: ${source}`}
            >
              <span className={styles.swatch} style={{ background: color }} />
              {name}
              <span className={styles.heights}>
                {bottom} to {top} nm
              </span>
            </li>
          );
        })}
      </ul>
    </aside>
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
