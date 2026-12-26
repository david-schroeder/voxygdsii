import type { GdsFile } from "@/gds/parse";
import { textAt } from "@/gds/text-table";
import type { Tech } from "@/pdk/tech";

import { layersFor, namedPoint } from "./named-layers";

/** A pin of a standard cell, and a point on it, from the corner of the cell's space in grid units. */
export interface Pin {
  name: string;
  /** Index into `Tech.layers`. */
  layer: number;
  x: number;
  y: number;
}

/** Finds the pins of a cell, given the corner of its space. Libraries have a label on each of them. */
export function pinsOf(gds: GdsFile, tech: Tech, cell: string, corner: [number, number]): Pin[] {
  return gds.cells.get(cell)!.names.flatMap(({ part, shapes }) => {
    const { layers: keys, texts } = gds.parts[part];
    const layers = layersFor(keys, tech);
    const pins: Pin[] = [];
    for (const chunk of shapes.chunks()) {
      for (let i = 0; i < chunk.length; i += 3) {
        const { key, x, y } = namedPoint(chunk[i], chunk[i + 1]);
        const layer = layers[key] ?? -1;
        if (layer < 0) continue;
        const name = textAt(texts, chunk[i + 2]);
        pins.push({ name, layer, x: x - corner[0], y: y - corner[1] });
      }
    }
    return pins;
  });
}
