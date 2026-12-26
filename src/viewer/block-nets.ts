import type { CellNets } from "./cell-nets";
import { touches } from "./cell-nets";
import type { Box } from "./drawings";
import { Islands, type Island, type OuterBox } from "./islands";
import { boxInCopy, boxOfCopy } from "./macros";
import type { RowCells } from "./row-cells";
import type { TiledShapes } from "./tiled-shapes";

/** How many cells to look at in one step. */
const CELLS_PER_STEP = 100;
/** Rails have numbers from here on, and islands have lower ones. */
const FIRST_RAIL = 2 ** 25;
/** There are fewer islands and rails than this in the design and in every macro. */
export const MOST_PARTS = 2 ** 26;

/** Numbers per rail in a list of rails. */
export const RAIL = { first: 0, end: 1, place: 2, number: 3, numbers: 4 };

/** Islands and rails that are connected within a block. */
export interface Part {
  shapeCount: number;
  cellCount: number;
  islands: Island[];
}

/**
 * Finds what is connected within the design or a macro: islands of shapes, and the rails of standard cells
 * side by side. Both have numbers. Those that are connected have the same root, which is one of them.
 */
export class BlockNets {
  readonly islands: Islands;
  /**
   * Cells side by side whose rails touch, by group of rows, with RAIL.numbers for each. They have the
   * numbers of its cells in `StoredLayout.cells`, from the first to before the last. Then comes twice the
   * number of the row, and one more for the rail at the upper edge. Rows count through all groups. The
   * last one is the number of the rail.
   */
  readonly rails: number[][];
  private railCount = 0;
  /** The layers of the rails, and of what is connected to them inside of cells. */
  private readonly railLayers = new Set<number>();
  /** For each number that was joined with others one that is closer to the root. */
  private readonly parents = new Map<number, number>();

  constructor(
    shapes: TiledShapes,
    /** The rows in the block. */
    readonly groups: RowCells[],
    private readonly cells: CellNets,
  ) {
    this.islands = new Islands(shapes, cells.neighbors);
    this.rails = groups.map(() => []);
  }

  get cellCount(): number {
    return this.groups.reduce((sum, { group }) => sum + group.cellCount, 0);
  }

  rootOf(number: number): number {
    const { parents } = this;
    let root = number;
    for (;;) {
      const next = parents.get(root);
      if (next === undefined) break;
      const after = parents.get(next);
      if (after === undefined) return next;
      parents.set(root, after);
      root = after;
    }
    return root;
  }

  private join(a: number, b: number): void {
    const [from, to] = [this.rootOf(a), this.rootOf(b)];
    if (from !== to) this.parents.set(from, to);
  }

  /** Finds the rails of all rows, and what touches them. Tells how many cells it is done with. */
  *addRails(onAdded: (count: number) => void): Generator<void> {
    for (const [index, cells] of this.groups.entries()) {
      let below: number[] = [];
      for (let row = 0; row < cells.group.rowCount; row++) {
        const sides = [false, true].map((isTop) => this.railsIn(index, row, isTop));
        this.joinRows(index, below, sides[0]);
        below = sides[1];
        const [first, last] = cells.cellsIn(row);
        for (let cell = first; cell < last; cell += CELLS_PER_STEP) {
          const end = Math.min(cell + CELLS_PER_STEP, last);
          const boxes = this.boxesOfRails(index, row, cell, end, sides);
          for (const [island, rail] of yield* this.islands.touchingAny(boxes)) {
            this.join(island, rail);
          }
          onAdded(end - cell);
          yield;
        }
      }
    }
    if (this.groups.length > 1) yield* this.joinGroups();
  }

  /** The numbers of what has rails, with one for all that is connected. */
  rootsOfRails(): Set<number> {
    const roots = new Set<number>();
    for (let i = 0; i < this.railCount; i++) roots.add(this.rootOf(FIRST_RAIL + i));
    return roots;
  }

  /** What is connected, by its root. */
  parts(): Map<number, Part> {
    const parts = new Map<number, Part>();
    const partOf = (number: number) => {
      const root = this.rootOf(number);
      let part = parts.get(root);
      if (!part) parts.set(root, (part = { shapeCount: 0, cellCount: 0, islands: [] }));
      return part;
    };
    for (const [number, island] of this.islands.all.entries()) {
      if (number === 0) continue;
      const part = partOf(number);
      part.shapeCount += island.shapeCount;
      part.islands.push(island);
    }
    for (const rails of this.rails) {
      for (let at = 0; at < rails.length; at += RAIL.numbers) {
        partOf(rails[at + RAIL.number]).cellCount += rails[at + RAIL.end] - rails[at + RAIL.first];
      }
    }
    return parts;
  }

