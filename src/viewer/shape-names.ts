import { LAYER_TAG_BITS, packReference, type GdsFile, type Orientation } from "@/gds/parse";
import { NameJoiner } from "@/gds/join-names";
import { textAt, type Texts } from "@/gds/text-table";
import { turn, turnBack, type PlacedCell } from "@/gds/walk";
import { tracksOf, type Tech } from "@/pdk/tech";

import { BoxMap } from "./box-map";
import type { Box } from "./drawings";
import { boxInCopy, boxOfCopy, COPY_NUMBERS, packOrientation, unpackOrientation } from "./macros";
import { layersFor } from "./named-layers";

/** The names of nets and instances in a file, as compact as possible. */
export interface LayoutNames {
  /** All cells that have names in them. */
  cells: NamedCell[];
  /** The layers of the shapes, as made by `layerKey`. */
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
const POWER_LETTERS = Array.from("vVgGpP", (letter) => letter.charCodeAt(0));
/** How many numbers of names to look at in one step. That takes about 0.5 ms. */
const NUMBERS_PER_STEP = 3 * 1000;
/** How many of their places to look at for each name in a cell. */
const MOST_POINTS = 16;
/** Larger ones have one on every line along x or y for each stretch of this length, as a power of two. */
const STRETCH_BITS = 15;

/**
 * Collects the names in some cells, given all of their places. `origin` is the corner of the first
 * site. Only keeps the names of standard cells, of macros, and of cells that have names in them.
 *
 * That takes a while if there are millions, and nobody needs them to draw a layout. So this only copies
 * the places, and returns a function that does the rest. Returns null if there are no names.
 */
export function collectNames(
  gds: GdsFile,
  placed: PlacedCell[],
  origin: { x: number; y: number },
  tech: Tech,
  isKept: (name: string) => boolean,
): (() => LayoutNames) | null {
  const groups = Map.groupBy(placed, ({ name }) => name);
  for (const [name, places] of groups) {
    const count = places.reduce((sum, { count }) => sum + count, 0);
    const isKnown = count <= MOST_COPIES || isKept(name);
    if (!gds.cells.get(name)?.names.length || !isKnown) groups.delete(name);
  }
  if (groups.size === 0) return null;
  const isListed = gds.names.map((name) => isKept(name) || groups.has(name));
  const named = [...groups].map(([name, places]) => {
    const { names } = gds.cells.get(name)!;
    const copies = places.flatMap(({ places, ...orientation }) =>
      places.flatMap((list) =>
        Array.from({ length: list.length / 2 }, (_, i) => [
          ...[list[i * 2] - origin.x, list[i * 2 + 1] - origin.y],
          packOrientation(orientation),
        ]),
      ),
    );
    return { name, names, copies: Int32Array.from(copies.flat()) };
  });
  const { parts, names: kinds } = gds;
  return () => {
    const joiner = new NameJoiner(parts, kinds);
    const isUpright = layersFor(joiner.layers, tech).map((index) => {
      const layer = tech.layers[index];
      return layer && !!layer.tracks && tracksOf(tech, layer)?.direction === "vertical";
    });
    const cells = named.map(({ name, names, copies }): NamedCell => {
      const all = joiner.shapesOf(names);
      const shapes = neededOf(all, joiner.textCount, isUpright);
      const cells = joiner.cellsOf(names, isListed);
      return { name, shapes, cells, extent: extentOf(shapes), copies };
    });
    return { cells, layers: joiner.layers, placed: kinds, texts: joiner.texts };
  };
}

/**
 * Leaves out the shapes that aren't needed to find the names of nets, and writes over them. `isUpright`
 * tells for each layer whether its wires run along y, or undefined if it isn't drawn.
 */
function neededOf(
  all: Int32Array<ArrayBuffer>,
  nameCount: number,
  isUpright: (boolean | undefined)[],
): Int32Array<ArrayBuffer> {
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
 * Finds the names of nets and instances. For a net, it goes through all of a cell's names, which takes some
 * milliseconds for millions of them. Lists show many instances at once, so those have a table.
 */
export class NameFinder {
  /** Made when an instance in a cell is looked up. */
  private readonly tables = new Map<NamedCell, PlaceTable>();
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
        if (!canBePower(texts, name)) continue;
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
      if (cells.length === 0) continue;
      const table = this.tables.get(outer) ?? new PlaceTable(cells);
      this.tables.set(outer, table);
      for (let at = 0; at < copies.length; at += COPY_NUMBERS) {
        const [originX, originY] = [copies[at], copies[at + 1]];
        const turned = unpackOrientation(copies[at + 2]);
        const [x, y] = turnBack(turned, place.x - originX, place.y - originY);
        const bits = packReference(index, orientationIn(turned, place));
        const found = table.find(bits, x, y);
        if (found >= 0) return this.pathOf(outer, at, textAt(this.names.texts, cells[found + 3]));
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

/** Only looks at the first letter of a name, because making a text of each takes a while. */
function canBePower({ bytes, starts }: Texts, name: number): boolean {
  return POWER_LETTERS.includes(bytes[starts[name]]);
}

/** Finds instances by where they are. It takes 8 to 12 bytes for each. */
class PlaceTable {
  /** The first instance for each hash, and the next one with the same hash after each instance, or -1. */
  private readonly first: Int32Array;
  private readonly next: Int32Array;
  private readonly shift: number;

  /** Takes a list like `NamedCell.cells`. */
  constructor(private readonly cells: Int32Array) {
    const count = cells.length / 4;
    this.shift = Math.min(Math.clz32(count), 31);
    this.first = new Int32Array(2 ** (32 - this.shift)).fill(-1);
    this.next = new Int32Array(count);
    // From the end, so that the first ones in the file are found first.
    for (let i = count - 1; i >= 0; i--) {
      const hash = this.hashOf(cells[i * 4 + 1], cells[i * 4 + 2]);
      this.next[i] = this.first[hash];
      this.first[hash] = i;
    }
  }

  /** Where an instance is in the list, or -1. */
  find(reference: number, x: number, y: number): number {
    const { cells, first, next } = this;
    for (let i = first[this.hashOf(x, y)]; i >= 0; i = next[i]) {
      const at = i * 4;
      if (cells[at + 1] === x && cells[at + 2] === y && cells[at] === reference) return at;
    }
    return -1;
  }

  private hashOf(x: number, y: number): number {
    return (Math.imul(x, 0x9e3779b1) + Math.imul(y, 0x85ebca6b)) >>> this.shift;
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
