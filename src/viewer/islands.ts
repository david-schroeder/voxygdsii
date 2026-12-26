import { touches, type Neighbor } from "./cell-nets";
import type { Box } from "./drawings";
import { NET_SHIFT } from "./loose-layers";
import { countOf, stretchOf, touchedOf, type Pattern } from "./runs";
import { APART, grow, type LayerLabels } from "./tile-nets";
import { firstWhere, type LayerInTile, type TiledShapes } from "./tiled-shapes";

/** A stored shape, or some shapes of a stored run. */
export interface Found {
  layer: number;
  /** What all shapes of the run cover together. */
  whole: Box;
  /** Null if it isn't a run. */
  pattern: Pattern | null;
  /** Which shapes of the run it is about. */
  first: number;
  last: number;
  /** Where it is stored. */
  list: Uint32Array;
  at: number;
}

/** Something outside, like in a standard cell, and a number for what it is part of. */
export interface OuterBox {
  layer: number;
  box: Box;
  node: number;
}

/** The islands in a list of shapes from one tile. */
interface Labels {
  /** The number of the tile's first island. Others count from there. */
  first: number;
  islands: Uint32Array;
  apart: LayerLabels["apart"];
}

/**
 * Tells which island a shape in the design or in a macro belongs to. Islands are shapes that are connected
 * within a tile, without going through cells. `BlockNets` joins them.
 */
export class Islands {
  private readonly labels = new Map<Uint32Array, Labels>();
  private readonly patterns = new Map<number, Pattern>();
  private readonly neighbors: Map<number, Neighbor[]>;

  constructor(
    readonly shapes: TiledShapes,
    neighbors: Map<number, Neighbor[]>,
  ) {
    this.neighbors = new Map(
      [...neighbors].map(([layer, own]) => [layer, own.filter(({ layer }) => shapes.has(layer))]),
    );
    for (const layer of neighbors.keys()) {
      const pattern = shapes.runsOn(layer);
      if (pattern) this.patterns.set(layer, pattern);
    }
  }

  /** Takes what is connected in a tile. `first` is the number of its first island. */
  add({ lists }: LayerInTile, { wires, pieces, apart }: LayerLabels, first: number): void {
    if (wires) this.labels.set(lists.wires!.wires, { first, islands: wires, apart });
    if (pieces) this.labels.set(lists.boxes!.pieces, { first, islands: pieces, apart });
  }

  patternOf(layer: number): Pattern | null {
    return this.patterns.get(layer) ?? null;
  }

  /** Whether it has any shapes that can touch those on a layer. */
  canTouch(layer: number): boolean {
    return (this.neighbors.get(layer) ?? []).length > 0;
  }

  /**
   * Finds what touches any of some boxes, which aren't in here themselves. This is for many boxes side by
   * side: all with the same height are searched at once.
   */
  touchingAny(boxes: OuterBox[]): [island: number, node: number][] {
    const strips = Map.groupBy(
      boxes.filter(({ layer }) => this.canTouch(layer)),
      ({ layer, box }) => `${layer},${box[1]},${box[3]}`,
    );
    const pairs: [island: number, node: number][] = [];
    for (const strip of strips.values()) this.touchingStrip(strip, pairs);
    return pairs;
  }

  /** The same for boxes on one layer that all start and end at the same height. */
  private touchingStrip(strip: OuterBox[], pairs: [island: number, node: number][]): void {
    strip.sort((a, b) => a.box[0] - b.box[0]);
    const [{ layer, box: first }] = strip;
    let [widest, end] = [0, -Infinity];
    for (const { box } of strip) {
      widest = Math.max(widest, box[2] - box[0]);
      end = Math.max(end, box[2]);
    }
    const region = grow([first[0], first[1], end, first[3]]);
    for (const { layer: other, isBeside } of this.neighbors.get(layer)!) {
      this.find(other, region, (found) => {
        const [x0, , x1] = found.whole;
        const next = firstWhere(0, strip.length, (i) => strip[i].box[0] >= x0 - widest);
        for (let i = next; i < strip.length && strip[i].box[0] <= x1; i++) {
          const { box, node } = strip[i];
          const range = touchedIn(found, box, isBeside);
          if (!range) continue;
          const [first, last] = range;
          for (const island of this.islandsOf({ ...found, first, last })) {
            pairs.push([island, node]);
          }
        }
      });
    }
  }

  /** Finds the islands that a box on a layer touches. It isn't in here itself. */
  touching(layer: number, box: Box): Set<number> {
    const islands = new Set<number>();
    for (const { layer: other, isBeside } of this.neighbors.get(layer) ?? []) {
      this.find(other, grow(box), (found) => {
        const range = touchedIn(found, box, isBeside);
        if (!range) return;
        const [first, last] = range;
        for (const own of this.islandsOf({ ...found, first, last })) islands.add(own);
      });
    }
    return islands;
  }

  /** Lists the shapes on a layer that overlap a box, with every single one of runs. */
  partsIn(layer: number, box: Box): Found[] {
    const parts: Found[] = [];
    this.find(layer, box, (found) => {
      const [low, high] = touchedIn(found, box, false) ?? [0, -1];
      for (let i = low; i <= high; i++) parts.push({ ...found, first: i, last: i });
    });
    return parts;
  }

  private find(layer: number, box: Box, visit: (found: Found) => void): void {
    this.shapes.findStored(layer, box, (x0, y0, x1, y1, list, at, isRun) => {
      const whole: Box = [x0, y0, x1, y1];
      const pattern = isRun ? this.patterns.get(layer)! : null;
      const last = pattern ? countOf(whole, pattern) - 1 : 0;
      visit({ layer, whole, pattern, first: 0, last, list, at });
    });
  }

  /** The islands that shapes are in. */
  islandsOf({ list, at, first, last }: Found): Set<number> {
    const labels = this.labels.get(list)!;
    const label = labels.islands[at >> 1];
    if (label !== APART) return new Set([labels.first + label]);
    const own = labels.apart.get(at >> 1)!.subarray(first, last + 1);
    return new Set(Array.from(own, (island) => labels.first + island));
  }

  /**
   * Writes numbers into all shapes of a list, and forgets their islands. `numbers` has one for each island,
   * or 0. Runs whose shapes get different ones are returned, with that of each shape.
   */
  mark(list: Uint32Array, numbers: Uint8Array): { at: number; numbers: Uint8Array }[] {
    const mixed: { at: number; numbers: Uint8Array }[] = [];
    const { first, islands, apart } = this.labels.get(list)!;
    this.labels.delete(list);
    for (let i = 0; i < islands.length; i++) {
      const at = i * 2 + 1;
      let number = 0;
      if (islands[i] === APART) {
        const own = Uint8Array.from(apart.get(i)!, (island) => numbers[first + island]);
        const isMixed = own.some((other) => other !== own[0]);
        if (isMixed) mixed.push({ at, numbers: own });
        else number = own[0];
      } else number = numbers[first + islands[i]];
      // Shapes that aren't on any large net stay as they are.
      if (number > 0) list[at] |= number << NET_SHIFT;
    }
    return mixed;
  }
}

/** Which shapes of a run touch a box, or the only shape if it isn't one. */
function touchedIn(
  { whole, pattern }: Found,
  box: Box,
  isBeside: boolean,
): [first: number, last: number] | null {
  if (pattern) return touchedOf(whole, pattern, box, isBeside);
  return touches(whole, box, isBeside) ? [0, 0] : null;
}

/** What some shapes cover, from the first to the last. */
export function boxOf({ whole, pattern, first, last }: Found): Box {
  return pattern ? stretchOf(whole, pattern, first, last) : whole;
}
