import { PDKS, type Pdk } from "@/pdk";
import type { Content, View } from "@/viewer/viewport";

import styles from "./layer-panel.module.css";

interface Props {
  view: View;
  /** URLs of the designs whose files are there. */
  designs: string[];
  onSelectPdk: (pdk: Pdk) => void;
  onSelectContent: (content: Content) => void;
}

/** Lets the user pick a PDK and what to show, and lists the layers from top to bottom. */
export function LayerPanel({ view, designs, onSelectPdk, onSelectContent }: Props) {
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
        onChange={(event) => onSelectContent(contentOf(event.target.value))}
      >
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
  return content.kind === "random" ? "random" : `${content.kind}/${content.name}`;
}

function contentOf(value: string): Content {
  const [kind, ...name] = value.split("/");
  if (kind !== "design" && kind !== "cell") return { kind: "random" };
  return { kind, name: name.join("/") };
}
