export function formatCount(count: number): string {
  return count.toLocaleString("en-US");
}

/** With 1 MB as a million bytes, like in file managers. */
export function formatBytes(bytes: number): string {
  if (bytes >= 999.95e6) return `${(bytes / 1e9).toFixed(2)} GB`;
  if (bytes >= 99_950) return `${(bytes / 1e6).toFixed(1)} MB`;
  return bytes > 0 ? `${Math.max(bytes / 1e3, 0.1).toFixed(1)} kB` : "0";
}

/** A time in ms, precise enough to compare it with a frame. */
export function formatTime(ms: number): string {
  if (ms >= 999.5) return `${(ms / 1000).toFixed(1)} s`;
  return `${ms < 99.95 ? ms.toFixed(1) : ms.toFixed(0)} ms`;
}

/** A length in nm without rounding it, because shapes are often only a few nm wide. */
export function formatExactLength(nm: number): string {
  const [value, unit] = Math.abs(nm) >= 1000 ? [nm / 1000, "µm"] : [nm, "nm"];
  return `${value.toLocaleString("en-US", { maximumFractionDigits: 5 })} ${unit}`;
}

/** A length in nm, in µm or mm. */
export function formatLength(nm: number): string {
  const [value, unit] = nm >= 999.95e3 ? [nm / 1e6, "mm"] : [nm / 1e3, "µm"];
  return `${value.toFixed(value < 9.995 ? 2 : 1)} ${unit}`;
}
