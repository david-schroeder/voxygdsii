import { clipRects } from "@/gds/clip";
import type { GdsCell, GdsFile } from "@/gds/parse";
import type { PlacedCell } from "@/gds/walk";
import type { LayerRule } from "@/pdk/tech";

import { BoxMap } from "./box-map";
import { rectsOf } from "./clip-layer";
import type { CopyList } from "./copy-list";
import type { Box } from "./drawings";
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

/** Parts of a macro that would change if a shape with this rule overlapped them. */
interface Target {
  rule: LayerRule;
  /** Rules with the same key have the same effect. */
  key: string;
  parts: BoxMap;
}

/** What is known about a macro. Positions count from the origin of its cell. */
interface Known {
  /** Around its own shapes. */
  extent: Box;
  targets: Target[];
  finder: MaskFinder;
  /** What it does to the shapes of others, by the key of the rule. */
  masks: Map<string, Boxes>;
}

interface Boxes {
  rects: Int32Array;
  map: BoxMap;
}

/**
 * Finds copies of macros that have to look different from the others, because shapes outside of them
 * cut their layers or keep more of them.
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
    const targets = [...used].flatMap((macro) => known[macro].targets);
    const rules = new Map(targets.map(({ key, rule }) => [key, rule]));
    if (rules.size === 0) return changed;

    const map = new BoxMap(boxes);
    const near = new ShapeMap([
      {
        ...{ rects: [boxes], outlines: [], isFill: false },
        ...{ orientation: { mirrored: false, quarterTurns: 0 }, places: [new Int32Array(2)] },
      },
    ]);
    const outside = new MaskFinder(this.gds, loose, standardCells, near);
    for (const [key, rule] of rules) {
      const { drawings, growX } = outside.find(rule);
      const rects = rectsOf(drawings, growX);
      for (let i = 0; i < rects.length; i += 4) {
        const box = boxAt(rects, i);
        map.find(box, (copy) => {
          if (!changed.has(copy) && this.isChangedBy(copies, copy, key, box)) changed.add(copy);
        });
      }
    }

    // Masks can reach out of the shapes of their macro, so they have boxes of their own.
    const reaches = [...rules].map(([key, rule]) => {
      const around = new Map([...used].map((macro) => [macro, this.reachOf(macro, key, rule)]));
      const own = new Int32Array(copies.count * 4);
      for (let copy = 0; copy < copies.count; copy++) {
        own.set(boxOfCopy(around.get(copies.macroOf(copy))!, copies.at(copy), 0), copy * 4);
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

  private isChangedBy(copies: CopyList, copy: number, key: string, box: Box): boolean {
    const inCopy = boxInCopy(box, copies.at(copy), 0);
    return this.known[copies.macroOf(copy)].targets.some(
      (target) => target.key === key && target.parts.hasAny(inCopy),
    );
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
      isChanged = targets.some(({ key, rule }) => {
        const { rects, map } = this.masksOf(next[3], key, rule);
        return map.find(inOther, (index) =>
          this.isChangedBy(copies, copy, key, boxOfCopy(boxAt(rects, index * 4), next, 0)),
        );
      });
      this.pairs.set(pair, isChanged);
    }
    return isChanged;
  }

  private masksOf(macro: number, key: string, rule: LayerRule): Boxes {
    const { masks, finder } = this.known[macro];
    let boxes = masks.get(key);
    if (!boxes) {
      const { drawings, growX } = finder.find(rule);
      const rects = rectsOf(drawings, growX);
      boxes = { rects, map: new BoxMap(rects) };
      masks.set(key, boxes);
    }
    return boxes;
  }

  /** The box around what a macro does to the shapes of others. It is empty if that is nothing. */
  private reachOf(macro: number, key: string, rule: LayerRule): Box {
    const { rects } = this.masksOf(macro, key, rule);
    const box: Box = rects.length > 0 ? boxAt(rects, 0) : [0, 0, 0, 0];
    for (let i = 4; i < rects.length; i += 4) {
      for (const k of [0, 1]) box[k] = Math.min(box[k], rects[i + k]);
      for (const k of [2, 3]) box[k] = Math.max(box[k], rects[i + k]);
    }
    return box;
  }
}

function boxAt(rects: Int32Array, i: number): Box {
  return [rects[i], rects[i + 1], rects[i + 2], rects[i + 3]];
}

/** Finds what the rules of a layer have an effect on. */
function targetsOf({ library, layer, drawings, keepInside, cutBy }: LayerJob): Target[] {
  const rules = library.tech.layers[layer];
  if (!keepInside && !cutBy) return [];
  const own = rectsOf(drawings);
  const [keep, cut] = [keepInside, cutBy].map((mask) =>
    mask ? rectsOf(mask.drawings, mask.growX) : new Int32Array(),
  );
  const targetFor = (rule: LayerRule, parts: Int32Array): Target => {
    const key = [...rule.gds, rule.growX ?? 0].join();
    return { rule, key, parts: new BoxMap(parts) };
  };
  const targets: Target[] = [];
  // What is left of the shapes could be cut, and what was dropped could be kept.
  if (rules.cutBy) {
    const left = clipRects(own, rules.keepInside ? keep : null, cut);
    targets.push(targetFor(rules.cutBy, joinLists(left.chunks())));
  }
  if (rules.keepInside) {
    const dropped = clipRects(own, null, joinLists([keep, cut]));
    targets.push(targetFor(rules.keepInside, joinLists(dropped.chunks())));
  }
  return targets;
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
