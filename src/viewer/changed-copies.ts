import { clipRects } from "@/gds/clip";
import type { GdsCell, GdsFile } from "@/gds/parse";
import type { PlacedCell } from "@/gds/walk";
import type { LayerRule } from "@/pdk/tech";

import { BoxMap } from "./box-map";
import { rectsNear, type Mask } from "./clip-layer";
import type { CopyList } from "./copy-list";
import { drawingOf, extentOfAll, type Box } from "./drawings";
import { NumberList } from "./loose-layers";
import { boxInCopy, boxOfCopy, type Macro } from "./macros";
import { MaskFinder, ShapeMap } from "./masks";
import type { LayerJob } from "./pack-layer";

/** The design or a macro. Positions count from the origin of its cell. */
export interface Block {
  /** What isn't in other macros, apart from standard cells. */
  loose: PlacedCell[];
  /** The standard cells that aren't in other macros. */
  standardCells: PlacedCell[];
  /** The macros in it. */
  copies: CopyList;
}

export interface CheckedMacro extends Block, Pick<Macro, "name" | "extent"> {
  cell: GdsCell | null;
  /** Its own shapes, with everything in it that shapes them. */
  jobs: LayerJob[];
}

/** The shapes of a macro that change if a shape with this rule overlaps them. */
interface Target extends Pick<LayerJob, "drawings" | "keepInside" | "cutBy"> {
  rule: LayerRule;
  /** Rules with the same key have the same effect. */
  key: string;
  /** Whether it cuts what is left of the shapes. Otherwise, it keeps what was dropped. */
  isCut: boolean;
}

/** What is known about a macro. Positions count from the origin of its cell. */
interface Known {
  /** Around its own shapes. */
  extent: Box;
  targets: Target[];
  finder: MaskFinder;
  /** What it does to the shapes of others, by the key of the rule. */
  masks: Map<string, Mask & { extent: Box }>;
}

/**
 * Finds copies of macros that have to look different from the others, because shapes outside of them
 * cut their layers or keep more of them. Macros can have many millions of shapes, and most of the time,
 * only those at their edges are close to anything else. So this only cuts what is near such a place.
 */
export class ChangeFinder {
  private readonly known: Known[] = [];
  /** Whether a copy changes another one, by what they are and how they are placed to each other. */
  private readonly pairs = new Map<string, boolean>();

  constructor(private readonly gds: GdsFile) {}

  /** Adds a macro. They have to come in the order of their index in the lists of copies. */
  add({ jobs, extent, loose, standardCells }: CheckedMacro): void {
    const { x, y } = jobs[0].origin;
    this.known.push({
      extent: [extent[0] + x, extent[1] + y, extent[2] + x, extent[3] + y],
      targets: jobs.flatMap(targetsOf),
      finder: new MaskFinder(this.gds, loose, standardCells, null),
      masks: new Map(),
    });
  }

  /**
   * Returns the numbers of the copies in a block that something in it changes. What copies in the
   * same group do to each other has to be known already.
   */
  find({ loose, standardCells, copies }: Block): Set<number> {
    const { known } = this;
    const changed = new Set<number>();
    const boxes = new Int32Array(copies.count * 4);
    const used = new Set<number>();
    for (let copy = 0; copy < copies.count; copy++) {
      const macro = copies.macroOf(copy);
      used.add(macro);
      boxes.set(boxOfCopy(known[macro].extent, copies.at(copy), 0), copy * 4);
    }
    const rules = rulesOf([...used].flatMap((macro) => known[macro].targets));
    if (rules.size === 0) return changed;

    const map = new BoxMap(boxes);
    const near = new ShapeMap([drawingOf([boxes])]);
    const outside = new MaskFinder(this.gds, loose, standardCells, near);
    for (const [key, rule] of rules) {
      const { drawings, growX } = outside.find(rule);
      const rects = rectsNear(near, drawings, growX);
      /** Where they are in each macro, and in which of its copies. */
      const inMacros = new Map(
        [...used].map((macro) => [macro, { boxes: new NumberList(), copies: new NumberList() }]),
      );
      for (let i = 0; i < rects.length; i += 4) {
        const box = boxAt(rects, i);
        map.find(box, (copy) => {
          const found = inMacros.get(copies.macroOf(copy))!;
          for (const number of boxInCopy(box, copies.at(copy), 0)) found.boxes.push(number);
          found.copies.push(copy);
        });
      }
      for (const [macro, { boxes, copies }] of inMacros) {
        for (const i of this.touchedIn(macro, key, boxes.values)) changed.add(copies.values[i]);
      }
    }

    // Masks can reach out of the shapes of their macro, so they have boxes of their own.
    const reaches = [...rules].map(([key, rule]) => {
      const own = new Int32Array(copies.count * 4);
      for (let copy = 0; copy < copies.count; copy++) {
        const { extent } = this.masksOf(copies.macroOf(copy), key, rule);
        own.set(boxOfCopy(extent, copies.at(copy), 0), copy * 4);
      }
      return new BoxMap(own);
    });
    for (let copy = 0; copy < copies.count; copy++) {
      if (changed.has(copy)) continue;
      const group = copies.groupOf(copy);
      const box = boxAt(boxes, copy * 4);
      const isChanged = reaches.some((reach) =>
        reach.find(
          box,
          (other) => copies.groupOf(other) !== group && this.isChangedByCopy(copies, copy, other),
        ),
      );
      if (isChanged) changed.add(copy);
    }
    return changed;
  }

