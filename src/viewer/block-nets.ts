import { touches, type CellNets } from "./cell-nets";
import type { Box } from "./drawings";
import { Islands, type OuterBox } from "./islands";
import { TILE_SIZE, tilesIn, unionOf, type Extent, type TileArea } from "./loose-layers";
import { boxInCopy, boxOfCopy } from "./macros";
import type { RowCells } from "./row-cells";
import { grow, RAIL, SIDE, type RowsInTile, type TileJob, type TileNets } from "./tile-nets";
import { firstWhere, type TiledShapes, type TilePlace } from "./tiled-shapes";

/** There are fewer islands than this in the design and in every macro. */
export const MOST_ISLANDS = 2 ** 31;
/** How many of them, or of rails, to look at in one step. */
const PER_STEP = 200_000;

/**
 * Joins what is connected within the tiles of the design or of a macro. The islands of all tiles have numbers,
 * and rails of standard cells are a part of them. Those that are connected have the same root, which is one
 * of them.
 */
export class BlockNets {
  readonly islands: Islands;
  /** The rails of each group of rows, as in `TileNets.rails`, but with the numbers of islands. */
  rails: Uint32Array[];
  private readonly unsorted: Uint32Array[][];
  /** Where each group is, as in `Macro.copies`. */
  private readonly places: Int32Array[];
  /** The tiles with shapes or cells. */
  private readonly area: TileArea;
  private count = 0;
  /** For each island that isn't a root one more than the number of another that is closer to it. */
  private parents = new Uint32Array(1024);
  /** How many shapes and standard cells each island has. After `finish`, roots have those of all. */
  private shapeCounts = new Uint32Array(1024);
  private cellCounts = new Uint32Array(1024);
  /** What reaches the sides of tiles that wait for one next to them. */
  private readonly sides = new Map<string, { first: number; stretches: Int32Array }>();

  constructor(
    private readonly shapes: TiledShapes,
    /** The rows in the block. */
    readonly groups: RowCells[],
    private readonly cells: CellNets,
  ) {
    this.islands = new Islands(shapes, cells.neighbors);
    this.rails = groups.map(() => new Uint32Array());
    this.unsorted = groups.map(() => []);
    this.places = groups.map(({ group }) => Int32Array.from(group.place));
    const { x, y, columns, rows } = shapes.area;
    const corners = [x, y, x + columns, y + rows].map((v) => v * TILE_SIZE) as Extent;
    this.area = tilesIn(
      groups.reduce((extent, { group }, i) => {
        const [x0, y0, x1, y1] = boxOfCopy(group.extent, this.places[i], 0);
        return unionOf(extent, [x0, y0, x1, y1]);
      }, corners),
    );
  }

  /** About how long it takes to search all tiles, compared to others. */
  get cost(): number {
    const inRows = this.groups.reduce((sum, { group }) => sum + group.cellCount, 0);
    return inRows + this.shapes.countStored([...this.cells.neighbors.keys()]);
  }

  /** Lists what is in each tile, for `connectTile`. It returns null for tiles that have nothing. */
  *jobs(): Generator<TileJob | null> {
    const { x, y, columns, rows } = this.area;
    for (let row = y; row < y + rows; row++) {
      for (let column = x; column < x + columns; column++) {
        const tile: TilePlace = [column, row];
        const layers = this.cells.layers.flatMap((layer) => this.shapes.inTile(layer, tile) ?? []);
        const inRows = this.groups.flatMap(
          (cells, group) => rowsIn(cells, group, this.places[group], tile) ?? [],
        );
        yield layers.length + inRows.length > 0 ? { tile, layers, rows: inRows } : null;
      }
    }
  }

  /** Takes what is connected in a tile. */
  add({ tile, layers }: TileJob, nets: TileNets): void {
    const first = this.count;
    this.count += nets.shapeCounts.length;
    if (this.count > MOST_ISLANDS) throw new Error("The layout has too many nets.");
    while (this.parents.length < this.count) {
      this.parents = enlarge(this.parents);
      this.shapeCounts = enlarge(this.shapeCounts);
      this.cellCounts = enlarge(this.cellCounts);
    }
    this.shapeCounts.set(nets.shapeCounts, first);
    layers.forEach((own, i) => this.islands.add(own, nets.layers[i], first));
    for (const { group, list } of nets.rails) {
      for (let at = 0; at < list.length; at += RAIL.numbers) {
        list[at + RAIL.number] += first;
        this.cellCounts[list[at + RAIL.number]] += list[at + RAIL.end] - list[at + RAIL.first];
      }
      if (list.length > 0) this.unsorted[group].push(list);
    }
    for (const [side, stretches] of nets.sides.entries()) {
      if (stretches.length === 0) continue;
      const other = side % 2;
      const beyond: TilePlace = [...tile];
      beyond[other] += side < 2 ? -1 : 1;
      // Of two tiles, the first one waits.
      const key = `${side < 2 ? beyond : tile},${other}`;
      const waiting = this.sides.get(key);
      if (!waiting) this.sides.set(key, { first, stretches });
      else {
        this.sides.delete(key);
        this.joinSides(waiting, { first, stretches });
      }
    }
  }

