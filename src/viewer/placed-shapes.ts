import type { Orientation } from "@/gds/parse";
import { combine } from "@/gds/walk";

import { rectsOn, type CellInfo } from "./cell-library";
import { turnBox, type Box } from "./drawings";
import { FlatCells } from "./flat-cells";
import type { Layout } from "./layout";
import {
  boxInCopy,
  boxOfCopy,
  COPY_NUMBERS,
  copyMapOf,
  unpackOrientation,
  type CopyMap,
} from "./macros";
import { RowCells } from "./row-cells";
import { GroupMap, PLACED_NUMBERS } from "./rows";
import type { StoredLayout } from "./stored-layout";
import { firstWhere, TiledShapes } from "./tiled-shapes";

/**
 * The number of a standard cell, and its row in its group. All places of a macro have cells with numbers of
 * their own, though they are only stored once. Those that are off the rows have higher numbers, and OFF_ROWS
 * as their row.
 */
export interface PlacedCellId {
  index: number;
  row: number;
}
export const OFF_ROWS = -1;

/** Where a standard cell in rows is stored. */
export interface StoredCell {
  cells: RowCells;
  /** Its number in `StoredLayout.cells`. */
  index: number;
  /** Where its group is in `Layout.placedGroups`. */
  at: number;
  /** The copy that it is in, or -1 for the design itself. */
  copy: number;
}

/** What a shape belongs to: a standard cell, a copy of a macro, or else the design itself. */
export interface Owner {
  cell?: PlacedCellId;
  /** The number of the copy in `CopyMap`. */
  copy?: number;
}

/** Also gets the number that the shape has for its net, see `NET_SHIFT`. It is 0 in cells. */
type VisitPlaced = (box: Box, owner: Owner, net: number) => void;

/**
 * Finds all shapes of a layout by where they are, in the page's memory. Boxes count from the corner of
 * the first site.
 */
export class PlacedShapes {
  /** What the design has outside of macros, and what is in each macro, from its own corner. */
  readonly design: TiledShapes;
  readonly macros: TiledShapes[];
  readonly copies: CopyMap;
  /** The kinds of standard cells and their names, by index. */
  readonly kinds: { info: CellInfo; name: string }[] = [];
  /** What each of them has on each layer, from the corner of its space. */
  private readonly inCells = new Map<number, Box[]>();
  /** The standard cells in rows, by group. */
  readonly rows: RowCells[];
  private readonly groupMap: GroupMap;
  /** The number of the first cell in each placed group. One more at the end has the number of all. */
  private readonly cellStarts: Float64Array;
  /** The standard cells that are off the rows, in the design and in each macro. */
  private readonly flat: FlatCells[];
  /** The number of the first of these in the design, and then in each copy in `CopyMap`. */
  private readonly flatStarts: number[];
  constructor(readonly stored: StoredLayout) {
    const { layout, tiles, loose, macros } = stored;
    const { library } = layout;
    this.design = new TiledShapes(
      tiles,
      loose.map(({ tiles }, i) => ({ grid: layout.loose[i], tiles })),
    );
    this.macros = macros.map(({ tiles, layers }, macro) => {
      const placeOf = new Map(layout.loose.map(({ layer }, i) => [layer, i]));
      const own = layout.macros[macro].layers;
      return new TiledShapes(
        tiles,
        own.map((grid) => ({ grid, tiles: layers[placeOf.get(grid.layer)!] })),
      );
    });
    this.copies = copyMapOf(layout.macros);
    for (const [name, info] of library.cells) this.kinds[info.index] = { info, name };
    const { groups, placedGroups } = layout;
    this.rows = groups.map((group) => new RowCells(stored, this.kinds, group));
    this.groupMap = new GroupMap(groups, placedGroups);
    this.cellStarts = new Float64Array(placedGroups.length / PLACED_NUMBERS + 1);
    for (let i = 0; i + 1 < this.cellStarts.length; i++) {
      const group = groups[placedGroups[i * PLACED_NUMBERS + COPY_NUMBERS]];
      this.cellStarts[i + 1] = this.cellStarts[i] + group.cellCount;
    }
    this.flat = [layout, ...layout.macros].map(
      ({ flatCells }) => new FlatCells(flatCells, this.kinds),
    );
    const inRows = this.cellStarts.at(-1)!;
    this.flatStarts = [inRows, inRows + this.flat[0].count];
    for (const macro of this.copies.macroOf) {
      this.flatStarts.push(this.flatStarts.at(-1)! + this.flat[macro + 1].count);
    }
  }

