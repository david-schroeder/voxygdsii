import type { Tech } from "@/pdk/tech";

import type { Box } from "./drawings";
import type { Owner, PlacedShapes } from "./placed-shapes";
import type { NameFinder } from "./shape-names";
import { contains } from "./tiled-shapes";

/** Everything that is connected to a shape. */
export interface FoundNet {
  /** What the file calls it. Null if it doesn't tell. */
  name: string | null;
  /**
   * Nets that are too large aren't followed to their ends. Those of power have shapes nearly
   * everywhere.
   */
  size: "whole" | "power" | "too large";
  /** What it covers on each layer, by the index into `Tech.layers`. Only some of it if it is too large. */
  boxes: Map<number, Box[]>;
  /** How many standard cells it goes to. */
  cellCount: number;
}

/** Another layer that touches one. */
interface Neighbor {
  layer: number;
  /** Whether both are at the same height somewhere, so that their sides can touch. */
  isBeside: boolean;
}

/** What is connected inside of a kind of standard cell. */
interface CellNets {
  /** By layer, the net of each box in `PlacedShapes.rectsIn`. */
  netOf: Map<number, number[]>;
  nets: { boxes: { layer: number; box: Box }[]; isRail: boolean }[];
}

/** A box that is part of the net, but what it touches isn't known yet. */
interface Open {
  layer: number;
  box: Box;
  /** The space of the standard cell that it is in. */
  space: Box | null;
}

/**
 * Nets with more boxes than this are too large. With half as many, the search often ends before it finds
 * out that a net of power is one.
 */
const MOST_BOXES = 20_000;
/** Boxes that were cut into more parts than this are plates. */
const MANY_PARTS = 8;
/** How many more boxes of a power net to look at for its name, step by step. */
const MORE_OF_POWER = [300, 1500, 6000];
/** Layers that are closer than this touch each other, in nm. */
const TOUCHING = 1e-3;
/** Power rails are at least as long as this share of their cell's width. */
const RAIL_LENGTH = 0.9;

/** Follows nets through metal, vias and standard cells, up to the transistors. */
export class NetFinder {
  /** What each conducting layer touches, by its index. Includes the layer itself. */
  private readonly neighbors: Map<number, Neighbor[]>;
  /** The conducting layers from the lowest to the highest. */
  private readonly layers: number[];
  /** Those that some standard cell has. */
  private readonly inCells: Set<number>;
  private readonly cellNets: (CellNets | undefined)[] = [];

  constructor(
    private readonly shapes: PlacedShapes,
    private readonly names: NameFinder | null,
  ) {
    const { library, layers } = shapes.layout;
    this.neighbors = neighborsIn(library.tech, layers);
    const heightOf = (layer: number) => library.tech.layers[layer].bottom;
    this.layers = [...this.neighbors.keys()].sort((a, b) => heightOf(a) - heightOf(b));
    const { kinds } = shapes;
    this.inCells = new Set(
      this.layers.filter((layer) =>
        kinds.some((_, kind) => shapes.rectsIn(kind, layer).length > 0),
      ),
    );
  }

