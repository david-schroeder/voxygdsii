import { useSyncExternalStore } from "react";

/** What was stored since the page was opened. Browsers can refuse to store anything for longer. */
const values = new Map<string, string>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function read(key: string): string | null {
  try {
    return values.get(key) ?? localStorage.getItem(key);
  } catch {
    return null;
  }
}

function store(key: string, value: string): void {
  values.set(key, value);
  try {
    localStorage.setItem(key, value);
  } catch {
    // It still lasts until the page is closed.
  }
  listeners.forEach((listener) => listener());
}

/** A setting that the browser remembers. Null if it was never set. */
export function useStored(key: string): [value: string | null, store: (value: string) => void] {
  const value = useSyncExternalStore(
    subscribe,
    () => read(key),
    () => null,
  );
  return [value, (value) => store(key, value)];
}
