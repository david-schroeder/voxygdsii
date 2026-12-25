import { rectsOn, type CellInfo } from "./cell-library";
import type { Box } from "./drawings";
import { unpackCell, type Layout } from "./layout";
import { boxInCopy, boxOfCopy, CopyMap } from "./macros";
import type { StoredLayout } from "./stored-layout";
import { firstWhere, TiledShapes } from "./tiled-shapes";

/** What a shape belongs to: a standard cell, a copy of a macro, or else the design itself. */
export interface Owner {
  /** The number of the cell in `StoredLayout.cells`, and its row. */
  cell?: { index: number; row: number };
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
  private readonly site: { width: number; height: number };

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
    this.copies = new CopyMap(layout.macros);
    for (const [name, info] of library.cells) this.kinds[info.index] = { info, name };
    const { width, height } = library.tech.site;
    this.site = { width: width / library.nmPerUnit, height: height / library.nmPerUnit };
  }

  get layout(): Layout {
    return this.stored.layout;
  }

  /** Visits everything on a layer that overlaps a box, first what is outside of standard cells. */
  find(layer: number, box: Box, visit: VisitPlaced): void {
    this.findOutside(layer, box, visit);
    this.findInCells(layer, box, visit);
  }

  /** The same with nothing but standard cells. */
  findInCells(layer: number, box: Box, visit: VisitPlaced): void {
    this.findCells(box, (index, row) => {
      for (const found of this.rectsOf(index, row, layer)) {
        if (overlaps(found, box)) visit(found, { cell: { index, row } }, 0);
      }
    });
  }

  /** The same without standard cells. */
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

  /** Visits the standard cells whose shapes can reach into a box. */
  findCells([x0, y0, x1, y1]: Box, visit: (index: number, row: number) => void): void {
    const { rows, cells, layout } = this.stored;
    const { overhang } = layout.library;
    const { width, height } = this.site;
    const startOf = (index: number) => unpackCell(cells[index]).site * width;
    const last = Math.min(Math.floor((y1 + overhang.y) / height), layout.rowCount - 1);
    for (let row = Math.max(Math.floor((y0 - overhang.y) / height), 0); row <= last; row++) {
      const [first, end] = [rows[row], rows[row + 1]];
      // Cells don't overlap, so of those that start before the box, only the last can reach into it.
      const next = firstWhere(first, end, (index) => startOf(index) > x0 - overhang.x);
      for (let i = Math.max(next - 1, first); i < end && startOf(i) < x1 + overhang.x; i++) {
        visit(i, row);
      }
    }
  }

  /** The kind of a placed standard cell, and how it is turned. */
  cellAt(cell: number) {
    return unpackCell(this.stored.cells[cell]);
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
    const rects = this.rectsIn(this.cellAt(cell).index, layer);
    return rects.length > 0 ? rects.map(this.placeIn(cell, row)) : rects;
  }

  /** Returns a function that turns boxes in a standard cell into those where it is placed. */
  placeIn(cell: number, row: number): (box: Box) => Box {
    const { index, flipX, flipY } = this.cellAt(cell);
    const [x, y] = this.spaceOf(cell, row);
    const [width, height] = this.kinds[index].info.space;
    return ([x0, y0, x1, y1]) =>
      [
        ...[x + (flipX ? width - x1 : x0), y + (flipY ? height - y1 : y0)],
        ...([x + (flipX ? width - x0 : x1), y + (flipY ? height - y0 : y1)] as [number, number]),
      ] as Box;
  }

  /** The space that a placed standard cell takes up in its row. */
  spaceOf(cell: number, row: number): Box {
    const { site, index } = this.cellAt(cell);
    const [width, height] = this.kinds[index].info.space;
    const [x, y] = [site * this.site.width, row * this.site.height];
    return [x, y, x + width, y + height];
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