  get layout(): Layout {
    return this.stored.layout;
  }

  /** Visits everything on a layer that overlaps a box, first what is outside of standard cells. */
  find(layer: number, box: Box, visit: VisitPlaced): void {
    this.findOutside(layer, box, visit);
    this.findInCells(layer, box, visit);
  }

  /**
   * The same with nothing but standard cells. Those that are off the rows only come if asked for, because
   * their shapes are also among those outside of cells.
   */
  findInCells(layer: number, box: Box, visit: VisitPlaced, isOffRows = false): void {
    const visitCell = (index: number, row: number) => {
      for (const found of this.rectsOf(index, row, layer)) {
        if (overlaps(found, box)) visit(found, { cell: { index, row } }, 0);
      }
    };
    this.findCells(box, visitCell);
    if (isOffRows) this.findFlatCells(box, (index) => visitCell(index, OFF_ROWS));
  }

  /** The same without standard cells, except for those that are off the rows. */
  findOutside(layer: number, box: Box, visit: VisitPlaced): void {
    this.design.find(layer, box, (found, net) => visit(found, {}, net));
    for (const copy of this.copiesAt(box)) {
      const { macro, list, at } = this.copyOf(copy);
      this.macros[macro].find(layer, boxInCopy(box, list, at), (found, net) =>
        visit(boxOfCopy(found, list, at), { copy }, net),
      );
    }
  }

  /** The copies of macros that overlap a box. */
  copiesAt(box: Box): Set<number> {
    const found = new Set<number>();
    if (this.copies.count > 0) this.copies.map.find(box, (copy) => void found.add(copy));
    return found;
  }

  /** The macro of a copy, and where it is in `Macro.copies`. */
  copyOf(copy: number) {
    const macro = this.copies.macroOf[copy];
    const list = this.stored.layout.macros[macro].copies;
    return { macro, list, at: this.copies.placeOf[copy] };
  }

  /** Visits the standard cells off the rows whose shapes can reach into a box. */
  findFlatCells(box: Box, visit: (index: number) => void): void {
    const { overhang } = this.layout.library;
    const margin = Math.ceil(Math.max(overhang.x, overhang.y));
    const found = new Set<number>();
    const search = (block: number, start: number, own: Box) =>
      this.flat[block].find(own, margin, (index) => void found.add(start + index));
    search(0, this.flatStarts[0], box);
    if (this.flatStarts.at(-1)! > this.flatStarts[1]) {
      for (const copy of this.copiesAt(box)) {
        const start = this.flatStarts[copy + 1];
        if (start < this.flatStarts[copy + 2]) {
          search(this.copies.macroOf[copy] + 1, start, this.toCopy(copy, box));
        }
      }
    }
    found.forEach(visit);
  }

  /** Which cell a number stands for if it is off the rows. The copy is -1 for the design itself. */
  private flatCell(cell: number): { own: FlatCells; index: number; copy: number } {
    const { flatStarts } = this;
    const next = firstWhere(0, flatStarts.length, (i) => flatStarts[i] > cell);
    const copy = next - 2;
    const block = copy < 0 ? 0 : this.copies.macroOf[copy] + 1;
    return { own: this.flat[block], index: cell - flatStarts[next - 1], copy };
  }

  /** Visits the standard cells in rows whose shapes can reach into a box. */
  findCells(box: Box, visit: (index: number, row: number) => void): void {
    const { placedGroups } = this.layout;
    const found = new Set<number>();
    this.groupMap.map.find(box, (place) => void found.add(place));
    for (const place of found) {
      const at = place * PLACED_NUMBERS;
      const cells = this.rows[placedGroups[at + COPY_NUMBERS]];
      const start = this.cellStarts[place] - cells.first;
      cells.find(boxInCopy(box, placedGroups, at), (index, row) => visit(start + index, row));
    }
  }

  /** Whether a standard cell is in a row. */
  isInRow(cell: number): boolean {
    return cell < this.flatStarts[0];
  }

  /** Where a standard cell in a row is stored. */
  storedCell(cell: number): StoredCell {
    const { cellStarts } = this;
    const { placedGroups } = this.layout;
    const place = firstWhere(0, cellStarts.length, (i) => cellStarts[i] > cell) - 1;
    const at = place * PLACED_NUMBERS;
    const cells = this.rows[placedGroups[at + COPY_NUMBERS]];
    const index = cells.first + cell - cellStarts[place];
    return { cells, index, at, copy: placedGroups[at + COPY_NUMBERS + 1] };
  }

