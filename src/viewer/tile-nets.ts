import { turn } from "@/gds/walk";

import { BoxMap } from "./box-map";
import { touches, type CellRails, type Neighbor } from "./cell-nets";
import type { Box } from "./drawings";
import { unpackCell } from "./layout";
import { TILE_SIZE, WIRE_END, WIRE_START, type LayerGrid } from "./loose-layers";
import { boxOfCopy, unpackOrientation } from "./macros";
import type { CopiedRows } from "./row-cells";
import type { RowGroup } from "./rows";
import { countOf, stretchOf, touchedOf, type Pattern } from "./runs";
import type { StoredTile } from "./stored-layout";
import {
  findPieces,
  findWires,
  runsIn,
  type LayerInTile,
  type TilePlace,
  type VisitStored,
} from "./tiled-shapes";

/** What is the same for all tiles of a layout. */
export interface Conductors {
  /** What each conducting layer touches, by its index. */
  neighbors: Map<number, Neighbor[]>;
  /** The size of a site. */
  site: [width: number, height: number];
  /** The rails of each kind of standard cell, by index. */
  kinds: CellRails[];
}

/** What a tile of the design or of a macro has: shapes outside of cells, and standard cells in rows. */
export interface TileJob {
  tile: TilePlace;
  layers: LayerInTile[];
  rows: RowsInTile[];
}

/** The cells of a group of rows that have shapes in a tile. */
export interface RowsInTile extends CopiedRows {
  /** Which group of the design or macro it is. */
  group: number;
  /** As in `RowGroup`. */
  place: RowGroup["place"];
  /** The number of its first row here, counted through all groups. */
  storedRow: number;
}

/** Numbers per rail in a list of rails. */
export const RAIL = { first: 0, end: 1, place: 2, number: 3, numbers: 4 };
/** Numbers for each stretch of a tile's side that something on a layer reaches. */
export const SIDE = { layer: 0, from: 1, to: 2, net: 3, numbers: 4 };
/** Runs have this label if their shapes are on several nets. */
export const APART = 2 ** 32 - 1;

/** What is connected within a tile. The nets have numbers from 0 on. */
export interface TileNets {
  /** How many shapes each net has, with every one of runs. */
  shapeCounts: Uint32Array;
  /** As in `TileJob.layers`. */
  layers: LayerLabels[];
  /** What reaches the left, lower, right and upper side, with SIDE.numbers each, sorted by the first two. */
  sides: Int32Array[];
  /**
   * The rails that start in the tile, one per edge of a cell, by group, with RAIL.numbers for each. Those are the
   * numbers of its cells in `StoredLayout.cells`, from the first to before the last. Then comes twice the
   * number of the row, and one more for the rail at the upper edge. Rows count through all groups. The last
   * one is the net.
   */
  rails: { group: number; list: Uint32Array }[];
}

/** The net of each stored shape in a tile. */
export interface LayerLabels {
  wires: Uint32Array | null;
  pieces: Uint32Array | null;
  /** The net of each shape of a run, by the number of the wire. Only has those that are APART. */
  apart: Map<number, Uint32Array>;
}

/** The wires of a layer or the pieces of its boxes, with a number for each. */
interface OpenList {
  layer: number;
  grid: LayerGrid;
  /** All that the layer has in the tile. */
  lists: StoredTile;
  /** Which of its lists this is about. */
  isWires: boolean;
  pattern: Pattern | null;
  /** The number of the first one. */
  first: number;
  count: number;
  /** About how long they are along x and y. */
  size: [x: number, y: number];
}

/** A stored shape. A run is just one, though its shapes can have numbers of their own. */
interface Shape {
  number: number;
  box: Box;
  /** Null if it isn't a run. */
  pattern: Pattern | null;
}

/** Cells side by side whose rails touch. */
interface Stretch {
  number: number;
  /** From its first cell to the end of its last, along the row. */
  start: number;
  end: number;
}

