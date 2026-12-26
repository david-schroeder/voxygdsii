import { touches, type Neighbor } from "./cell-nets";
import type { Box } from "./drawings";
import { MOST_NETS, NET_SHIFT, type Repeat } from "./loose-layers";
import { firstWhere, type TiledShapes } from "./tiled-shapes";

/** Shapes have this number if `labels` tells which island they are in. */
const LISTED = MOST_NETS;
/** The label of runs that have shapes of several islands, or some that aren't in any yet. */
const APART = 2 ** 32 - 1;
/** Islands with more shapes than this get a number of their own, as long as there are any. */
const MANY_SHAPES = 20_000;
/** How many boxes to remember on each layer of an island, to find its name. */
const MOST_SAMPLES = 1000;
/** The search can stop after so many shapes, which takes about 0.1 ms. */
const SHAPES_PER_STEP = 50;

const NUMBER_BITS = (MOST_NETS << NET_SHIFT) >>> 0;

/** How the shapes of a run repeat, and the axis that they do it along. */
export type Pattern = Repeat & { along: 0 | 1 };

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

/** Shapes that are connected to each other, without going through cells or into other macros. */
export interface Island {
  shapeCount: number;
  /** Some of its boxes, by layer. */
  samples: Map<number, Box[]>;
}

/** Some shapes of a run, by their numbers in it. The island is 0 if they aren't in any yet. */
interface Stretch {
  first: number;
  last: number;
  island: number;
  /** How many shapes the run has. */
  count: number;
}

/**
 * Finds the islands in a design or in a macro. Each is only searched once something is found that
 * touches it. Until `mark` is called, the bits for nets in the shapes tell which island they are in.
 */
export class Islands {
  /** They are numbered from 1 on. */
  readonly all: Island[] = [{ shapeCount: 0, samples: new Map() }];
  /** The islands that shapes have a number for, by that number. */
  private readonly numbered: number[] = [0];
  /**
   * The island of each shape in a list. It only has lists with shapes of small islands, because this
   * takes half as much memory as the shapes.
   */
  private readonly labels = new Map<Uint32Array, Uint32Array>();
  private readonly apart = new Map<Uint32Array, Map<number, Stretch[]>>();
  private readonly patterns = new Map<number, Pattern>();
  private readonly neighbors: Map<number, Neighbor[]>;

