import {
  LAYER_TAG_BITS,
  layerKey,
  packReference,
  unpackReference,
  type GdsFile,
  type Orientation,
} from "@/gds/parse";
import type { RecordList } from "@/gds/record-list";
import { textAt, type Texts } from "@/gds/text-table";
import { turn, turnBack, type PlacedCell } from "@/gds/walk";
import type { Tech } from "@/pdk/tech";

import type { Box } from "./drawings";
import { boxInCopy, COPY_NUMBERS, packOrientation, unpackOrientation } from "./macros";

/** The names of nets and instances in a file, as compact as possible. */
export interface LayoutNames {
  /** All cells that have names in them. */
  cells: NamedCell[];
  /** The layers of the shapes, as in `GdsFile.namedLayers`. */
  layers: number[];
  /** The names of all cells that are placed, as in `GdsFile.names`. */
  placed: string[];
  texts: Texts;
}

/** A cell in the file that has names in it. Positions count from its own origin. */
interface NamedCell {
  name: string;
  /** As in `Names`. */
  shapes: Int32Array<ArrayBuffer>;
  cells: Int32Array<ArrayBuffer>;
  /** Has all of its shapes with names. */
  extent: Box;
  /** Where its origin is everywhere it is placed, like in `Macro.copies`. */
  copies: Int32Array<ArrayBuffer>;
}

/** Where a cell is: its origin, from the corner of the first site, and its orientation. */
export interface Place extends Orientation {
  x: number;
  y: number;
}

/** Cells that are placed more often are small, like vias. It isn't worth it to list all places. */
const MOST_COPIES = 1000;

/**
 * Collects the names in some cells, given all of their places. `origin` is the corner of the first
 * site. Only keeps the names of standard cells, of macros, and of cells that have names in them.
 */
export function collectNames(
  gds: GdsFile,
  placed: PlacedCell[],
  origin: { x: number; y: number },
  isKept: (name: string) => boolean,
): LayoutNames | null {
  const groups = Map.groupBy(placed, ({ name }) => name);
  for (const [name, places] of groups) {
    const count = places.reduce((sum, { count }) => sum + count, 0);
    if (!gds.cells.get(name)?.names || count > MOST_COPIES) groups.delete(name);
  }
  if (groups.size === 0) return null;
  const isListed = gds.names.map((name) => isKept(name) || groups.has(name));
  const cells = [...groups].map(([name, places]): NamedCell => {
    const { shapes, cells } = gds.cells.get(name)!.names!;
    const copies = places.flatMap(({ places, ...orientation }) =>
      places.flatMap((list) =>
        Array.from({ length: list.length / 2 }, (_, i) => [
          ...[list[i * 2] - origin.x, list[i * 2 + 1] - origin.y],
          packOrientation(orientation),
        ]),
      ),
    );
    const points = numbersOf(shapes);
    return {
      ...{ name, shapes: points, extent: extentOf(points) },
      cells: cellsIn(cells, isListed),
      copies: Int32Array.from(copies.flat()),
    };
  });
  return { cells, layers: gds.namedLayers, placed: gds.names, texts: gds.texts.texts };
}

function numbersOf(list: RecordList): Int32Array<ArrayBuffer> {
  const numbers = new Int32Array(list.length);
  let next = 0;
  for (const chunk of list.chunks()) {
    numbers.set(chunk, next);
    next += chunk.length;
  }
  return numbers;
}

/** The cells that are listed, given for each name whether it is. */
function cellsIn(cells: RecordList, isListed: boolean[]): Int32Array<ArrayBuffer> {
  const all = numbersOf(cells);
  let next = 0;
  for (let i = 0; i < all.length; i += 4) {
    if (!isListed[unpackReference(all[i]).name]) continue;
    all.copyWithin(next, i, i + 4);
    next += 4;
  }
  return all.slice(0, next);
}

function extentOf(shapes: Int32Array): Box {
  const extent: Box = [Infinity, Infinity, -Infinity, -Infinity];
  for (let i = 0; i < shapes.length; i += 3) {
    const [x, y] = [shapes[i] >> LAYER_TAG_BITS, shapes[i + 1] >> LAYER_TAG_BITS];
    if (x < extent[0]) extent[0] = x;
    if (y < extent[1]) extent[1] = y;
    if (x > extent[2]) extent[2] = x;
    if (y > extent[3]) extent[3] = y;
  }
  return extent;
}

/** Everything that the names take in memory, to hand it over to the page without a copy. */
export function nameBuffers({ cells, texts }: LayoutNames): ArrayBuffer[] {
  const lists = cells.flatMap(({ shapes, cells, copies }) => [shapes, cells, copies]);
  return [...lists, texts.bytes, texts.starts].map(({ buffer }) => buffer);
}