/** A rail, or what is connected to it in cells. */
interface RailBox {
  layer: number;
  box: Box;
  number: number;
}

/** Finds what is connected within a tile. */
export function connectTile(conductors: Conductors, job: TileJob): TileNets {
  return new TileSearch(conductors, job).run();
}

class TileSearch {
  private readonly lists: OpenList[] = [];
  /**
   * For each number of a shape or stretch of rails one that is lower and closer to the first one of its
   * net. That of the first one is itself.
   */
  private readonly parents: number[] = [];
  /** For runs whose shapes have numbers of their own that of the first one. */
  private readonly apart = new Map<number, number>();
  private readonly rails: RailBox[] = [];
  private readonly railLists: TileNets["rails"] = [];
  /** Everything in the tile. Wires on its edge can reach out of it. */
  private readonly all: Box;

  constructor(
    private readonly conductors: Conductors,
    private readonly job: TileJob,
  ) {
    const [x, y] = job.tile.map((v) => v * TILE_SIZE);
    this.all = [x - TILE_SIZE, y - TILE_SIZE, x + 2 * TILE_SIZE, y + 2 * TILE_SIZE];
    let count = 0;
    for (const { grid, lists } of job.layers) {
      const { wires, boxes, bins } = lists;
      const { layer } = grid;
      if (wires) {
        const { tracks } = grid.tracks!;
        const lengths = lengthOf(wires.wires);
        this.lists.push({
          ...{ layer, grid, lists, isWires: true, pattern: runsIn(grid) },
          ...{ first: count, count: wires.wires.length / 2 },
          size:
            tracks.direction === "horizontal" ? [lengths, tracks.width] : [tracks.width, lengths],
        });
        count += wires.wires.length / 2;
      }
      if (boxes) {
        const size: [number, number] = [2 ** (bins[0] - 1), 2 ** (bins[1] - 1)];
        this.lists.push({
          ...{ layer, grid, lists, isWires: false, pattern: null },
          ...{ first: count, count: boxes.pieces.length / 2, size },
        });
        count += boxes.pieces.length / 2;
      }
    }
    for (let i = 0; i < count; i++) this.parents.push(i);
  }

  run(): TileNets {
    for (const rows of this.job.rows) this.addRows(rows);
    if (this.job.rows.length > 1) this.joinGroups();
    for (const list of this.lists) if (list.pattern) this.takeApart(list);
    for (const [i, list] of this.lists.entries()) {
      for (const [k, other] of this.lists.entries()) {
        const near = k <= i && this.neighborOf(list.layer, other.layer);
        if (!near) continue;
        if (list === other && list.isWires) this.joinAlongTracks(list);
        else if (stepsFor(list, other) <= stepsFor(other, list)) {
          this.joinLists(list, other, near.isBeside);
        } else this.joinLists(other, list, near.isBeside);
      }
    }
    this.joinRails();
    return this.result();
  }

  /** How a layer touches another one, if it does. */
  private neighborOf(layer: number, other: number): Neighbor | undefined {
    return this.conductors.neighbors.get(layer)!.find((near) => near.layer === other);
  }

  /** The lists with shapes that can touch those on a layer. */
  private neighborsOf(layer: number): [OpenList, isBeside: boolean][] {
    return this.lists.flatMap((list) => {
      const near = this.neighborOf(layer, list.layer);
      return near ? [[list, near.isBeside]] : [];
    });
  }

  private rootOf(number: number): number {
    const { parents } = this;
    let root = number;
    while (parents[root] !== root) {
      parents[root] = parents[parents[root]];
      root = parents[root];
    }
    return root;
  }

  private join(a: number, b: number): void {
    const [first, second] = [this.rootOf(a), this.rootOf(b)];
    if (first < second) this.parents[second] = first;
    else this.parents[first] = second;
  }

  private addNumber(): number {
    return this.parents.push(this.parents.length) - 1;
  }

