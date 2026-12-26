import { NO_RAIL, touches, type CellNets } from "./cell-nets";
import type { Box } from "./drawings";
import type { LargeNets } from "./large-nets";
import { lazy } from "./lazy";
import {
  OFF_ROWS,
  overlaps,
  type Owner,
  type PlacedCellId,
  type PlacedShapes,
} from "./placed-shapes";
import type { NameFinder } from "./shape-names";
import { contains } from "./tiled-shapes";

/** Everything that is connected to a shape. */
export interface FoundNet {
  /** What the file calls it. Null if it doesn't tell. This is looked up on the first use. */
  readonly name: string | null;
  /**
   * Nets that are too large aren't followed to their ends. Those of power have shapes nearly
   * everywhere. While `LargeNets` aren't known, they are "unknown". Later, they are "large" if they
   * are one of those.
   */
  size: "whole" | "large" | "unknown" | "too large";
  /** Its number in `LargeNets`, or 0. */
  number: number;
  /** What it covers on each layer, by the index into `Tech.layers`. Only complete for whole nets. */
  boxes: Map<number, Box[]>;
  /** How many standard cells it goes to. */
  cellCount: number;
  /** Where it goes to in these cells. Only complete for whole nets. */
  ends: NetEnd[];
}

/** What a net is connected to in a standard cell. */
export interface NetEnd {
  cell: PlacedCellId;
  /** The number of the net inside of the cell, as in `CellNets`. */
  inside: number;
}
/** A box that is part of the net, but what it touches isn't known yet. */
interface Open {
  layer: number;
  box: Box;
  /** The space of the standard cell that it is in. */
  space: Box | null;
}

/**
 * Nets with more boxes than this are too large, unless the user chooses another limit. With half as many,
 * the search often ends before it finds out that a net of power is one.
 */
export const MOST_BOXES = 20_000;
/** Large nets have been recognized long before this many boxes. */
const MOST_AGAIN = 500;
/** Boxes that were cut into more parts than this are plates. */
const MANY_PARTS = 8;
/** How many more boxes of a power net to look at for its name, step by step. */
const MORE_OF_POWER = [300, 1500, 6000];
/** Follows nets through metal, vias and standard cells, up to the transistors. */
export class NetFinder {
  /** Nets that don't have to be followed. Null until they are known. */
  large: LargeNets | null = null;
  names: NameFinder | null = null;
  mostBoxes = MOST_BOXES;

  constructor(
    private readonly shapes: PlacedShapes,
    private readonly inCells: CellNets,
  ) {}