  /** Finds the net of a box from `PlacedShapes.find`. Returns null if its layer doesn't conduct. */
  find(layer: number, box: Box, owner: Owner): FoundNet | null {
    if (!this.neighbors.has(layer)) return null;
    const boxes = new Map<number, Box[]>();
    const known = new Set<string>();
    const cells = new Set<number>();
    const knownInCells = new Set<string>();
    // The lowest layers come first. That way, power soon leads to the rails of a cell.
    const open = this.layers.map((): Open[] => []);
    const rankOf = new Map(this.layers.map((layer, rank) => [layer, rank]));
    let count = 0;
    let isPower = false;

    // Large boxes that were cut into many parts, by layer.
    const plates = new Map<number, Box[]>();
    const add = (layer: number, box: Box, space: Box | null) => {
      if (count > MOST_BOXES) return;
      const key = `${layer},${box.join()}`;
      if (known.has(key)) return;
      known.add(key);
      count++;
      const own = boxes.get(layer);
      if (own) own.push(box);
      else boxes.set(layer, [box]);
      open[rankOf.get(layer)!].push({ layer, box, space });
    };
    const addOutside = (layer: number, part: Box, copy: number | undefined) => {
      // It takes time to join the parts, so do that once for all of them.
      const known = plates.get(layer) ?? [];
      if (count > MOST_BOXES || known.some((plate) => contains(plate, part))) return;
      const box = this.shapes.join(layer, part, copy);
      if (areaOf(box) > MANY_PARTS * areaOf(part)) plates.set(layer, [...known, box]);
      add(layer, box, null);
    };
    const addInCell = (index: number, row: number, net: number) => {
      const key = `${index},${net}`;
      if (knownInCells.has(key)) return;
      knownInCells.add(key);
      cells.add(index);
      const { boxes, isRail } = this.netsIn(this.shapes.cellAt(index).index).nets[net];
      if (isRail) isPower = true;
      const place = this.shapes.placeIn(index, row);
      const space = this.shapes.spaceOf(index, row);
      for (const { layer, box } of boxes) add(layer, place(box), space);
    };

    if (owner.cell) {
      const { index, row } = owner.cell;
      const place = this.shapes.rectsOf(index, row, layer).findIndex((own) => isSame(own, box));
      addInCell(index, row, this.netsIn(this.shapes.cellAt(index).index).netOf.get(layer)![place]);
    } else {
      addOutside(layer, box, owner.copy);
    }
    /** Adds what the next box touches. Returns false at the end of the net. */
    const follow = () => {
      const next = (isPower ? open.findLast : open.find)
        .call(open, (list) => list.length > 0)
        ?.pop();
      if (!next) return false;
      const around = grow(next.box);
      const isInside = next.space !== null && contains(next.space, around);
      for (const { layer, isBeside } of this.neighbors.get(next.layer)!) {
        this.shapes.findOutside(layer, around, (box, { copy }) => {
          if (touches(next.box, box, isBeside)) addOutside(layer, box, copy);
        });
        // What is in the same cell is known already.
        if (isPower || isInside || !this.inCells.has(layer)) continue;
        this.shapes.findCells(around, (index, row) => {
          const { netOf } = this.netsIn(this.shapes.cellAt(index).index);
          const nets = netOf.get(layer);
          if (!nets) return;
          for (const [i, box] of this.shapes.rectsOf(index, row, layer).entries()) {
            if (touches(next.box, box, isBeside)) addInCell(index, row, nets[i]);
          }
        });
      }
      return true;
    };
    while (!isPower && count <= MOST_BOXES && follow());
    const size = isPower ? "power" : count > MOST_BOXES ? "too large" : "whole";
    let name = this.names?.netOf(boxes) ?? null;
    if (this.names && isPower) {
      // The names are on the metal above the cells, so go up from here.
      for (const more of MORE_OF_POWER) {
        if (name !== null) break;
        for (const end = count + more; count <= end && follow(););
        name = this.names.netOf(boxes);
      }
    }
    return { name, size, boxes, cellCount: cells.size };
  }

  private netsIn(kind: number): CellNets {
    return (this.cellNets[kind] ??= this.connectCell(kind));
  }

  /** Finds out what is connected inside of a kind of standard cell. */
  private connectCell(kind: number): CellNets {
    const all = this.layers.flatMap((layer) =>
      this.shapes.rectsIn(kind, layer).map((box) => ({ layer, box })),
    );
    const netAt = new Array<number>(all.length).fill(-1);
    const nets: CellNets["nets"] = [];
    const [width, height] = this.shapes.kinds[kind].info.space;
    for (let first = 0; first < all.length; first++) {
      if (netAt[first] >= 0) continue;
      netAt[first] = nets.length;
      const own = [first];
      for (const i of own) {
        const { layer, box } = all[i];
        for (const neighbor of this.neighbors.get(layer)!) {
          all.forEach((other, k) => {
            if (netAt[k] >= 0 || other.layer !== neighbor.layer) return;
            if (!touches(box, other.box, neighbor.isBeside)) return;
            netAt[k] = nets.length;
            own.push(k);
          });
        }
      }
      const boxes = own.map((i) => all[i]);
      const isRail = boxes.some(
        ({ box: [x0, y0, x1, y1] }) =>
          x1 - x0 >= RAIL_LENGTH * width &&
          ((y0 <= 0 && y1 >= 0) || (y0 <= height && y1 >= height)),
      );
      nets.push({ boxes, isRail });
    }
    const netOf = new Map<number, number[]>();
    all.forEach(({ layer }, i) => {
      if (!netOf.has(layer)) netOf.set(layer, []);
      netOf.get(layer)!.push(netAt[i]);
    });
    return { netOf, nets };
  }
}

function neighborsIn({ layers }: Tech, used: Iterable<number>): Map<number, Neighbor[]> {
  const conducting = [...used].filter((layer) =>
    ["metal", "polysilicon"].includes(layers[layer].material),
  );
  return new Map(
    conducting.map((layer) => {
      const { bottom, thickness } = layers[layer];
      const neighbors = conducting.flatMap((other) => {
        const { bottom: low, thickness: height } = layers[other];
        const shared = Math.min(bottom + thickness, low + height) - Math.max(bottom, low);
        return shared < -TOUCHING ? [] : [{ layer: other, isBeside: shared > TOUCHING }];
      });
      return [layer, neighbors];
    }),
  );
}

/** Whether boxes overlap or, if they are beside each other, share a part of a side. */
function touches(a: Box, b: Box, isBeside: boolean): boolean {
  const width = Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
  const height = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
  if (width > 0 && height > 0) return true;
  return isBeside && width >= 0 && height >= 0 && width + height > 0;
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
