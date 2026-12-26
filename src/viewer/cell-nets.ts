import { roleOf, type PinRole, type Tech } from "@/pdk/tech";

import { runsOf } from "./cell-library";
import type { Box } from "./drawings";
import type { PlacedShapes } from "./placed-shapes";
import { siteOf } from "./rows";
import type { Conductors } from "./tile-nets";
import { contains } from "./tiled-shapes";

/** Another layer that touches one. */
export interface Neighbor {
  layer: number;
  /** Whether both are at the same height somewhere, so that their sides can touch. */
  isBeside: boolean;
}

/** Which rail of its cell something belongs to, before the cell is turned. */
export const [NO_RAIL, LOW_RAIL, HIGH_RAIL] = [0, 1, 2];

/** What is connected inside of a kind of standard cell. */
export interface CellNet {
  /** From the corner of the cell's space. */
  boxes: { layer: number; box: Box }[];
  /** If the net has a rail, which one. Others can go on in the cells next to it, but only outside. */
  rail: number;
  /** The name of the cell's pin that it is on, and what that does. Both are null if nobody tells. */
  pin: string | null;
  role: PinRole | null;
}
/** What of a kind of standard cell can touch power rails outside of it, before it is turned. */
export interface CellRails {
  space: [width: number, height: number];
  /** The rails at the lower and at the upper edge. Those across the cell touch the ones beside it. */
  rails: { layer: number; box: Box; isAcross: boolean }[][];
  /** What else is connected to each of these rails, and can touch more outside of the cell. */
  besideRails: CellNet["boxes"][];
}

/** What is connected inside of a kind of standard cell, before it is turned. */
interface KindNets extends CellRails {
  nets: CellNet[];
  /** By layer, the net of each box in `PlacedShapes.rectsIn`. */
  netOf: Map<number, number[]>;
}

/** Layers that are closer than this touch each other, in nm. */
const TOUCHING = 1e-3;
/** Power rails are at least as long as this share of their cell's width. */
const RAIL_LENGTH = 0.9;

/** Finds out what is connected inside of standard cells, once for each kind. */
export class CellNets {
  /** What each conducting layer touches, by its index. Includes the layer itself. */
  readonly neighbors: Map<number, Neighbor[]>;
  /** The conducting layers from the lowest to the highest. */
  readonly layers: number[];
  /** Those that have shapes outside of standard cells. */
  private readonly outside: Set<number>;
  /** Those that some standard cell has. */
  readonly inCells: Set<number>;
  private readonly known: (KindNets | undefined)[] = [];
  private knownRailLayers: Set<number> | null = null;

  constructor(private readonly shapes: PlacedShapes) {
    const { library, layers } = shapes.layout;
    this.neighbors = neighborsIn(library.tech, layers);
    const heightOf = (layer: number) => library.tech.layers[layer].bottom;
    this.layers = [...this.neighbors.keys()].sort((a, b) => heightOf(a) - heightOf(b));
    const { kinds, design, macros } = shapes;
    this.outside = new Set(
      this.layers.filter((layer) => [design, ...macros].some((own) => own.has(layer))),
    );
    this.inCells = new Set(
      this.layers.filter((layer) =>
        kinds.some((_, kind) => shapes.rectsIn(kind, layer).length > 0),
      ),
    );
  }

  of(kind: number): KindNets {
    return (this.known[kind] ??= this.connect(kind));
  }

  /** What is needed to find out what is connected in a tile. This looks at all kinds of cells. */
  conductors(): Conductors {
    const { neighbors, shapes } = this;
    const kinds = shapes.kinds.map((_, kind): CellRails => {
      const { space, rails, besideRails } = this.of(kind);
      return { space, rails, besideRails };
    });
    return { neighbors, site: siteOf(shapes.layout.library), kinds };
  }

  /** The layers of rails in standard cells, and of what is connected to them there. */
  get railLayers(): Set<number> {
    return (this.knownRailLayers ??= new Set(
      this.shapes.kinds.flatMap((_, kind) => {
        const { rails, besideRails } = this.of(kind);
        return [...rails, ...besideRails].flat().map(({ layer }) => layer);
      }),
    ));
  }

