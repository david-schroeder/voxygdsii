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
import { tracksOf, type Tech } from "@/pdk/tech";

import { BoxMap } from "./box-map";
import type { Box } from "./drawings";
import { boxInCopy, boxOfCopy, COPY_NUMBERS, packOrientation, unpackOrientation } from "./macros";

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

/**
 * Cells that are placed more often are small, like vias. It isn't worth it to list all places, except
 * for macros.
 */
const MOST_COPIES = 1000;
/**
 * One shape with a name is enough for nets with up to this many, because `NetFinder` finds the rest
 * from there. Larger ones can be too large to be followed, so they need names in more places.
 */
const FEW_SHAPES = 5000;
/** Nets with such names can be power, also without any standard cells. */
const POWER_NAME = /^(v(dd|ss|cc|ee|pwr|gnd|pb|nb)|gnd|pwr)/i;
/** How many numbers of names to look at in one step. That takes about 0.5 ms. */
const NUMBERS_PER_STEP = 3 * 1000;
/** How many of their places to look at for each name in a cell. */
const MOST_POINTS = 16;
/** Larger ones have one on every line along x or y for each stretch of this length, as a power of two. */
const STRETCH_BITS = 15;

/**
 * Collects the names in some cells, given all of their places. `origin` is the corner of the first
 * site. Only keeps the names of standard cells, of macros, and of cells that have names in them.
 */
export function collectNames(
  gds: GdsFile,
  placed: PlacedCell[],
  origin: { x: number; y: number },
  tech: Tech,
  isKept: (name: string) => boolean,
): LayoutNames | null {
  const groups = Map.groupBy(placed, ({ name }) => name);
  for (const [name, places] of groups) {
    const count = places.reduce((sum, { count }) => sum + count, 0);
    const isKnown = count <= MOST_COPIES || isKept(name);
    if (!gds.cells.get(name)?.names || !isKnown) groups.delete(name);
  }
  if (groups.size === 0) return null;
  const isListed = gds.names.map((name) => isKept(name) || groups.has(name));
  const isUpright = layersFor(gds.namedLayers, tech).map((index) => {
    const layer = tech.layers[index];
    return layer && !!layer.tracks && tracksOf(tech, layer)?.direction === "vertical";
  });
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
    const points = neededOf(shapes, gds.texts.count, isUpright);
    return {
      ...{ name, shapes: points, extent: extentOf(points) },
      cells: cellsIn(cells, isListed),
      copies: Int32Array.from(copies.flat()),
    };
  });
  return { cells, layers: gds.namedLayers, placed: gds.names, texts: gds.texts.texts };
}

/**
 * The indices of layers, given by their keys, or -1 for those that aren't drawn. Labels often have a
 * datatype of their own, so all others with the number of a layer that conducts belong to it.
 */