  /** Joins what meets at the side between two tiles. */
  private joinSides(
    one: { first: number; stretches: Int32Array },
    other: { first: number; stretches: Int32Array },
  ): void {
    const byLayer = [one, other].map(({ stretches }) => {
      const ends = new Map<number, [first: number, end: number]>();
      for (let at = 0; at < stretches.length; at += SIDE.numbers) {
        const layer = stretches[at + SIDE.layer];
        ends.set(layer, [ends.get(layer)?.[0] ?? at, at + SIDE.numbers]);
      }
      return ends;
    });
    const [a, b] = [one.stretches, other.stretches];
    for (const [layer, [first, end]] of byLayer[0]) {
      for (const { layer: next, isBeside } of this.cells.neighbors.get(layer)!) {
        const range = byLayer[1].get(next);
        if (!isBeside || !range) continue;
        let start = range[0];
        for (let i = first; i < end; i += SIDE.numbers) {
          const [from, to] = [a[i + SIDE.from], a[i + SIDE.to]];
          while (start < range[1] && b[start + SIDE.to] <= from) start += SIDE.numbers;
          for (let k = start; k < range[1] && b[k + SIDE.from] < to; k += SIDE.numbers) {
            if (b[k + SIDE.to] <= from) continue;
            this.join(one.first + a[i + SIDE.net], other.first + b[k + SIDE.net]);
          }
        }
      }
    }
  }

  /** Has to be called once all tiles are there. */
  *finish(): Generator<void> {
    this.sides.clear();
    const { parents, shapeCounts, cellCounts } = this;
    for (let i = 0; i < this.count; i++) {
      const root = this.rootOf(i);
      if (root !== i) {
        parents[i] = root + 1;
        shapeCounts[root] += shapeCounts[i];
        cellCounts[root] += cellCounts[i];
      }
      if (i % PER_STEP === 0) yield;
    }
    for (const [i, { group }] of this.groups.entries()) {
      this.rails[i] = yield* this.sortRails(this.unsorted[i], group.firstRow, group.rowCount);
      this.unsorted[i] = [];
    }
  }

  /** Sorts rails by their edge and first cell, and joins those that go on in the next tile. */
  private *sortRails(
    lists: Uint32Array[],
    firstRow: number,
    rowCount: number,
  ): Generator<void, Uint32Array> {
    const starts = new Uint32Array(rowCount * 2 + 1);
    const edgeOf = (list: Uint32Array, at: number) => list[at + RAIL.place] - firstRow * 2;
    for (const list of lists) {
      for (let at = 0; at < list.length; at += RAIL.numbers) starts[edgeOf(list, at) + 1]++;
    }
    for (let edge = 0; edge < rowCount * 2; edge++) starts[edge + 1] += starts[edge];
    yield;
    const sorted = new Uint32Array(starts[rowCount * 2] * RAIL.numbers);
    const next = starts.slice();
    let steps = 0;
    for (const list of lists) {
      for (let at = 0; at < list.length; at += RAIL.numbers) {
        const edge = edgeOf(list, at);
        // Tiles come from left to right, so most rails are at their place already.
        let to = next[edge]++;
        for (; to > starts[edge]; to--) {
          const before = (to - 1) * RAIL.numbers;
          if (sorted[before + RAIL.first] < list[at + RAIL.first]) break;
          sorted.copyWithin(before + RAIL.numbers, before, before + RAIL.numbers);
        }
        for (let k = 0; k < RAIL.numbers; k++) sorted[to * RAIL.numbers + k] = list[at + k];
        sorted[to * RAIL.numbers + RAIL.number] = this.rootOf(list[at + RAIL.number]);
        if (++steps % PER_STEP === 0) yield;
      }
    }
    let end = 0;
    for (let at = 0; at < sorted.length; at += RAIL.numbers) {
      const before = end - RAIL.numbers;
      const goesOn =
        end > 0 &&
        sorted[before + RAIL.end] === sorted[at + RAIL.first] &&
        sorted[before + RAIL.place] === sorted[at + RAIL.place] &&
        sorted[before + RAIL.number] === sorted[at + RAIL.number];
      if (goesOn) sorted[before + RAIL.end] = sorted[at + RAIL.end];
      else {
        sorted.copyWithin(end, at, at + RAIL.numbers);
        end += RAIL.numbers;
      }
    }
    return sorted.slice(0, end);
  }