  /**
   * Finds the net of a box from `PlacedShapes.find`. Returns null if its layer doesn't conduct. It is
   * faster with what was found before `LargeNets` were known. Following a net can take longer than a
   * frame, so this can stop after every step, and go on later.
   */
  *find(
    layer: number,
    box: Box,
    owner: Owner,
    before: FoundNet | null = null,
  ): Generator<void, FoundNet | null> {
    if (before?.size === "whole") return before;
    const isTooLarge = before !== null && countBoxes(before) > this.mostBoxes;
    const mostBoxes = isTooLarge ? MOST_AGAIN : this.mostBoxes;
    const { neighbors, layers } = this.inCells;
    if (!neighbors.has(layer)) return null;
    const { large } = this;
    const boxes = new Map<number, Box[]>();
    const known = new Set<string>();
    const cells = new Set<number>();
    const ends = new Map<string, NetEnd>();
    // The lowest layers come first. That way, power soon leads to the rails of a cell.
    const open = layers.map((): Open[] => []);
    const rankOf = new Map(layers.map((layer, rank) => [layer, rank]));
    let count = 0;
    let isPower = false;
    // The net's number if it turns out to be a large one.
    let number = 0;

    // Large boxes that were cut into many parts, by layer.
    const plates = new Map<number, Box[]>();
    const add = (layer: number, box: Box, space: Box | null) => {
      if (count > mostBoxes) return;
      const key = `${layer},${box.join()}`;
      if (known.has(key)) return;
      known.add(key);
      count++;
      const own = boxes.get(layer);
      if (own) own.push(box);
      else boxes.set(layer, [box]);
      open[rankOf.get(layer)!].push({ layer, box, space });
    };
    const addOutside = (layer: number, part: Box, copy: number | undefined, own: number) => {
      number ||= large?.netOf(layer, part, { copy }, own) ?? 0;
      // It takes time to join the parts, so do that once for all of them.
      const known = plates.get(layer) ?? [];
      if (count > mostBoxes || known.some((plate) => contains(plate, part))) return;
      const box = this.shapes.join(layer, part, copy);
      if (areaOf(box) > MANY_PARTS * areaOf(part)) plates.set(layer, [...known, box]);
      add(layer, box, null);
    };
    /** Returns false if it is known already. */
    const addEnd = (index: number, row: number, inside: number) => {
      const key = `${index},${inside}`;
      if (ends.has(key)) return false;
      ends.set(key, { cell: { index, row }, inside });
      cells.add(index);
      return true;
    };
    const addInCell = (index: number, row: number, net: number) => {
      if (!addEnd(index, row, net)) return;
      const { boxes, rail } = this.inCells.of(this.shapes.cellAt(index).index).nets[net];
      if (large) number ||= large.netInCell(index, net);
      else if (rail !== NO_RAIL) isPower = true;
      const place = this.shapes.placeIn(index, row);
      const space = this.shapes.spaceOf(index, row);
      for (const { layer, box } of boxes) add(layer, place(box), space);
    };

    if (owner.cell) {
      const { index, row } = owner.cell;
      const place = this.shapes.rectsOf(index, row, layer).findIndex((own) => isSame(own, box));
      addInCell(
        index,
        row,
        this.inCells.of(this.shapes.cellAt(index).index).netOf.get(layer)![place],
      );
    } else {
      let own = 0;
      this.shapes.findOutside(layer, box, (found, { copy }, number) => {
        if (copy === owner.copy && isSame(found, box)) own = number;
      });
      addOutside(layer, box, owner.copy, own);
    }
    /** Adds what the next box touches. Returns false at the end of the net. */
    const follow = () => {
      const next = (isPower ? open.findLast : open.find)
        .call(open, (list) => list.length > 0)
        ?.pop();
      if (!next) return false;
      if (next.space === null && !isPower && this.inCells.inCells.has(next.layer)) {
        // What cells off the rows have is outside of cells, too, so there is nothing else to add.
        this.shapes.findFlatCells(next.box, (index) => {
          const nets = this.inCells.of(this.shapes.kindOf(index)).netOf.get(next.layer);
          if (!nets) return;
          for (const [i, box] of this.shapes.rectsOf(index, OFF_ROWS, next.layer).entries()) {
            if (overlaps(next.box, box)) addEnd(index, OFF_ROWS, nets[i]);
          }
        });
      }
      const around = grow(next.box);
      const isInside = next.space !== null && contains(next.space, around);
      for (const { layer, isBeside } of neighbors.get(next.layer)!) {
        this.shapes.findOutside(layer, around, (box, { copy }, number) => {
          if (touches(next.box, box, isBeside)) addOutside(layer, box, copy, number);
        });
        // What is in the same cell is known already.
        if (isPower || isInside || !this.inCells.inCells.has(layer)) continue;
        this.shapes.findCells(around, (index, row) => {
          const { netOf } = this.inCells.of(this.shapes.cellAt(index).index);
          const nets = netOf.get(layer);
          if (!nets) return;
          for (const [i, box] of this.shapes.rectsOf(index, row, layer).entries()) {
            if (touches(next.box, box, isBeside)) addInCell(index, row, nets[i]);
          }
        });
      }
      return true;
    };
    while (!isPower && number === 0 && count <= mostBoxes && follow()) yield;
    if (large && number > 0) {
      const cellCount = large.cellCountOf(number);
      return withName(() => large.nameOf(number), {
        ...{ size: "large", number, boxes: new Map(), cellCount, ends: [] },
      });
    }
    const isLarge = isPower || count > mostBoxes;
    const size = !isLarge ? "whole" : large ? "too large" : "unknown";
    const { names } = this;
    const findName = () => {
      let name = isTooLarge ? before.name : (names?.netOf(boxes) ?? null);
      if (names && isPower) {
        // The names are on the metal above the cells, so go up from here.
        for (const more of MORE_OF_POWER) {
          if (name !== null) break;
          for (const end = count + more; count <= end && follow(););
          name = names.netOf(boxes);
        }
      }
      return name;
    };
    return withName(findName, {
      ...{ size, number, boxes, cellCount: cells.size, ends: [...ends.values()] },
    });
  }
}

/** Looking up names can take longer than the search, and nobody needs them while the mouse moves. */
function withName(findName: () => string | null, net: Omit<FoundNet, "name">): FoundNet {
  const name = lazy(findName);
  return {
    ...net,
    get name() {
      return name();
    },
  };
}

/** Does all steps at once. */
export function finish<T>(steps: Generator<void, T>): T {
  for (;;) {
    const { done, value } = steps.next();
    if (done) return value;
  }
}

function countBoxes({ boxes }: FoundNet): number {
  return [...boxes.values()].reduce((sum, own) => sum + own.length, 0);
}

function grow([x0, y0, x1, y1]: Box): Box {
  return [x0 - 1, y0 - 1, x1 + 1, y1 + 1];
}

function areaOf([x0, y0, x1, y1]: Box): number {
  return (x1 - x0) * (y1 - y0);
}

function isSame(a: Box, b: Box): boolean {
  return a.every((v, i) => v === b[i]);
}
