import { clipRects } from "@/gds/clip";
import type { GdsFile } from "@/gds/parse";
import type { PlacedCell } from "@/gds/walk";
import type { LayerRule } from "@/pdk/tech";

import { BoxMap } from "./box-map";
import { rectsOf } from "./clip-layer";
import type { Box } from "./drawings";
import { boxInCopy, boxOfCopy, COPY_NUMBERS, CopyMap, type Macro } from "./macros";
import { MaskFinder, ShapeMap } from "./masks";
import type { LayerJob } from "./pack-layer";

/** What has to be known about a macro to find out whether something outside changes it. */
export interface CheckedMacro extends Pick<Macro, "extent" | "copies"> {
  /** Its shapes, with the masks inside of it. */
  jobs: LayerJob[];
  /** Where it is placed in the design. */
  placed: PlacedCell[];
  /** What is placed in it, apart from standard cells, and the standard cells. */
  loose: PlacedCell[];
  standardCells: PlacedCell[];
}

/** Parts of a macro that would change if a shape with this rule overlapped them. */
interface Target {
  rule: LayerRule;
  /** Rules with the same key have the same effect. */
  key: string;
  parts: BoxMap;
}

/**
 * Finds copies of macros that have to look different from the others, because shapes outside of them
 * cut their layers or keep more of them. `loose` and `standardCells` have what isn't in macros, and
 * `origin` is the corner of the first site. Returns the numbers of the copies in a `CopyMap`.
 */
export function findChangedCopies(
  gds: GdsFile,
  macros: CheckedMacro[],
  loose: PlacedCell[],
  standardCells: PlacedCell[],
  origin: { x: number; y: number },
): Set<number> {
  const changed = new Set<number>();
  const targets = macros.map(({ jobs }) => jobs.flatMap(targetsOf));
  const rules = new Map(targets.flat().map(({ key, rule }) => [key, rule]));
  if (rules.size === 0) return changed;

  const { map, boxes, macroOf, placeOf } = new CopyMap(macros);
  const isChangedBy = (copy: number, key: string, box: Box) => {
    const inCopy = boxInCopy(box, macros[macroOf[copy]].copies, placeOf[copy]);
    return targets[macroOf[copy]].some(
      (target) => target.key === key && target.parts.hasAny(inCopy),
    );
  };

  const near = new ShapeMap(
    macros.flatMap(({ placed, extent, jobs }) => {
      const rects = [moveRects(Int32Array.from(extent), jobs[0].origin, 1)];
      return placed.map(({ places, ...orientation }) => ({
        ...{ rects, outlines: [], isFill: false, orientation, places },
      }));
    }),
  );
  const masksOf = (finder: MaskFinder, rule: LayerRule, origin: Point) => {
    const { drawings, growX } = finder.find(rule);
    return moveRects(rectsOf(drawings, growX), origin, -1);
  };
  const outside = new MaskFinder(gds, loose, standardCells, near);
  for (const [key, rule] of rules) {
    const rects = masksOf(outside, rule, origin);
    for (let i = 0; i < rects.length; i += 4) {
      const box = [...rects.subarray(i, i + 4)] as Box;
      map.find(box, (copy) => {
        if (!changed.has(copy) && isChangedBy(copy, key, box)) changed.add(copy);
      });
    }
  }

  // Macros next to each other can change each other, too. In most designs, many pairs of them are
  // in the same position to each other, so that only few have to be looked at.
  const finders = macros.map(
    (macro) => new MaskFinder(gds, macro.loose, macro.standardCells, null),
  );
  const masks = new Map<string, Int32Array>();
  const masksIn = (macro: number, { key, rule }: Target) => {
    const name = `${macro}/${key}`;
    const rects = masks.get(name) ?? masksOf(finders[macro], rule, macros[macro].jobs[0].origin);
    masks.set(name, rects);
    return rects;
  };
  const known = new Map<string, boolean>();
  const isChangedByCopy = (copy: number, other: number) => {
    const [own, next] = [copy, other].map((i) => {
      const { copies } = macros[macroOf[i]];
      return copies.subarray(placeOf[i], placeOf[i] + COPY_NUMBERS);
    });
    const pair = [
      ...[macroOf[copy], own[2], macroOf[other], next[2], next[0] - own[0], next[1] - own[1]],
    ].join();
    let isChanged = known.get(pair);
    if (isChanged === undefined) {
      isChanged = targets[macroOf[copy]].some((target) => {
        const rects = masksIn(macroOf[other], target);
        for (let i = 0; i < rects.length; i += 4) {
          const box = boxOfCopy(rects.subarray(i, i + 4), next, 0);
          if (isChangedBy(copy, target.key, box)) return true;
        }
        return false;
      });
      known.set(pair, isChanged);
    }
    return isChanged;
  };
  const reach = Math.max(...[...rules.values()].map(({ growX = 0 }) => growX / gds.nmPerUnit));
  for (let copy = 0; copy < macroOf.length; copy++) {
    if (changed.has(copy) || targets[macroOf[copy]].length === 0) continue;
    const [x0, y0, x1, y1] = boxes.subarray(copy * 4, copy * 4 + 4);
    const isChanged = map.find(
      [x0 - reach, y0 - reach, x1 + reach, y1 + reach],
      (other) => other !== copy && isChangedByCopy(copy, other),
    );
    if (isChanged) changed.add(copy);
  }
  return changed;
}

interface Point {
  x: number;
  y: number;
}

/** Finds what the rules of a layer have an effect on. */
function targetsOf({ library, layer, drawings, keepInside, cutBy, origin }: LayerJob): Target[] {
  const rules = library.tech.layers[layer];
  if (!keepInside && !cutBy) return [];
  const own = rectsOf(drawings);
  const [keep, cut] = [keepInside, cutBy].map((mask) =>
    mask ? rectsOf(mask.drawings, mask.growX) : new Int32Array(),
  );
  const targetFor = (rule: LayerRule, parts: Int32Array): Target => {
    const key = [...rule.gds, rule.growX ?? 0].join();
    return { rule, key, parts: new BoxMap(moveRects(parts, origin, -1)) };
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

/** Moves boxes by an offset, or back with the sign -1. */
function moveRects(rects: Int32Array, { x, y }: Point, sign: 1 | -1): Int32Array {
  return rects.map((v, i) => v + sign * (i % 2 === 0 ? x : y));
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
