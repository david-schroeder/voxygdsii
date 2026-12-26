import type { GrowOptions } from "./connections";
import { MOST_BOXES } from "./net-finder";

/** What the user can choose about nets. */
export interface NetSettings extends Omit<GrowOptions, "isBarred" | "mostCells"> {
  /** Nets with more shapes than this aren't followed, so only the shape itself is highlighted. */
  mostShapes: number;
  /** How many of the connected cells and nets are highlighted. */
  mostConnected: number;
  /** Growing asks first if it would add more cells than this. */
  mostGrown: number;
}

export const DEFAULT_NET_SETTINGS: NetSettings = {
  ...{ mostShapes: MOST_BOXES, mostConnected: 200, mostGrown: 200 },
  ...{ endsAtRegisters: true, followsClocks: false, followsResets: false },
};

/** The range of each limit. */
export const NET_LIMITS = {
  mostShapes: [100, 200_000],
  mostConnected: [1, 2000],
  mostGrown: [1, 5000],
} as const;
/** Growing never adds more cells than this at once. */
export const MOST_ADDED = NET_LIMITS.mostGrown[1];

/** Takes what was stored before. What is missing or doesn't make sense is as in the defaults. */
export function readNetSettings(stored: string | null): NetSettings {
  let known: Partial<Record<string, unknown>> = {};
  try {
    known = (JSON.parse(stored ?? "{}") as typeof known | null) ?? {};
  } catch {
    // An older version can have stored something else.
  }
  const settings = { ...DEFAULT_NET_SETTINGS };
  for (const key of ["endsAtRegisters", "followsClocks", "followsResets"] as const) {
    if (typeof known[key] === "boolean") settings[key] = known[key];
  }
  for (const key of Object.keys(NET_LIMITS) as (keyof typeof NET_LIMITS)[]) {
    const [least, most] = NET_LIMITS[key];
    const value = known[key];
    if (typeof value === "number" && value >= least && value <= most) settings[key] = value;
  }
  return settings;
}
