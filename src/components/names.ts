import type { FoundShape } from "@/viewer/shape-finder";

/** What to call a net. Files don't have to tell. */
export function nameOfNet({ net }: FoundShape): string {
  return net?.name ?? "Unnamed";
}

/** What to call a standard cell: its instance, or else what kind of cell it is. */
export function nameOfCell({ instance, cell }: FoundShape): string {
  return instance ?? cell ?? "Unnamed";
}
