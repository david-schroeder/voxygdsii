import { nameBuffers } from "./shape-names";
import type { StoredLayer, StoredLayout, StoredTiles } from "./stored-layout";

/** What a layout takes in GPU memory, in bytes. The image isn't part of it. */
export interface GpuMemory {
  /** The room for shapes outside the cells. */
  tiles: number;
  /** How many tiles are in it. */
  loadedTiles: number;
  /** The maps for distant views. */
  maps: number;
  /** The place of every cell, and where the rows start. */
  cells: number;
  /** All cell libraries that are loaded. */
  libraries: number;
}

/** What a layer has outside the cells, in bytes. */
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
  /** By layer, as in `Layout.loose`. */
  loose: LooseMemory[];
  cells: number;
  library: number;
  /** What the file calls nets and instances. */
  names: number;
}

/** All of the layout stays in the page's memory, and the GPU gets what it needs from there. */
export function pageMemoryOf({ layout, cells, rows, loose, macros }: StoredLayout): PageMemory {
  const { layerData, cellData, runData, rectData } = layout.library;
  const names = layout.names ? nameBuffers(layout.names) : [];
  return {
    loose: loose.map(({ tiles, map }, i) =>
      looseMemoryOf([tiles, ...macros.map(({ layers }) => layers[i])], map),
    ),
    cells: cells.byteLength + rows.byteLength,
    library: totalOf([layerData, cellData, runData, rectData]),
    names: totalOf(names),
  };
}

/** Takes the tiles of the design and those of each macro. */
function looseMemoryOf(all: StoredTiles[], map: StoredLayer["map"]): LooseMemory {
  const memory = { wires: 0, boxes: 0, search: 0, map: 0 };
  memory.map = totalOf([map.finest, ...map.coarser].map(({ data }) => data));
  for (const { wires, boxes } of all.flatMap((tiles) => [...tiles.values()])) {
    memory.wires += wires?.wires.byteLength ?? 0;
    memory.boxes += boxes?.pieces.byteLength ?? 0;
    memory.search += totalOf(
      [wires, boxes].flatMap((lists) => (lists ? [lists.marks, lists.starts] : [])),
    );
  }
  return memory;
}

function totalOf(lists: { byteLength: number }[]): number {
  return lists.reduce((sum, { byteLength }) => sum + byteLength, 0);
}

/** All memory that the page uses, in bytes. Null in browsers other than those based on Chromium. */
export function pageMemoryInUse(): number | null {
  const { memory } = performance as { memory?: { usedJSHeapSize: number } };
  return memory?.usedJSHeapSize ?? null;
}
