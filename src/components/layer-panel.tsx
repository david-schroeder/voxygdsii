import { PDKS, type Pdk } from "@/pdk";
import type { View } from "@/viewer/viewport";

import styles from "./layer-panel.module.css";

interface Props {
  view: View;
  onSelect: (pdk: Pdk, cellName: string | null) => void;
}

/** Lets the user pick a PDK and a cell, and lists the layers from top to bottom. */
export function LayerPanel({ view, onSelect }: Props) {
  const { library } = view.rows;
  const { layers } = library.tech;
  const cellNames = [...library.cells.keys()].sort((a, b) =>
    a.localeCompare(b, "en", { numeric: true }),
  );
  const highestFirst = [...layers.keys()].sort((a, b) => layers[b].bottom - layers[a].bottom);

  return (
    <aside className={styles.panel}>
      <select
        aria-label="PDK"
        value={view.pdk.id}
        onChange={(event) => {
          const chosen = PDKS.find(({ id }) => id === event.target.value);
          if (chosen) onSelect(chosen, null);
        }}
      >
        {PDKS.map(({ id, tech }) => (
          <option key={id} value={id}>
            {tech.name}
          </option>
        ))}
      </select>
      <select
        aria-label="Cell"
        value={view.cellName ?? ""}
        onChange={(event) => onSelect(view.pdk, event.target.value || null)}
      >
        <option value="">Random rows</option>
        {cellNames.map((name) => (
          <option key={name}>{name}</option>
        ))}
      </select>
      <ul>
        {highestFirst.map((index) => {
          const { name, color, bottom, thickness, source } = layers[index];
          const top = Number((bottom + thickness).toFixed(1));
          return (
            <li
              key={name}
              className={view.rows.layers.has(index) ? undefined : styles.unused}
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