  /** Visits the shapes of a list that overlap a box. Of runs, that can also be just a gap. */
  private find(list: OpenList, box: Box, visit: (shape: Shape) => void): void {
    const { grid, lists, isWires, pattern, first } = list;
    const { tile } = this.job;
    const visitStored: VisitStored = (x0, y0, x1, y1, _, at, isRun) =>
      visit({ number: first + (at >> 1), box: [x0, y0, x1, y1], pattern: isRun ? pattern : null });
    if (isWires) findWires(grid, lists, tile, box, visitStored);
    else findPieces(lists, tile, box, visitStored);
  }

  /**
   * Gives the shapes of runs numbers of their own if nothing connects all of them. Most are vias below
   * one wire.
   */
  private takeApart(list: OpenList): void {
    // The metal above most likely has the same tracks.
    const neighbors = this.neighborsOf(list.layer).reverse();
    this.find(list, this.all, ({ number, box, pattern }) => {
      if (!pattern) return;
      const count = countOf(box, pattern);
      if (count === 1) return;
      let isWhole = false;
      const near = grow(box);
      for (const [other, isBeside] of neighbors) {
        this.find(other, near, (shape) => {
          if (isWhole || shape.pattern) return;
          const range = touchedOf(box, pattern, shape.box, isBeside);
          isWhole = range !== null && range[0] === 0 && range[1] === count - 1;
        });
        if (isWhole) return;
      }
      this.apart.set(number, this.parents.length);
      for (let i = 0; i < count; i++) this.addNumber();
    });
  }

  /** Joins the shapes of two lists, or of one if both are the same. */
  private joinLists(list: OpenList, other: OpenList, isBeside: boolean): void {
    this.find(list, this.all, (shape) => {
      this.find(other, grow(shape.box), (near) => {
        // All pairs come twice in the same list.
        if (list !== other || near.number < shape.number)
          this.joinIfTouching(shape, near, isBeside);
      });
    });
  }

  /** Joins wires that touch others on their track. */
  private joinAlongTracks(list: OpenList): void {
    const { width, period, offsets } = list.grid.tracks!.tracks;
    const gaps = offsets.map((v, i) => (offsets[i + 1] ?? offsets[0] + period) - v - width);
    if (Math.min(...gaps) <= 0) return this.joinLists(list, list, true);
    // They come one after the other.
    let before: Shape | null = null;
    this.find(list, this.all, (shape) => {
      if (before) this.joinIfTouching(before, shape, true);
      before = shape;
    });
  }

  private joinIfTouching(a: Shape, b: Shape, isBeside: boolean): void {
    if (!a.pattern) {
      if (b.pattern) this.joinRange(b, touchedOf(b.box, b.pattern, a.box, isBeside), a.number);
      else if (touches(a.box, b.box, isBeside)) this.join(a.number, b.number);
    } else if (!b.pattern) {
      this.joinRange(a, touchedOf(a.box, a.pattern, b.box, isBeside), b.number);
    } else {
      const count = countOf(a.box, a.pattern);
      for (let i = 0; i < count; i++) {
        const single = stretchOf(a.box, a.pattern, i, i);
        const range = touchedOf(b.box, b.pattern, single, isBeside);
        this.joinRange(b, range, this.numberIn(a, i));
      }
    }
  }

  /** Joins some shapes of a run with something else. */
  private joinRange(run: Shape, range: [first: number, last: number] | null, other: number): void {
    if (!range) return;
    if (!this.apart.has(run.number)) return this.join(run.number, other);
    for (let i = range[0]; i <= range[1]; i++) this.join(this.numberIn(run, i), other);
  }

  /** The number of one of the shapes in a run. */
  private numberIn({ number }: Shape, index: number): number {
    const first = this.apart.get(number);
    return first === undefined ? number : first + index;
  }

