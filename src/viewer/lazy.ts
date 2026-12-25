/** Remembers what a function returns, and only calls it once somebody asks. */
export function lazy<T>(find: () => T): () => T {
  let found: { value: T } | null = null;
  return () => (found ??= { value: find() }).value;
}
