import type { PinRole } from "@/pdk/tech";

import type { CellNets } from "./cell-nets";
import type { Box } from "./drawings";
import type { FoundNet, NetFinder } from "./net-finder";
import {
  OFF_ROWS,
  overlaps,
  type Owner,
  type PlacedCellId,
  type PlacedShapes,
} from "./placed-shapes";

/** A pin of a placed standard cell. */
export interface PlacedPin {
  cell: PlacedCellId;
  /** The number of the net that it is on inside of the cell, as in `CellNets`. */
  inside: number;
  name: string;
  role: PinRole;
}

/** Which way signals go: back to what drives them, or on to where they are used. */
export type Direction = "drivers" | "loads";

/** What to do when growing. */
export interface GrowOptions {
  /** Whether to end at cells with a clock, like flip-flops and latches. */
  endsAtRegisters: boolean;
  /** Whether to also go through the pins with these roles. */
  followsClocks: boolean;
  followsResets: boolean;
  /** Nets that are never followed. */
  isBarred: (net: FoundNet) => boolean;
  /** Ends early if there are more new cells than this. */
  mostCells: number;
}

/** What comes next in one direction. */
export interface Step {
  /** Only what is new. */
  cells: PlacedCellId[];
  nets: FoundNet[];
  /** Whether that is all. */
  isComplete: boolean;
}

/** What a selection consists of. */
export interface Members {
  nets: FoundNet[];
  /** `isEnd` tells that growing has got there, so it doesn't go on if this is a register. */
  cells: { id: PlacedCellId; isEnd: boolean }[];
}

/** The most pins to remember the nets of. */
const MOST_KNOWN = 200_000;

/** Finds out which standard cells are connected to each other. */
export class Connections {
  /** The nets that were found so far, for all pins that are on them. Neighbors share most of them. */
  private readonly known = new Map<string, FoundNet>();

  constructor(
    private readonly shapes: PlacedShapes,
    private readonly inCells: CellNets,
    private readonly finder: NetFinder,
  ) {}

  /** Has to be called when nets could look different now, like after names or `LargeNets` are known. */
  forget(): void {
    this.known.clear();
  }

  /**
   * Remembers a net if it was followed to its ends. Returns the same object for all shapes on it, so that
   * nets can be compared.
   */
  keep(net: FoundNet): FoundNet {
    const [first] = net.ends;
    if (net.size !== "whole" || !first) return net;
    const before = this.known.get(keyOf(first.cell, first.inside));
    if (before) return before;
    if (this.known.size > MOST_KNOWN) this.known.clear();
    for (const { cell, inside } of net.ends) this.known.set(keyOf(cell, inside), net);
    return net;
  }

  /** The pins of a cell, apart from those of power. */
  pinsOf(cell: PlacedCellId): PlacedPin[] {
    const { nets } = this.inCells.of(this.shapes.kindOf(cell.index));
    return nets.flatMap(({ pin, role }, inside) =>
      pin !== null && role ? [{ cell, inside, name: pin, role }] : [],
    );
  }

  /** The pins that a net goes to. Those of large nets aren't known. */
  endsOf(net: FoundNet): PlacedPin[] {
    return net.ends.flatMap(({ cell, inside }) => {
      const { pin, role } = this.inCells.of(this.shapes.kindOf(cell.index)).nets[inside];
      return pin !== null && role ? [{ cell, inside, name: pin, role }] : [];
    });
  }

  /** Whether a cell keeps what it gets with a clock, like a flip-flop. */
  isRegister(cell: PlacedCellId): boolean {
    return this.pinsOf(cell).some(({ role }) => role === "clock");
  }

  /** The net that a pin is on. It can stop after every step, and go on later. */
  *netAt({ cell, inside }: PlacedPin): Generator<void, FoundNet> {
    const known = this.known.get(keyOf(cell, inside));
    if (known) return known;
    const { layer, box, owner } = this.placeOf(cell, inside);
    // Only layers that conduct have pins.
    const net = this.keep((yield* this.finder.find(layer, box, owner))!);
    this.known.set(keyOf(cell, inside), net);
    return net;
  }

  /** One of the shapes that a cell has on one of its nets. */
  placeOf(cell: PlacedCellId, inside: number): { layer: number; box: Box; owner: Owner } {
    const { boxes } = this.inCells.of(this.shapes.kindOf(cell.index)).nets[inside];
    const [{ layer, box: own }] = boxes;
    const box = this.shapes.placeIn(cell.index, cell.row)(own);
    if (cell.row !== OFF_ROWS) return { layer, box, owner: { cell } };
    // What cells off the rows have is outside of cells, too, and can be part of something larger.
    let found: { box: Box; owner: Owner } | null = null;
    this.shapes.findOutside(layer, box, (other, owner) => {
      if (overlaps(box, other)) found ??= { box: [...other], owner };
    });
    return { layer, ...(found ?? { box, owner: {} }) };
  }

  /**
   * Finds what comes after nets and cells in one direction: from each net the cells that drive it or that
   * use it, and from each cell the nets there and their cells. It can stop after every step.
   */
  *grow(
    { nets, cells }: Members,
    direction: Direction,
    options: GrowOptions,
  ): Generator<void, Step> {
    const { endsAtRegisters, followsClocks, followsResets, isBarred, mostCells } = options;
    const canPass = (role: PinRole) =>
      (role !== "clock" || followsClocks) && (role !== "reset" || followsResets);
    const isBefore = direction === "drivers";
    const known = new Set(cells.map(({ id }) => id.index));
    const next = new Map<number, PlacedCellId>();
    const newNets = new Set<FoundNet>();
    /** Returns false if there are too many cells. */
    const follow = (net: FoundNet) => {
      for (const { cell, role } of this.endsOf(net)) {
        if (known.has(cell.index) || next.has(cell.index)) continue;
        if ((role === "output") !== isBefore || !canPass(role)) continue;
        next.set(cell.index, cell);
        if (next.size > mostCells) return false;
      }
      return true;
    };
    const stepOf = (isComplete: boolean): Step => {
      return { cells: [...next.values()], nets: [...newNets], isComplete };
    };

    const followed = new Set(nets);
    for (const net of nets) {
      if (!isBarred(net) && !follow(net)) return stepOf(false);
      yield;
    }
    for (const { id, isEnd } of cells) {
      if (isEnd && endsAtRegisters && this.isRegister(id)) continue;
      for (const pin of this.pinsOf(id)) {
        if ((pin.role === "output") === isBefore || !canPass(pin.role)) continue;
        const net = yield* this.netAt(pin);
        if (net.size !== "whole" || followed.has(net) || isBarred(net)) continue;
        followed.add(net);
        newNets.add(net);
        if (!follow(net)) return stepOf(false);
      }
      yield;
    }
    return stepOf(true);
  }
}

function keyOf(cell: PlacedCellId, inside: number): string {
  return `${cell.index},${inside}`;
}