  /** Finds the rails of all cells in some rows. */
  private addRows(rows: RowsInTile): void {
    const list: number[] = [];
    let below: Stretch[] = [];
    for (let i = 0; i < rows.firsts.length; i++) {
      const lower = this.addRails(rows, i, false, list);
      joinStretches(below, lower, (a, b) => this.join(a, b));
      below = this.addRails(rows, i, true, list);
    }
    this.railLists.push({ group: rows.group, list: Uint32Array.from(list) });
  }

  /** Finds the rails at one edge of a row, and lists those of cells that start in the tile. */
  private addRails(rows: RowsInTile, index: number, isTop: boolean, list: number[]): Stretch[] {
    const { kinds, site } = this.conductors;
    const { firsts, starts, cells } = rows;
    const place = Int32Array.from(rows.place);
    const orientation = unpackOrientation(place[2]);
    const startsHere = (x: number, y: number) => {
      const [right, up] = turn(orientation, x, y);
      const [column, row] = this.job.tile;
      return (
        Math.floor((right + place[0]) / TILE_SIZE) === column &&
        Math.floor((up + place[1]) / TILE_SIZE) === row
      );
    };
    const bottom = (rows.row + index) * site[1];
    const stretches: Stretch[] = [];
    /** Boxes in the row, before the group is turned. */
    const boxes: RailBox[] = [];
    /** The rails of the cell before, if it has any. */
    let before: { layers: number[]; boxes: RailBox[] } | null = null;
    /** Where the latest stretch is in the list, or -1. */
    let listed = -1;
    for (let i = starts[index]; i < starts[index + 1]; i++) {
      const { site: at, index: kind, flipX, flipY } = unpackCell(cells[i]);
      const { space, rails, besideRails } = kinds[kind];
      const side = isTop !== flipY ? 1 : 0;
      if (rails[side].length === 0) {
        before = null;
        continue;
      }
      const left = at * site[0];
      const put = ([x0, y0, x1, y1]: Box): Box => [
        left + (flipX ? space[0] - x1 : x0),
        bottom + (flipY ? space[1] - y1 : y0),
        left + (flipX ? space[0] - x0 : x1),
        bottom + (flipY ? space[1] - y0 : y1),
      ];
      const layers = rails[side].filter(({ isAcross }) => isAcross).map(({ layer }) => layer);
      let stretch = stretches.at(-1);
      if (before && stretch!.end === left && before.layers.some((v) => layers.includes(v))) {
        stretch!.end = left + space[0];
      } else {
        stretch = { number: this.addNumber(), start: left, end: left + space[0] };
        stretches.push(stretch);
        [before, listed] = [null, -1];
      }
      const { number } = stretch!;
      const known: RailBox[] | undefined = before?.boxes;
      const own = rails[side].map(({ layer, box: inCell }): RailBox => {
        const rail: RailBox = { layer, box: put(inCell), number };
        // The same rails of cells side by side are one box.
        const longer = known?.find((other) => goesOn(other, rail));
        if (!longer) return rail;
        longer.box = [
          ...[Math.min(longer.box[0], rail.box[0]), Math.min(longer.box[1], rail.box[1])],
          ...[Math.max(longer.box[2], rail.box[2]), Math.max(longer.box[3], rail.box[3])],
        ] as Box;
        return longer;
      });
      for (const rail of own) if (!known?.includes(rail)) boxes.push(rail);
      before = { layers, boxes: own };
      for (const { layer, box } of besideRails[side]) boxes.push({ layer, box: put(box), number });

      // The other edge of the row can be in another tile.
      if (!startsHere(left, isTop ? bottom + space[1] : bottom)) continue;
      const cell = firsts[index] + i - starts[index];
      if (listed < 0) {
        listed = list.length;
        list.push(cell, cell, (rows.storedRow + index) * 2 + (isTop ? 1 : 0), number);
      }
      list[listed + RAIL.end] = cell + 1;
    }
    for (const rail of boxes) {
      rail.box = boxOfCopy(rail.box, place, 0);
      // Most of what is in cells can't touch anything outside.
      if (this.isNeeded(rail)) this.rails.push(rail);
    }
    return stretches;
  }