  /**
   * `CellLibrary.rectData` with marks on what is connected to a rail: the highest bit of the first number
   * for the lower one, and that of the second for the upper one. Only has those kinds that were asked for.
   */
  markRails(): Uint32Array<ArrayBuffer> {
    const { library } = this.shapes.layout;
    const marked = library.rectData.slice();
    this.known.forEach((known, kind) => {
      if (!known) return;
      for (const { layer, first, count } of runsOf(library, this.shapes.kinds[kind].info)) {
        const nets = known.netOf.get(layer);
        if (!nets) continue;
        for (let i = 0; i < count; i++) {
          const { rail } = known.nets[nets[i]];
          if (rail !== NO_RAIL) marked[(first + i) * 2 + (rail === LOW_RAIL ? 0 : 1)] |= 2 ** 31;
        }
      }
    });
    return marked;
  }

  private connect(kind: number): KindNets {
    const all = this.layers.flatMap((layer) =>
      this.shapes.rectsIn(kind, layer).map((box) => ({ layer, box })),
    );
    const netAt = new Array<number>(all.length).fill(-1);
    const nets: CellNet[] = [];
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
      nets.push({ boxes, rail: this.railOf(kind, boxes), ...this.pinOf(kind, boxes) });
    }
    const netOf = new Map<number, number[]>();
    all.forEach(({ layer }, i) => {
      if (!netOf.has(layer)) netOf.set(layer, []);
      netOf.get(layer)!.push(netAt[i]);
    });
    const [width, height] = this.shapes.kinds[kind].info.space;
    const sides = [LOW_RAIL, HIGH_RAIL].map((rail) => {
      const edge = rail === LOW_RAIL ? 0 : height;
      const own = nets.filter((net) => net.rail === rail).flatMap(({ boxes }) => boxes);
      return Map.groupBy(own, ({ box }) => isRailAt(box, width, edge));
    });
    return {
      ...{ netOf, nets, space: [width, height] },
      rails: sides.map((boxes) =>
        (boxes.get(true) ?? []).map((own) => ({
          ...own,
          isAcross: own.box[0] <= 0 && own.box[2] >= width,
        })),
      ),
      besideRails: sides.map((boxes) => {
        const all = [...boxes.values()].flat();
        return (boxes.get(false) ?? []).filter((own) => !this.isCovered(own, all));
      }),
    };
  }

  /** Whether everything outside that touches a box also touches a larger one of the same net. */
  private isCovered({ layer, box }: CellNet["boxes"][0], others: CellNet["boxes"]): boolean {
    const around = others.filter((other) => other.box !== box && contains(other.box, box));
    return this.neighbors.get(layer)!.every(({ layer: outside }) => {
      if (!this.outside.has(outside)) return true;
      const isTouched = (other: number) =>
        this.neighbors.get(other)!.some(({ layer }) => layer === outside);
      return around.some((other) => {
        // Of two that are the same, only one can go.
        const isSame = contains(box, other.box) && other.layer === layer;
        return isTouched(other.layer) && !isSame;
      });
    });
  }

  private pinOf(kind: number, boxes: CellNet["boxes"]): Pick<CellNet, "pin" | "role"> {
    const { name: cell, info } = this.shapes.kinds[kind];
    const pin = info.pins.find(({ layer: own, x, y }) =>
      boxes.some(({ layer, box }) => layer === own && contains(box, [x, y, x, y])),
    );
    if (!pin) return { pin: null, role: null };
    return { pin: pin.name, role: roleOf(this.shapes.layout.library.tech, cell, pin.name) };
  }

  private railOf(kind: number, boxes: CellNet["boxes"]): number {
    const [width, height] = this.shapes.kinds[kind].info.space;
    const isAt = (edge: number) => boxes.some(({ box }) => isRailAt(box, width, edge));
    if (isAt(0)) return LOW_RAIL;
    return isAt(height) ? HIGH_RAIL : NO_RAIL;
  }
}

/** Whether a box is a power rail at the lower or upper edge of a cell of a certain width. */
function isRailAt([x0, y0, x1, y1]: Box, width: number, edge: number): boolean {
  return x1 - x0 >= RAIL_LENGTH * width && y0 <= edge && y1 >= edge;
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
export function touches(a: Box, b: Box, isBeside: boolean): boolean {
  const width = Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
  const height = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
  if (width > 0 && height > 0) return true;
  return isBeside && width >= 0 && height >= 0 && width + height > 0;
}
