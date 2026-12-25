import { loadGds } from "@/gds/load";
import type { Tech } from "@/pdk/tech";

import { packCells, type CellLibrary } from "./cell-library";

export interface LibraryRequest {
  /** The file with the cells, as an absolute URL. */
  url: string;
  tech: Tech;
}

export type LibraryReply =
  { kind: "library"; library: CellLibrary } | { kind: "error"; error: string };

// Cutting all shapes of a PDK's cells into boxes takes long enough to be noticed.
self.onmessage = async ({ data: { url, tech } }: MessageEvent<LibraryRequest>) => {
  const reply = (message: LibraryReply) => self.postMessage(message);
  try {
    reply({ kind: "library", library: packCells(await loadGds(url), tech) });
  } catch (error) {
    reply({ kind: "error", error: error instanceof Error ? error.message : String(error) });
  }
};