  /** Finds the boxes where a shape with a rule would change a macro. */
  private touchedIn(macro: number, key: string, boxes: Int32Array): Set<number> {
    const touched = new Set<number>();
    if (boxes.length === 0) return touched;
    const near = new ShapeMap([drawingOf([boxes])]);
    for (const target of this.known[macro].targets) {
      if (target.key !== key) continue;
      const parts = new BoxMap(partsNear(near, target));
      for (let i = 0; i < boxes.length; i += 4) {
        if (parts.hasAny(boxAt(boxes, i))) touched.add(i / 4);
      }
    }
    return touched;
  }

  /**
   * In most designs, many pairs of macros are in the same position to each other, so only few of them
   * have to be looked at.
   */
  private isChangedByCopy(copies: CopyList, copy: number, other: number): boolean {
    const [own, next] = [copies.at(copy), copies.at(other)];
    const pair = [own[3], own[2], next[3], next[2], next[0] - own[0], next[1] - own[1]].join();
    let isChanged = this.pairs.get(pair);
    if (isChanged === undefined) {
      const { extent, targets } = this.known[own[3]];
      const inOther = boxInCopy(boxOfCopy(extent, own, 0), next, 0);
      isChanged = [...rulesOf(targets)].some(([key, rule]) => {
        const { drawings, growX, extent } = this.masksOf(next[3], key, rule);
        const common = commonOf(inOther, extent);
        if (!common) return false;
        const near = new ShapeMap([drawingOf([Int32Array.from(common)])]);
        const rects = rectsNear(near, drawings, growX);
        for (let i = 0; i < rects.length; i += 4) {
          rects.set(boxInCopy(boxOfCopy(boxAt(rects, i), next, 0), own, 0), i);
        }
        return this.touchedIn(own[3], key, rects).size > 0;
      });
      this.pairs.set(pair, isChanged);
    }
    return isChanged;
  }

  private masksOf(macro: number, key: string, rule: LayerRule): Mask & { extent: Box } {
    const { masks, finder } = this.known[macro];
    let found = masks.get(key);
    if (!found) {
      const mask = finder.find(rule);
      // Without any, this is a box that touches nothing.
      let extent: Box = [0, 0, 0, 0];
      if (mask.drawings.length > 0) {
        const [x0, y0, x1, y1] = extentOfAll(mask.drawings);
        extent = [x0 - mask.growX, y0, x1 + mask.growX, y1];
      }
      found = { ...mask, extent };
      masks.set(key, found);
    }
    return found;
  }
}

function boxAt(rects: Int32Array, i: number): Box {
  return [rects[i], rects[i + 1], rects[i + 2], rects[i + 3]];
}

/** What two boxes have in common, or null if that is nothing. */
function commonOf(a: Box, b: Box): Box | null {
  const [x0, y0] = [Math.max(a[0], b[0]), Math.max(a[1], b[1])];
  const [x1, y1] = [Math.min(a[2], b[2]), Math.min(a[3], b[3])];
  return x0 < x1 && y0 < y1 ? [x0, y0, x1, y1] : null;
}

function rulesOf(targets: Target[]): Map<string, LayerRule> {
  return new Map(targets.map(({ key, rule }) => [key, rule]));
}

/** Finds what the rules of a layer have an effect on. */
function targetsOf({ library, layer, drawings, keepInside, cutBy }: LayerJob): Target[] {
  const rules = library.tech.layers[layer];
  const targetFor = (rule: LayerRule, isCut: boolean): Target => {
    const key = [...rule.gds, rule.growX ?? 0].join();
    return { ...{ rule, key, isCut }, ...{ drawings, keepInside, cutBy } };
  };
  return [
    ...(rules.cutBy ? [targetFor(rules.cutBy, true)] : []),
    ...(rules.keepInside ? [targetFor(rules.keepInside, false)] : []),
  ];
}

/** The parts of a macro that change, as far as they are near some shapes. Farther away, they are wrong. */
function partsNear(near: ShapeMap, { drawings, keepInside, cutBy, isCut }: Target): Int32Array {
  const own = rectsNear(near, drawings);
  if (own.length === 0) return own;
  const [keep, cut] = [keepInside, cutBy].map((mask) =>
    mask ? rectsNear(near, mask.drawings, mask.growX) : new Int32Array(),
  );
  // What is left of the shapes could be cut, and what was dropped could be kept.
  const parts = isCut
    ? clipRects(own, keepInside ? keep : null, cut)
    : clipRects(own, null, joinLists([keep, cut]));
  return joinLists(parts.chunks());
}

function joinLists(lists: Iterable<Int32Array>): Int32Array {
  const all = [...lists];
  const joined = new Int32Array(all.reduce((sum, { length }) => sum + length, 0));
  let next = 0;
  for (const list of all) {
    joined.set(list, next);
    next += list.length;
  }
  return joined;
}