function layersFor(keys: number[], { layers }: Tech): number[] {
  return keys.map((key) => {
    const own = layers.findIndex(({ gds, fill }) =>
      [gds, ...(fill ? [fill] : [])].some((drawn) => layerKey(...drawn) === key),
    );
    if (own >= 0) return own;
    return layers.findIndex(
      ({ gds, material }) =>
        gds[0] === Math.floor(key / layerKey(1, 0)) &&
        (material === "metal" || material === "polysilicon"),
    );
  });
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

/**
 * Leaves out the shapes that aren't needed to find the names of nets. `isUpright` tells for each layer
 * whether its wires run along y, or undefined if it isn't drawn.
 */
function neededOf(
  shapes: RecordList,
  nameCount: number,
  isUpright: (boolean | undefined)[],
): Int32Array<ArrayBuffer> {
  const all = numbersOf(shapes);
  const mask = 2 ** LAYER_TAG_BITS - 1;
  const layerAt = (i: number) => (all[i] & mask) | ((all[i + 1] & mask) << LAYER_TAG_BITS);
  const counts = new Uint32Array(nameCount);
  for (let i = 0; i < all.length; i += 3) {
    if (isUpright[layerAt(i)] !== undefined) counts[all[i + 2]]++;
  }
  const lines = new Map<number, Set<number>>();
  let next = 0;
  for (let i = 0; i < all.length; i += 3) {
    const [name, layer] = [all[i + 2], layerAt(i)];
    if (counts[name] === 0 || isUpright[layer] === undefined) continue;
    if (counts[name] <= FEW_SHAPES) {
      counts[name] = 0;
    } else {
      const [across, along] = isUpright[layer] ? [all[i], all[i + 1]] : [all[i + 1], all[i]];
      const kind = name * 2 ** (2 * LAYER_TAG_BITS) + layer;
      const known = lines.get(kind) ?? new Set();
      lines.set(kind, known);
      const stretch = along >> (LAYER_TAG_BITS + STRETCH_BITS);
      const place =
        (across >> LAYER_TAG_BITS) * 2 ** (33 - LAYER_TAG_BITS - STRETCH_BITS) + stretch;
      if (known.has(place)) continue;
      known.add(place);
    }
    all.copyWithin(next, i, i + 3);
    next += 3;
  }
  return all.slice(0, next);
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
  /** The layer of each key in `LayoutNames.layers`, as an index into `Tech.layers`, or -1. */
  private readonly layers: number[];

  constructor(
    private readonly names: LayoutNames,
    tech: Tech,
  ) {
    this.layers = layersFor(names.layers, tech);
  }

  /**
   * The name of a net, given all that it covers on each layer. If cells inside of others have names for
   * it as well, that of the outermost counts.
   */
  netOf(boxes: Map<number, Box[]>): string | null {
    const named = this.layers.map((layer) => (boxes.has(layer) ? layer : -1));
    const all = [...boxes].flatMap(([layer, own]) => own.map((box) => ({ layer, box })));
    let best: string[] | null = null;
    // Of cells without names for their instances, those that are placed less often come first. They
    // have the others in them.
    const cells = this.names.cells.toSorted((a, b) => a.copies.length - b.copies.length);
    const extent = extentOfBoxes(all);
    for (const cell of cells) {
      for (let at = 0; at < cell.copies.length; at += COPY_NUMBERS) {
        const own = boxOfCopy(cell.extent, cell.copies, at);
        if (!meets(own, extent)) continue;
        const near = all
          .filter(({ box }) => meets(own, box))
          .map(({ layer, box }) => ({ layer, box: boxInCopy(box, cell.copies, at) }));
        const name = netIn(cell, near, named);
        if (name === null) continue;
        const path = this.pathOf(cell, at, textAt(this.names.texts, name));
        if (!best || path.length < best.length) best = path;
        if (best.length === 1) return best[0];
      }
    }
    return best && best.join("/");
  }

  /**
   * Lists places that have the names of power nets, from the corner of the first site. In between, it
   * returns null, because it can take long to go through all names.
   */
  *powerPoints(): Generator<{ layer: number; x: number; y: number } | null> {
    const { cells, texts } = this.names;
    const mask = 2 ** LAYER_TAG_BITS - 1;
    const isPower = new Map<number, boolean>();
    for (const { shapes, copies } of cells) {
      const counts = new Map<number, number>();
      // Where there are many copies, one place in each has to do.
      const most = Math.min(MOST_POINTS, Math.ceil((MOST_COPIES * COPY_NUMBERS) / copies.length));
      for (let i = 0; i < shapes.length; i += 3) {
        if (i % NUMBERS_PER_STEP === 0) yield null;
        const name = shapes[i + 2];
        if (!isPower.has(name)) isPower.set(name, POWER_NAME.test(textAt(texts, name)));
        const count = counts.get(name) ?? 0;
        if (!isPower.get(name) || count === most) continue;
        const key = (shapes[i] & mask) | ((shapes[i + 1] & mask) << LAYER_TAG_BITS);
        const layer = this.layers[key];
        if (layer < 0) continue;
        counts.set(name, count + 1);
        const point = [shapes[i], shapes[i + 1]].map((v) => v >> LAYER_TAG_BITS);
        for (let at = 0; at < copies.length; at += COPY_NUMBERS) {
          const [x, y] = turn(unpackOrientation(copies[at + 2]), point[0], point[1]);
          yield { layer, x: copies[at] + x, y: copies[at + 1] + y };
        }
      }
    }
  }

  /** The name of the instance of a cell at a place, with those of the instances around it. */
  instanceAt(cell: string, place: Place): string | null {
    return this.pathAt(cell, place)?.join("/") ?? null;
  }

  private pathAt(cell: string, place: Place): string[] | null {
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
  private pathOf({ name: cell, copies }: NamedCell, at: number, name: string): string[] {
    const orientation = unpackOrientation(copies[at + 2]);
    const outer = this.pathAt(cell, { ...orientation, x: copies[at], y: copies[at + 1] });
    return [...(outer ?? []), name];
  }
}

/**
 * The name of the first shape in one of the boxes, as seen from the cell, or null. `named` has the
 * index of each layer in the file's list, or -1.
 */
function netIn(
  { shapes }: NamedCell,
  near: { layer: number; box: Box }[],
  named: number[],
): number | null {
  if (near.length === 0) return null;
  const [x0, y0, x1, y1] = extentOfBoxes(near);
  let map: BoxMap | null = null;
  const mask = 2 ** LAYER_TAG_BITS - 1;
  for (let i = 0; i < shapes.length; i += 3) {
    const x = shapes[i] >> LAYER_TAG_BITS;
    if (x < x0 || x > x1) continue;
    const y = shapes[i + 1] >> LAYER_TAG_BITS;
    if (y < y0 || y > y1) continue;
    const layer = named[(shapes[i] & mask) | ((shapes[i + 1] & mask) << LAYER_TAG_BITS)];
    if (layer < 0) continue;
    map ??= new BoxMap(
      Int32Array.from(
        near.flatMap(({ box }) => box.map((v, side) => (side < 2 ? Math.floor(v) : Math.ceil(v)))),
      ),
    );
    // Shapes that touch are the same net, so the edges count, too.
    if (map.find([x - 1, y - 1, x + 1, y + 1], (index) => near[index].layer === layer)) {
      return shapes[i + 2];
    }
  }
  return null;
}

function extentOfBoxes(boxes: { box: Box }[]): Box {
  const extent: Box = [Infinity, Infinity, -Infinity, -Infinity];
  for (const { box } of boxes) {
    if (box[0] < extent[0]) extent[0] = box[0];
    if (box[1] < extent[1]) extent[1] = box[1];
    if (box[2] > extent[2]) extent[2] = box[2];
    if (box[3] > extent[3]) extent[3] = box[3];
  }
  return extent;
}

/** Whether boxes overlap or touch each other. */
function meets(a: Box, b: Box): boolean {
  return a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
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