/**
 * Finds the names of nets and instances. It goes through all of a cell's names, which takes some
 * milliseconds for millions of them. So they need no lists to search them.
 */
export class NameFinder {
  constructor(
    private readonly names: LayoutNames,
    private readonly tech: Tech,
  ) {}

  /**
   * The name of the net that some boxes are a part of. They have to be all of a shape. If it is in a
   * cell that has a name itself, that comes first.
   */
  netOf(layer: number, boxes: Box[]): string | null {
    const { gds, fill } = this.tech.layers[layer];
    const keys = [gds, ...(fill ? [fill] : [])].map((key) => layerKey(...key));
    const isOnLayer = this.names.layers.map((key) => keys.includes(key));
    if (!isOnLayer.includes(true)) return null;
    for (const cell of this.names.cells) {
      for (let at = 0; at < cell.copies.length; at += COPY_NUMBERS) {
        const name = this.netIn(
          cell,
          boxes.map((box) => boxInCopy(box, cell.copies, at)),
          isOnLayer,
        );
        if (name !== null) return this.pathOf(cell, at, name);
      }
    }
    return null;
  }

  /** The name of the instance of a cell at a place. */
  instanceAt(cell: string, place: Place): string | null {
    const index = this.names.placed.indexOf(cell);
    if (index < 0) return null;
    for (const outer of this.names.cells) {
      const { cells, copies } = outer;
      for (let at = 0; at < copies.length; at += COPY_NUMBERS) {
        const [originX, originY] = [copies[at], copies[at + 1]];
        const turned = unpackOrientation(copies[at + 2]);
        const [x, y] = turnBack(turned, place.x - originX, place.y - originY);
        const bits = packReference(index, orientationIn(turned, place));
        for (let i = 0; i < cells.length; i += 4) {
          if (cells[i + 1] !== x || cells[i + 2] !== y || cells[i] !== bits) continue;
          return this.pathOf(outer, at, textAt(this.names.texts, cells[i + 3]));
        }
      }
    }
    return null;
  }

  /** Puts the names of all instances around something in front of its own. */
  private pathOf({ name: cell, copies }: NamedCell, at: number, name: string): string {
    const orientation = unpackOrientation(copies[at + 2]);
    const outer = this.instanceAt(cell, { ...orientation, x: copies[at], y: copies[at + 1] });
    return outer === null ? name : `${outer}/${name}`;
  }

  /** The name of the first shape in one of the boxes, as seen from the cell. */
  private netIn({ shapes, extent }: NamedCell, boxes: Box[], isOnLayer: boolean[]): string | null {
    const near = boxes.filter(
      ([x0, y0, x1, y1]) =>
        x0 <= extent[2] && x1 >= extent[0] && y0 <= extent[3] && y1 >= extent[1],
    );
    if (near.length === 0) return null;
    const [x0, y0] = [0, 1].map((axis) => Math.min(...near.map((box) => box[axis])));
    const [x1, y1] = [2, 3].map((axis) => Math.max(...near.map((box) => box[axis])));
    const mask = 2 ** LAYER_TAG_BITS - 1;
    for (let i = 0; i < shapes.length; i += 3) {
      const x = shapes[i] >> LAYER_TAG_BITS;
      if (x < x0 || x > x1) continue;
      const y = shapes[i + 1] >> LAYER_TAG_BITS;
      if (y < y0 || y > y1) continue;
      const layer = (shapes[i] & mask) | ((shapes[i + 1] & mask) << LAYER_TAG_BITS);
      // Shapes that touch are the same net, so the edges count, too.
      const isInside = near.some((box) => x >= box[0] && x <= box[2] && y >= box[1] && y <= box[3]);
      if (isOnLayer[layer] && isInside) return textAt(this.names.texts, shapes[i + 2]);
    }
    return null;
  }
}

/** How something is turned inside of a cell, if both of them are turned as given. */
function orientationIn(cell: Orientation, inner: Orientation): Orientation {
  const turns = inner.quarterTurns - cell.quarterTurns;
  return {
    mirrored: cell.mirrored !== inner.mirrored,
    quarterTurns: ((cell.mirrored ? -turns : turns) + 4) % 4,
  };
}

/** Where a cell is placed, given where a point in it is. */
export function placeAround(orientation: Orientation, point: number[], at: number[]): Place {
  const [x, y] = turn(orientation, point[0], point[1]);
  return { ...orientation, x: at[0] - x, y: at[1] - y };
}