  /** The index of a placed standard cell into `kinds`. */
  kindOf(cell: number): number {
    if (this.isInRow(cell)) {
      const { cells, index } = this.storedCell(cell);
      return cells.kindOf(index);
    }
    const { own, index } = this.flatCell(cell);
    return own.at(index).kind;
  }

  /** How a placed standard cell is turned. */
  orientationOf(cell: number): Orientation {
    if (this.isInRow(cell)) {
      const { cells, index, at } = this.storedCell(cell);
      const outer = unpackOrientation(this.layout.placedGroups[at + 2]);
      return combine(outer, cells.orientationOf(index));
    }
    const { own, index, copy } = this.flatCell(cell);
    const { orientation } = own.at(index);
    if (copy < 0) return orientation;
    const { list, at } = this.copyOf(copy);
    return combine(unpackOrientation(list[at + 2]), orientation);
  }

  /** What a kind of standard cell has on a layer, from the corner of its space. */
  rectsIn(kind: number, layer: number): Box[] {
    const { library } = this.stored.layout;
    const key = kind * library.tech.layers.length + layer;
    let rects = this.inCells.get(key);
    if (!rects) {
      const { info } = this.kinds[kind];
      rects = rectsOn(library, info, layer).map(({ x0, y0, x1, y1 }) => [x0, y0, x1, y1]);
      this.inCells.set(key, rects);
    }
    return rects;
  }

  /** What a placed standard cell has on a layer. */
  rectsOf(cell: number, row: number, layer: number): Box[] {
    const rects = this.rectsIn(this.kindOf(cell), layer);
    return rects.length > 0 ? rects.map(this.placeIn(cell, row)) : rects;
  }

  /** Returns a function that turns boxes in a standard cell into those where it is placed. */
  placeIn(cell: number, row: number): (box: Box) => Box {
    if (row !== OFF_ROWS) {
      const { cells, index, at } = this.storedCell(cell);
      const inRow = cells.placeIn(index, row);
      const { placedGroups } = this.layout;
      return (box) => boxOfCopy(inRow(box), placedGroups, at);
    }
    const orientation = this.orientationOf(cell);
    const [left, bottom] = this.spaceOf(cell, row);
    const [x, y] = turnBox(orientation, [0, 0, ...this.kinds[this.kindOf(cell)].info.space], 0);
    return (box) => {
      const [x0, y0, x1, y1] = turnBox(orientation, box, 0);
      return [x0 + left - x, y0 + bottom - y, x1 + left - x, y1 + bottom - y];
    };
  }

  /** The space that a placed standard cell takes up. */
  spaceOf(cell: number, row: number): Box {
    if (row !== OFF_ROWS) {
      const { cells, index, at } = this.storedCell(cell);
      return boxOfCopy(cells.spaceOf(index, row), this.layout.placedGroups, at);
    }
    const { own, index, copy } = this.flatCell(cell);
    return this.fromCopy(copy, own.spaceOf(index));
  }

  /** Makes a box as large as it was before it was cut. It has to be outside of standard cells. */
  join(layer: number, box: Box, copy: number | undefined): Box {
    if (copy === undefined) return this.design.join(layer, box);
    const { macro, list, at } = this.copyOf(copy);
    return boxOfCopy(this.macros[macro].join(layer, boxInCopy(box, list, at)), list, at);
  }

  /** Puts the shape together that a box is a part of. It has to be outside of standard cells. */
  wholeShape(layer: number, box: Box, copy: number | undefined): Box[] {
    if (copy === undefined) return this.design.wholeShape(layer, box);
    const { macro, list, at } = this.copyOf(copy);
    const whole = this.macros[macro].wholeShape(layer, boxInCopy(box, list, at));
    return whole.map((part) => boxOfCopy(part, list, at));
  }

  /** Turns a box in the design into what a copy sees, from the corner of its macro. */
  toCopy(copy: number, box: Box): Box {
    if (copy < 0) return box;
    const { list, at } = this.copyOf(copy);
    return boxInCopy(box, list, at);
  }

  /** The reverse of `toCopy`. For both, -1 is the design itself. */
  fromCopy(copy: number, box: Box): Box {
    if (copy < 0) return box;
    const { list, at } = this.copyOf(copy);
    return boxOfCopy(box, list, at);
  }

  boxOfCopyAt(copy: number): Box {
    return [...this.copies.boxes.subarray(copy * 4, copy * 4 + 4)] as Box;
  }
}

export function overlaps(a: Box, b: Box): boolean {
  return a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1];
}