  /** Whether something on a layer can touch rails. */
  canTouchRails(layer: number): boolean {
    if (this.railLayers.size === 0) return false;
    return (this.cells.neighbors.get(layer) ?? []).some((other) =>
      this.railLayers.has(other.layer),
    );
  }

  /** Finds the rails that a box on a layer touches. It can leave out those of one group. */
  railsTouching(layer: number, box: Box, except = -1): Set<number> {
    const found = new Set<number>();
    if (!this.canTouchRails(layer)) return found;
    const neighbors = this.cells.neighbors.get(layer)!;
    this.eachRailIn(
      box,
      (rail, inCell) => {
        const next = neighbors.find((other) => other.layer === inCell.layer);
        if (next && touches(box, inCell.box, next.isBeside)) found.add(rail);
      },
      except,
    );
    return found;
  }

  /** Lists the rails in cells near a box, and what is connected to them there. */
  railsNear(box: Box): OuterBox[] {
    const boxes: OuterBox[] = [];
    this.eachRailIn(box, (node, own) => void boxes.push({ ...own, node }));
    return boxes;
  }

  private eachRailIn(
    [x0, y0, x1, y1]: Box,
    visit: (rail: number, own: { layer: number; box: Box }) => void,
    except = -1,
  ): void {
    for (const [index, cells] of this.groups.entries()) {
      if (index === except) continue;
      const near = boxInCopy([x0 - 1, y0 - 1, x1 + 1, y1 + 1], this.placeOf(cells), 0);
      cells.find(near, (cell, row) => this.eachRailOf(index, cell, row, visit));
    }
  }

  private eachRailOf(
    index: number,
    cell: number,
    row: number,
    visit: (rail: number, own: { layer: number; box: Box }) => void,
  ): void {
    const cells = this.groups[index];
    const kind = this.cells.of(cells.kindOf(cell));
    const place = this.placeIn(cells, cell, row);
    for (const isTop of [false, true]) {
      const own = isTop !== cells.isFlipped(cell) ? 1 : 0;
      if (kind.rails[own].length === 0) continue;
      const rail = this.railAt(index, cell, (cells.group.firstRow + row) * 2 + (isTop ? 1 : 0));
      if (rail === null) continue;
      for (const { layer, box } of [...kind.rails[own], ...kind.besideRails[own]]) {
        visit(rail, { layer, box: place(box) });
      }
    }
  }

  /** The number of the rail that a cell has at an edge. */
  private railAt(index: number, cell: number, place: number): number | null {
    const at = findRail(this.rails[index], cell, place);
    return at === null ? null : this.rails[index][at + RAIL.number];
  }

  private placeOf({ group }: RowCells): Int32Array {
    return Int32Array.from(group.place);
  }

  /** Like `RowCells.placeIn`, but from the corner of the block. */
  private placeIn(cells: RowCells, cell: number, row: number): (box: Box) => Box {
    const inRow = cells.placeIn(cell, row);
    const [x, y, orientation] = cells.group.place;
    if (orientation === 0) {
      return (box) => {
        const [x0, y0, x1, y1] = inRow(box);
        return [x0 + x, y0 + y, x1 + x, y1 + y];
      };
    }
    const place = this.placeOf(cells);
    return (box) => boxOfCopy(inRow(box), place, 0);
  }

  /** Finds the rails at one edge of a row. Returns where they are in the list. */
  private railsIn(index: number, row: number, isTop: boolean): number[] {
    const cells = this.groups[index];
    const rails = this.rails[index];
    const place = (cells.group.firstRow + row) * 2 + (isTop ? 1 : 0);
    const found: number[] = [];
    let before: { end: number; layers: number[] } | null = null;
    const [first, last] = cells.cellsIn(row);
    for (let cell = first; cell < last; cell++) {
      const kind = this.cells.of(cells.kindOf(cell));
      const own = kind.rails[isTop !== cells.isFlipped(cell) ? 1 : 0];
      if (own.length === 0) {
        before = null;
        continue;
      }
      const [start, , end] = cells.spaceOf(cell, row);
      const layers = own.filter(({ isAcross }) => isAcross).map(({ layer }) => layer);
      if (before?.end === start && before.layers.some((other) => layers.includes(other))) {
        rails[found.at(-1)! + RAIL.end] = cell + 1;
      } else {
        found.push(rails.length);
        rails.push(cell, cell + 1, place, FIRST_RAIL + this.railCount++);
      }
      before = { end, layers };
    }
    return found;
  }

