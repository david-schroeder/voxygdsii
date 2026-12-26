import type { View } from "@/viewer/viewport";

import styles from "./settings-panel.module.css";

interface Props {
  view: View;
  /** Gets the layers to hide, as indices into `Tech.layers`. All others are shown. */
  onHide: (hidden: ReadonlySet<number>) => void;
}

/** All layers from top to bottom, with checkboxes to show and hide them. */
export function LayerList({ view: { pdk, layout, hidden }, onHide }: Props) {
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
      <h2>Layers</h2>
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