  constructor(
    private readonly shapes: TiledShapes,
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

  /** Whether it has any shapes on a layer. */
  has(layer: number): boolean {
    return this.shapes.has(layer);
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
  *touchingAny(boxes: OuterBox[]): Generator<void, [island: number, node: number][]> {
    const strips = new Map<number | string, OuterBox[]>();
    for (const own of boxes) {
      if (!this.canTouch(own.layer)) continue;
      const [, y0, , y1] = own.box;
      // Numbers are faster, but there are only enough of them for boxes that aren't higher than cells.
      const isHigh = y1 - y0 >= 2 ** 17;
      const key = isHigh ? [y0, y1, own.layer].join() : (y0 * 2 ** 17 + y1 - y0) * 64 + own.layer;
      const strip = strips.get(key);
      if (strip) strip.push(own);
      else strips.set(key, [own]);
    }
    const found: { part: Found; node: number }[] = [];
    for (const strip of strips.values()) this.touchingStrip(strip, found);
    const pairs: [island: number, node: number][] = [];
    for (const { part, node } of found) {
      for (const island of yield* this.islandsOf(part)) pairs.push([island, node]);
    }
    return pairs;
  }

  /** The same for boxes on one layer that all start and end at the same height. */
  private touchingStrip(strip: OuterBox[], found: { part: Found; node: number }[]): void {
    strip.sort((a, b) => a.box[0] - b.box[0]);
    const [{ layer, box: first }] = strip;
    let [widest, end] = [0, -Infinity];
    for (const { box } of strip) {
      widest = Math.max(widest, box[2] - box[0]);
      end = Math.max(end, box[2]);
    }
    const region: Box = [first[0] - 1, first[1] - 1, end + 1, first[3] + 1];
    for (const { layer: other, isBeside } of this.neighbors.get(layer)!) {
      const ownPattern = this.patterns.get(other) ?? null;
      this.shapes.findStored(other, region, (x0, y0, x1, y1, list, at, isRun) => {
        const pattern = isRun ? ownPattern : null;
        const whole: Box = [x0, y0, x1, y1];
        const next = firstWhere(0, strip.length, (i) => strip[i].box[0] >= x0 - widest);
        for (let i = next; i < strip.length && strip[i].box[0] <= x1; i++) {
          const { box, node } = strip[i];
          let range: [first: number, last: number] | null = null;
          if (pattern) range = touchedOf(whole, pattern, box, isBeside);
          else if (touches(whole, box, isBeside)) range = [0, 0];
          if (!range) continue;
          const [first, last] = range;
          found.push({ part: { layer: other, whole, pattern, first, last, list, at }, node });
        }
      });
    }
  }

  /** Finds the islands that a box on a layer touches. It isn't in here itself. */
  *touching(layer: number, box: Box): Generator<void, Set<number>> {
    const found: Found[] = [];
    this.around(layer, box, false, (other) => void found.push(other));
    const islands = new Set<number>();
    for (const other of found) for (const own of yield* this.islandsOf(other)) islands.add(own);
    return islands;
  }

  /** Lists the shapes on a layer that overlap a box, with every single one of runs. */
  partsIn(layer: number, box: Box): Found[] {
    const found: Found[] = [];
    this.shapes.findStored(layer, box, (x0, y0, x1, y1, list, at, isRun) => {
      const pattern = isRun ? this.patterns.get(layer)! : null;
      const whole: Box = [x0, y0, x1, y1];
      const [low, high] = pattern ? (touchedOf(whole, pattern, box, false) ?? [0, -1]) : [0, 0];
      for (let i = low; i <= high; i++) {
        found.push({ layer, whole, pattern, first: i, last: i, list, at });
      }
    });
    return found;
  }

  /** The islands that shapes are in. */
  *islandsOf(found: Found): Generator<void, Set<number>> {
    for (;;) {
      const parts = this.stretchesOf(found);
      const next = parts.find(({ island }) => island === 0);
      if (!next) return new Set(parts.map(({ island }) => island));
      yield* this.search({ ...found, first: next.first, last: next.last });
    }
  }

  /**
   * Replaces the numbers in all shapes of a list. `numbers` has the new one for each island, or 0. Runs
   * whose shapes get different ones are returned, with that of each shape.
   */
  mark(list: Uint32Array, numbers: Uint8Array): { at: number; numbers: Uint8Array }[] {
    const mixed: { at: number; numbers: Uint8Array }[] = [];
    const labels = this.labels.get(list);
    for (let at = 1; at < list.length; at += 2) {
      const number = numberAt(list, at);
      if (number === 0) continue;
      const island = number === LISTED ? labels![at >> 1] : this.numbered[number];
      if (island !== APART) {
        setNumber(list, at, numbers[island]);
        continue;
      }
      const parts = this.apart.get(list)!.get(at)!;
      const own = new Uint8Array(parts[0].count);
      for (const { first, last, island } of parts) own.fill(numbers[island], first, last + 1);
      const isMixed = own.some((other) => other !== own[0]);
      if (isMixed) mixed.push({ at, numbers: own });
      setNumber(list, at, isMixed ? 0 : own[0]);
    }
    return mixed;
  }

  /** Visits what a box touches, or a run that the box has all shapes of. */
  private around(
    layer: number,
    box: Box,
    isNew: boolean,
    visit: (found: Found) => void,
    run: { pattern: Pattern; list: Uint32Array; at: number } | null = null,
  ): void {
    const [x0, y0, x1, y1] = box;
    const near: Box = [x0 - 1, y0 - 1, x1 + 1, y1 + 1];
    for (const { layer: other, isBeside } of this.neighbors.get(layer) ?? []) {
      this.shapes.findStored(other, near, (x0, y0, x1, y1, list, at, isRun) => {
        const number = numberAt(list, at);
        // Whatever is in an island as a whole has been followed already.
        if (isNew && number !== 0 && !(isRun && number === LISTED)) return;
        if (run && run.list === list && run.at === at) return;
        const whole: Box = [x0, y0, x1, y1];
        const pattern = isRun ? this.patterns.get(other)! : null;
        const add = (first: number, last: number) =>
          visit({ layer: other, whole, pattern, first, last, list, at });
        if (!pattern) {
          const isTouched = run
            ? touchedOf(box, run.pattern, whole, isBeside) !== null
            : touches(box, whole, isBeside);
          if (isTouched) add(0, 0);
          return;
        }
        const count = run ? countOf(box, run.pattern) : 1;
        for (let i = 0; i < count; i++) {
          const single = run ? stretchOf(box, run.pattern, i, i) : box;
          const range = touchedOf(whole, pattern, single, isBeside);
          if (range) add(...range);
        }
      });
    }
  }

  /** The islands of some shapes, in order. */
  private stretchesOf({ whole, pattern, list, at, first, last }: Found): Stretch[] {
    const count = pattern ? countOf(whole, pattern) : 1;
    const number = numberAt(list, at);
    if (number !== LISTED) return [{ first, last, island: this.numbered[number], count }];
    const label = this.labels.get(list)![at >> 1];
    if (label !== APART) return [{ first, last, island: label, count }];
    const parts: Stretch[] = [];
    let next = first;
    for (const own of this.apart.get(list)!.get(at)!) {
      if (own.last < first || own.first > last) continue;
      if (own.first > next) parts.push({ first: next, last: own.first - 1, island: 0, count });
      parts.push(own);
      next = own.last + 1;
    }
    if (next <= last) parts.push({ first: next, last, island: 0, count });
    return parts;
  }

  /** Makes a new island of everything that is connected to some shapes. */
  private *search(start: Found): Generator<void> {
    const island = this.all.length;
    const own: Island = { shapeCount: 0, samples: new Map() };
    this.all.push(own);
    // Its number, once it has one. Until then, this has all of its shapes.
    let number = LISTED;
    let [lists, places]: [Uint32Array[], number[]] = [[], []];
    const open: Found[] = [];

    const add = (found: Found) => {
      const { layer, whole, pattern, first, last, list, at } = found;
      own.shapeCount += last - first + 1;
      let samples = own.samples.get(layer);
      if (!samples) own.samples.set(layer, (samples = []));
      if (samples.length < MOST_SAMPLES) samples.push(boxOf(found));
      open.push(found);

      const count = pattern ? countOf(whole, pattern) : 1;
      if (last - first + 1 < count) {
        setNumber(list, at, LISTED);
        this.labelsOf(list)[at >> 1] = APART;
        let runs = this.apart.get(list);
        if (!runs) this.apart.set(list, (runs = new Map()));
        const parts = [...(runs.get(at) ?? []), { first, last, island, count }];
        runs.set(
          at,
          parts.sort((a, b) => a.first - b.first),
        );
        return;
      }
      setNumber(list, at, number);
      if (number !== LISTED) return;
      this.labelsOf(list)[at >> 1] = island;
      lists.push(list);
      places.push(at);
      if (lists.length < MANY_SHAPES || this.numbered.length === LISTED) return;
      number = this.numbered.length;
      this.numbered.push(island);
      lists.forEach((list, i) => setNumber(list, places[i], number));
      [lists, places] = [[], []];
    };
    const addNew = (found: Found) => {
      for (const { first, last, island } of this.stretchesOf(found)) {
        if (island === 0) add({ ...found, first, last });
      }
    };

    addNew(start);
    for (let steps = 1; open.length > 0; steps++) {
      const next = open.pop()!;
      const { pattern, list, at } = next;
      this.around(next.layer, boxOf(next), true, addNew, pattern && { pattern, list, at });
      if (steps % SHAPES_PER_STEP === 0) yield;
    }
  }

  private labelsOf(list: Uint32Array): Uint32Array {
    let labels = this.labels.get(list);
    if (!labels) this.labels.set(list, (labels = new Uint32Array(list.length / 2)));
    return labels;
  }
}

function numberAt(list: Uint32Array, at: number): number {
  return (list[at] >>> NET_SHIFT) & MOST_NETS;
}

function setNumber(list: Uint32Array, at: number, number: number): void {
  list[at] = (list[at] & ~NUMBER_BITS) | (number << NET_SHIFT);
}

/** What some shapes cover, from the first to the last. */
export function boxOf({ whole, pattern, first, last }: Found): Box {
  return pattern ? stretchOf(whole, pattern, first, last) : whole;
}

/** How many shapes a run has. */
export function countOf(whole: Box, { along, length, step }: Pattern): number {
  return Math.floor((whole[along + 2] - whole[along] - length) / step) + 1;
}

/** What some shapes of a run cover, given by their numbers. */
export function stretchOf(
  whole: Box,
  { along, length, step }: Pattern,
  first: number,
  last: number,
): Box {
  const box: Box = [...whole];
  box[along + 2] = whole[along] + last * step + length;
  box[along] = whole[along] + first * step;
  return box;
}

/** Which shapes of a run touch a box, from the first to the last. */
function touchedOf(
  whole: Box,
  pattern: Pattern,
  box: Box,
  isBeside: boolean,
): [first: number, last: number] | null {
  const { along, length, step } = pattern;
  const across = 1 - along;
  const shared =
    Math.min(whole[across + 2], box[across + 2]) - Math.max(whole[across], box[across]);
  if (shared < 0 || (shared === 0 && !isBeside)) return null;
  // Shapes that only share a corner don't touch, so the ends only count beside the run.
  const margin = isBeside && shared > 0 ? 0 : 0.5;
  const start = whole[along];
  const first = Math.max(Math.ceil((box[along] - length - start + margin) / step), 0);
  const last = Math.min(
    Math.floor((box[along + 2] - start - margin) / step),
    countOf(whole, pattern) - 1,
  );
  return first <= last ? [first, last] : null;
}