  /** Joins rails that are on the same edge between two rows. Both lists go from left to right. */
  private joinRows(index: number, below: number[], above: number[]): void {
    const cells = this.groups[index];
    const rails = this.rails[index];
    const spanOf = (rail: number): [start: number, end: number] => [
      cells.spaceOf(rails[rail + RAIL.first], 0)[0],
      cells.spaceOf(rails[rail + RAIL.end] - 1, 0)[2],
    ];
    let next = 0;
    for (const lower of below) {
      const [start, end] = spanOf(lower);
      for (; next < above.length; next++) {
        const [otherStart, otherEnd] = spanOf(above[next]);
        if (otherStart >= end) break;
        if (otherEnd > start)
          this.join(rails[lower + RAIL.number], rails[above[next] + RAIL.number]);
        // This one can also touch the next rail below.
        if (otherEnd > end) break;
      }
    }
  }

  /** Joins rails that go on in another group, where long rows are cut. */
  private *joinGroups(): Generator<void> {
    for (const [index, cells] of this.groups.entries()) {
      for (let row = 0; row < cells.group.rowCount; row++) {
        const [first, end] = cells.cellsIn(row);
        if (first === end) continue;
        for (const cell of new Set([first, end - 1])) {
          this.eachRailOf(index, cell, row, (rail, { layer, box }) => {
            for (const other of this.railsTouching(layer, box, index)) this.join(rail, other);
          });
        }
        if (row % CELLS_PER_STEP === 0) yield;
      }
    }
  }

  /** Lists the rails in some cells of a row, and all that is connected to them there. */
  private boxesOfRails(
    index: number,
    row: number,
    first: number,
    end: number,
    sides: number[][],
  ): OuterBox[] {
    const cells = this.groups[index];
    const list = this.rails[index];
    const boxes: OuterBox[] = [];
    for (const [side, rails] of sides.entries()) {
      let next = 0;
      // The same rails of cells side by side are one box.
      let open: OuterBox[] = [];
      for (let cell = first; cell < end; cell++) {
        while (next < rails.length && list[rails[next] + RAIL.end] <= cell) next++;
        if (next === rails.length || list[rails[next] + RAIL.first] > cell) continue;
        const node = list[rails[next] + RAIL.number];
        const own = side === (cells.isFlipped(cell) ? 0 : 1) ? 1 : 0;
        const kind = this.cells.of(cells.kindOf(cell));
        const place = this.placeIn(cells, cell, row);
        const added: OuterBox[] = [];
        for (const { layer, box: inCell } of kind.rails[own]) {
          this.railLayers.add(layer);
          if (!this.islands.canTouch(layer)) continue;
          const box = place(inCell);
          const known = open.find((other) => goesOn(other, { layer, box, node }));
          if (known) {
            for (const axis of [0, 1]) known.box[axis] = Math.min(known.box[axis], box[axis]);
            for (const axis of [2, 3]) known.box[axis] = Math.max(known.box[axis], box[axis]);
            added.push(known);
          } else {
            const rail = { layer, box, node };
            boxes.push(rail);
            added.push(rail);
          }
        }
        open = added;
        for (const other of kind.besideRails[own]) {
          this.railLayers.add(other.layer);
          if (this.islands.canTouch(other.layer)) {
            boxes.push({ layer: other.layer, box: place(other.box), node });
          }
        }
      }
    }
    return boxes;
  }
}

/** Whether two boxes of a rail touch and are as wide, so that they can be one. */
function goesOn(a: OuterBox, b: OuterBox): boolean {
  if (a.node !== b.node || a.layer !== b.layer) return false;
  const [across, along] = a.box[1] === b.box[1] && a.box[3] === b.box[3] ? [1, 0] : [0, 1];
  return (
    a.box[across] === b.box[across] &&
    a.box[across + 2] === b.box[across + 2] &&
    a.box[along] <= b.box[along + 2] &&
    a.box[along + 2] >= b.box[along]
  );
}

/** Finds the rail with a cell at an edge, in a list that is sorted by both. Returns where it is. */
export function findRail(rails: ArrayLike<number>, cell: number, place: number): number | null {
  let [low, high] = [0, rails.length / RAIL.numbers];
  while (low < high) {
    const middle = (low + high) >> 1;
    const at = middle * RAIL.numbers;
    const isBefore =
      rails[at + RAIL.place] < place ||
      (rails[at + RAIL.place] === place && rails[at + RAIL.end] <= cell);
    if (isBefore) low = middle + 1;
    else high = middle;
  }
  const at = low * RAIL.numbers;
  if (at >= rails.length || rails[at + RAIL.place] !== place) return null;
  return rails[at + RAIL.first] <= cell ? at : null;
}