  /** Whether something in cells can touch what is outside of them, in this tile or in one beside it. */
  private isNeeded({ layer, box }: RailBox): boolean {
    if (this.job.rows.length > 1 || this.neighborsOf(layer).length > 0) return true;
    return this.sidesOf(box).includes(true);
  }

  /** Joins rails in one group of rows with those in others. Long rows can be cut into several. */
  private joinGroups(): void {
    const { rails } = this;
    const map = new BoxMap(Int32Array.from(rails.flatMap(({ box }) => box)));
    for (const { layer, box, number } of rails) {
      const near = this.conductors.neighbors.get(layer)!;
      map.find(grow(box), (index) => {
        const other = rails[index];
        if (other.number === number) return;
        const next = near.find((own) => own.layer === other.layer);
        if (next && touches(box, other.box, next.isBeside)) this.join(number, other.number);
      });
    }
  }

  /** Joins the rails of cells with what is outside of cells. */
  private joinRails(): void {
    const layers = [...new Set(this.rails.map(({ layer }) => layer))];
    const neighbors = new Map(layers.map((layer) => [layer, this.neighborsOf(layer)]));
    for (const { layer, box, number } of this.rails) {
      const rail: Shape = { number, box, pattern: null };
      for (const [other, isBeside] of neighbors.get(layer)!) {
        this.find(other, grow(box), (shape) => this.joinIfTouching(rail, shape, isBeside));
      }
    }
  }

  /** Whether a box in the tile, or close to it, reaches any side. */
  private isAtSide([x0, y0, x1, y1]: Box): boolean {
    const [column, row] = this.job.tile;
    const [left, bottom] = [column * TILE_SIZE, row * TILE_SIZE];
    return x0 <= left || y0 <= bottom || x1 >= left + TILE_SIZE || y1 >= bottom + TILE_SIZE;
  }

  /** Whether a box reaches each side of the tile. */
  private sidesOf([x0, y0, x1, y1]: Box): boolean[] {
    const [left, bottom] = this.job.tile.map((v) => v * TILE_SIZE);
    const [right, top] = [left + TILE_SIZE, bottom + TILE_SIZE];
    return [
      ...[x0 <= left && x1 >= left, y0 <= bottom && y1 >= bottom],
      ...[x0 <= right && x1 >= right, y0 <= top && y1 >= top],
    ];
  }

  /** Numbers the nets, and lists what has which. */
  private result(): TileNets {
    const numbers = new Map<number, number>();
    const shapeCounts: number[] = [];
    const netOf = (number: number) => {
      const root = this.rootOf(number);
      let net = numbers.get(root);
      if (net === undefined) {
        numbers.set(root, (net = shapeCounts.length));
        shapeCounts.push(0);
      }
      return net;
    };
    const sides: number[][][] = [[], [], [], []];
    const addToSides = (layer: number, box: Box, net: number) => {
      this.sidesOf(box).forEach((isReached, side) => {
        const across = 1 - (side % 2);
        if (isReached) sides[side].push([layer, box[across], box[across + 2], net]);
      });
    };
    const layers = this.job.layers.map((): LayerLabels => {
      return { wires: null, pieces: null, apart: new Map() };
    });
    const places = new Map(this.job.layers.map(({ grid }, i) => [grid.layer, i]));
    for (const own of this.lists) {
      const { layer, isWires, first, count } = own;
      const labels = new Uint32Array(count);
      const { apart } = layers[places.get(layer)!];
      layers[places.get(layer)!][isWires ? "wires" : "pieces"] = labels;
      this.find(own, this.all, ({ number, box, pattern }) => {
        const single = pattern ? countOf(box, pattern) : 1;
        const isReached = this.isAtSide(box);
        const own = this.apart.get(number);
        if (own === undefined) {
          const net = netOf(number);
          labels[number - first] = net;
          shapeCounts[net] += single;
          if (!isReached) return;
          for (let i = 0; i < single; i++) {
            addToSides(layer, pattern ? stretchOf(box, pattern, i, i) : box, net);
          }
          return;
        }
        const nets = Uint32Array.from({ length: single }, (_, i) => netOf(own + i));
        for (const net of nets) shapeCounts[net]++;
        if (isReached) {
          nets.forEach((net, i) => addToSides(layer, stretchOf(box, pattern!, i, i), net));
        }
        const isSame = nets.every((net) => net === nets[0]);
        labels[number - first] = isSame ? nets[0] : APART;
        if (!isSame) apart.set(number - first, nets);
      });
    }
    for (const { layer, box, number } of this.rails) addToSides(layer, box, netOf(number));
    for (const { list } of this.railLists) {
      for (let at = RAIL.number; at < list.length; at += RAIL.numbers) list[at] = netOf(list[at]);
    }
    return {
      ...{ layers, rails: this.railLists, shapeCounts: Uint32Array.from(shapeCounts) },
      sides: sides.map((stretches) => joinSides(stretches)),
    };
  }
}

