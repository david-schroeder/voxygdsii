import { useState, useSyncExternalStore } from "react";

import { NET_LIMITS, type NetSettings } from "@/viewer/net-settings";
import type { Viewport } from "@/viewer/viewport";

import { formatCount } from "./format";
import { nameOfNet } from "./names";
import styles from "./settings-panel.module.css";

const LIMITS: { key: keyof typeof NET_LIMITS; name: string; hint: string }[] = [
  {
    ...{ key: "mostShapes", name: "Most shapes per net" },
    hint: "Of larger nets, only the shape itself is highlighted. Supplies are found in another way, so they can be larger.",
  },
  {
    ...{ key: "mostConnected", name: "Most connected shown" },
    hint: "How many cells and nets are highlighted while “Connected” is on",
  },
  {
    ...{ key: "mostGrown", name: "Ask before adding more than" },
    hint: "How many cells “Drivers” and “Loads” add at once without asking first",
  },
];
const RULES: { key: "endsAtRegisters" | "followsClocks" | "followsResets"; name: string }[] = [
  { key: "endsAtRegisters", name: "End at flip-flops and latches" },
  { key: "followsClocks", name: "Go through clock pins" },
  { key: "followsResets", name: "Go through reset pins" },
];

interface Props {
  viewport: Viewport;
  onChange: (settings: NetSettings) => void;
}

/** Limits for nets, and where “Drivers” and “Loads” end. */
export function NetSection({ viewport, onChange }: Props) {
  const { nets, barred } = useSyncExternalStore(viewport.onHandling, viewport.getHandling);
  return (
    <section aria-label="Nets">
      <h2>Nets</h2>
      {LIMITS.map(({ key, name, hint }) => (
        <NumberField
          key={key}
          {...{ name, hint, value: nets[key], range: NET_LIMITS[key] }}
          onChange={(value) => onChange({ ...nets, [key]: value })}
        />
      ))}
      <h3>Drivers and loads</h3>
      <ul>
        {RULES.map(({ key, name }) => (
          <li key={key}>
            <label>
              <input
                type="checkbox"
                checked={nets[key]}
                onChange={({ target }) => onChange({ ...nets, [key]: target.checked })}
              />
              {name}
            </label>
          </li>
        ))}
      </ul>
      <p>
        They never follow supplies, larger nets than above
        {barred.length > 0 ? ", and these:" : ", and nets that you exclude in their details."}
      </p>
      {barred.length > 0 && (
        <ul aria-label="Nets that aren’t followed">
          {barred.map((shape, i) => {
            const name = nameOfNet(shape);
            return (
              <li key={i} className={styles.barred}>
                <span>{name}</span>
                <button
                  type="button"
                  aria-label={`Follow ${name} again`}
                  onClick={() => viewport.bar(shape, false)}
                >
                  ×
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

interface NumberProps {
  name: string;
  hint: string;
  value: number;
  range: readonly [least: number, most: number];
  onChange: (value: number) => void;
}

/** Only takes numbers in the range. While the user types something else, the last one stays. */
function NumberField({ name, hint, value, range: [least, most], onChange }: NumberProps) {
  const [text, setText] = useState<string | null>(null);
  return (
    <label className={styles.number} title={`${hint}. From ${least} to ${formatCount(most)}.`}>
      {name}
      <input
        type="number"
        {...{ min: least, max: most, value: text ?? value }}
        onChange={({ target }) => {
          setText(target.value);
          const typed = target.valueAsNumber;
          if (Number.isInteger(typed) && typed >= least && typed <= most) onChange(typed);
        }}
        onBlur={() => setText(null)}
      />
    </label>
  );
}