  rootOf(island: number): number {
    const { parents } = this;
    let root = island;
    for (;;) {
      const next = parents[root];
      if (next === 0) return root;
      const after = parents[next - 1];
      if (after === 0) return next - 1;
      parents[root] = after;
      root = after - 1;
    }
  }

  private join(a: number, b: number): void {
    const [from, to] = [this.rootOf(a), this.rootOf(b)];
    if (from !== to) this.parents[from] = to + 1;
  }

  /** The roots of everything that has rails. */
  rootsOfRails(): Set<number> {
    const roots = new Set<number>();
    for (const rails of this.rails) {
      for (let at = 0; at < rails.length; at += RAIL.numbers) roots.add(rails[at + RAIL.number]);
    }
    return roots;
  }

  /** How many shapes and standard cells are connected, given their root. */
  sizeOf(root: number): { shapeCount: number; cellCount: number } {
    return { shapeCount: this.shapeCounts[root], cellCount: this.cellCounts[root] };
  }

  /** Makes a list with a number for each island, from those of roots. All others have 0. */
  numbersOf(byRoot: Map<number, number>): Uint8Array {
    const numbers = new Uint8Array(this.count);
    for (const [root, number] of byRoot) numbers[root] = number;
    for (let i = 0; i < this.count; i++) numbers[i] = numbers[this.rootOf(i)];
    return numbers;
  }

  /** Whether something on a layer can touch rails. */
  canTouchRails(layer: number): boolean {
    if (this.groups.length === 0) return false;
    const { neighbors, railLayers } = this.cells;
    return (neighbors.get(layer) ?? []).some((other) => railLayers.has(other.layer));
  }

  /** Finds the rails that a box on a layer touches. */
  railsTouching(layer: number, box: Box): Set<number> {
    const found = new Set<number>();
    if (!this.canTouchRails(layer)) return found;
    const neighbors = this.cells.neighbors.get(layer)!;
    this.eachRailIn(box, (inCell) => {
      const next = neighbors.find((other) => other.layer === inCell.layer);
      if (next && touches(box, inCell.box, next.isBeside)) found.add(inCell.node);
    });
    return found;
  }

  /** Lists the rails in cells near a box, and what is connected to them there. */
  railsNear(box: Box): OuterBox[] {
    const boxes: OuterBox[] = [];
    this.eachRailIn(box, (own) => void boxes.push(own));
    return boxes;
  }

  private eachRailIn(box: Box, visit: (own: OuterBox) => void): void {
    for (const [index, cells] of this.groups.entries()) {
      const place = this.places[index];
      cells.find(boxInCopy(grow(box), place, 0), (cell, row) => {
        const kind = this.cells.of(cells.kindOf(cell));
        const inRow = cells.placeIn(cell, row);
        for (const isTop of [false, true]) {
          const side = isTop !== cells.isFlipped(cell) ? 1 : 0;
          if (kind.rails[side].length === 0) continue;
          const rails = this.rails[index];
          const at = findRail(rails, cell, (cells.group.firstRow + row) * 2 + (isTop ? 1 : 0));
          if (at === null) continue;
          for (const own of [...kind.rails[side], ...kind.besideRails[side]]) {
            const box = boxOfCopy(inRow(own.box), place, 0);
            visit({ layer: own.layer, box, node: rails[at + RAIL.number] });
          }
        }
      });
    }
  }
}

function enlarge(list: Uint32Array): Uint32Array<ArrayBuffer> {
  const larger = new Uint32Array(list.length * 2);
  larger.set(list);
  return larger;
}

/** Copies the cells that can have shapes in a tile. Returns null if there are none. */
function rowsIn(
  cells: RowCells,
  index: number,
  place: Int32Array,
  [column, row]: TilePlace,
): RowsInTile | null {
  const { group } = cells;
  const tile = [column, row, column + 1, row + 1].map((v) => v * TILE_SIZE) as Box;
  const box = boxInCopy(grow(tile), place, 0);
  const isNear = group.extent.every((v, side) =>
    side < 2 ? v < box[side + 2] : v > box[side - 2],
  );
  if (!isNear) return null;
  const found = cells.copyIn(box);
  if (!found) return null;
  return { group: index, place: group.place, storedRow: group.firstRow + found.row, ...found };
}

/** Finds the rail with a cell at an edge, in a list that is sorted by both. Returns where it is. */
export function findRail(rails: ArrayLike<number>, cell: number, place: number): number | null {
  const isBehind = (at: number) =>
    rails[at + RAIL.place] > place ||
    (rails[at + RAIL.place] === place && rails[at + RAIL.end] > cell);
  const count = rails.length / RAIL.numbers;
  const at = firstWhere(0, count, (i) => isBehind(i * RAIL.numbers)) * RAIL.numbers;
  if (at >= rails.length || rails[at + RAIL.place] !== place) return null;
  return rails[at + RAIL.first] <= cell ? at : null;
}