/** Joins the rails on the same edge between two rows. Both lists go from left to right. */
function joinStretches(
  below: Stretch[],
  above: Stretch[],
  join: (a: number, b: number) => void,
): void {
  let next = 0;
  for (const { number, start, end } of below) {
    for (; next < above.length; next++) {
      const other = above[next];
      if (other.start >= end) break;
      if (other.end > start) join(number, other.number);
      // This one can also touch the next rail below.
      if (other.end > end) break;
    }
  }
}

/** Sorts what reaches a side of a tile, and joins stretches of the same net. */
function joinSides(stretches: number[][]): Int32Array {
  stretches.sort((a, b) => a[SIDE.layer] - b[SIDE.layer] || a[SIDE.from] - b[SIDE.from]);
  const joined: number[][] = [];
  for (const own of stretches) {
    const before = joined.at(-1);
    const goesOn =
      before?.[SIDE.layer] === own[SIDE.layer] &&
      before[SIDE.net] === own[SIDE.net] &&
      before[SIDE.to] >= own[SIDE.from];
    if (goesOn) before[SIDE.to] = Math.max(before[SIDE.to], own[SIDE.to]);
    else joined.push(own);
  }
  return Int32Array.from(joined.flat());
}

/** About how many tracks or rows to look at when searching the neighbors in a list for all of another one. */
function stepsFor(list: OpenList, { grid, lists, isWires }: OpenList): number {
  const { tracks } = grid.tracks ?? {};
  const isUpright = tracks?.direction === "vertical";
  const [size, pitch] =
    isWires && tracks
      ? [list.size[isUpright ? 0 : 1], tracks.period / tracks.offsets.length]
      : [list.size[1], 2 ** lists.bins[1]];
  return list.count * (2 + size / pitch);
}

/** The average length of some wires. */
function lengthOf(wires: Uint32Array): number {
  let sum = 0;
  for (let i = 0; i < wires.length; i += 2) {
    sum += (wires[i + 1] & WIRE_END) - (wires[i] & WIRE_START);
  }
  return sum / (wires.length / 2);
}

/** Whether two boxes of a rail touch and are as wide, so that they can be one. */
function goesOn(a: RailBox, b: RailBox): boolean {
  if (a.layer !== b.layer) return false;
  const [across, along] = a.box[1] === b.box[1] && a.box[3] === b.box[3] ? [1, 0] : [0, 1];
  return (
    a.box[across] === b.box[across] &&
    a.box[across + 2] === b.box[across + 2] &&
    a.box[along] <= b.box[along + 2] &&
    a.box[along + 2] >= b.box[along]
  );
}

export function grow([x0, y0, x1, y1]: Box): Box {
  return [x0 - 1, y0 - 1, x1 + 1, y1 + 1];
}
