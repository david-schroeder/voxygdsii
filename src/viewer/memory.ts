import type { Layout } from "./layout";

/** What a layout takes in GPU memory, in bytes. The image isn't part of it. */
export interface GpuMemory {
  /** What is outside the cells, by layer, as in `Layout.loose`. */
  loose: LooseMemory[];
  /** The place of every cell, and where the rows start. */
  cells: number;
  /** All cell libraries that are loaded. */
  libraries: number;
}

export interface LooseMemory {
  wires: number;
  boxes: number;
  /** What rays need to find wires and boxes. */
  search: number;
  /** The map for distant views. */
  map: number;
}

/** What a layout takes in the page's own memory, in bytes. */
export interface PageMemory {
  cells: number;
  wires: number;
  boxes: number;
  library: number;
}

/** The layout's lists stay in the page's memory, too, so that it can be shown again. */
export function pageMemoryOf({ cells, loose, library }: Layout): PageMemory {
  const { layerData, cellData, runData, rectData } = library;
  const total = (lists: { byteLength: number }[]) =>
    lists.reduce((sum, { byteLength }) => sum + byteLength, 0);
  return {
    cells: cells.byteLength,
    wires: total(loose.flatMap(({ wires }) => wires?.shapes ?? [])),
    boxes: total(loose.flatMap(({ boxes }) => (boxes ? [boxes.pieces, boxes.keys] : []))),
    library: total([layerData, cellData, runData, rectData]),
  };
}

/** All memory that the page uses, in bytes. Null in browsers other than those based on Chromium. */
export function pageMemoryInUse(): number | null {
  const { memory } = performance as { memory?: { usedJSHeapSize: number } };
  return memory?.usedJSHeapSize ?? null;
}
