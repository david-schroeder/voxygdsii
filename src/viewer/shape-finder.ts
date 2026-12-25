import { toRects } from "@/gds/rects";

import { rectsOn, type CellInfo } from "./cell-library";
import { turnBox, type Box } from "./drawings";
import { unpackCell, type Layout } from "./layout";
import { boxInCopy, boxOfCopy, CopyMap, unpackOrientation } from "./macros";
import { NameFinder, placeAround, type Place } from "./shape-names";
import type { StoredLayout } from "./stored-layout";
import { connected, contains, firstWhere, TiledShapes } from "./tiled-shapes";

export type Point = [x: number, y: number, z: number];

/** Where the user looks. In grid units, from the corner of the first site. */
export interface SightLine {
  origin: Point;
  direction: Point;
}

/** A shape, and what the file tells about it. Boxes count from the corner of the first site. */
export interface FoundShape {
  /** Index into `Tech.layers`. */
  layer: number;
  /** What it covers. They don't overlap. */
  boxes: Box[];
  /** The kind of standard cell that it is in. Null if it is outside of them. */
  cell: string | null;
  /** The kinds of repeated blocks that it is in, from the outermost. */
  blocks: string[];
  /** The name of the standard cell, or else of the innermost block. Null if it has none. */
  instance: string | null;
  /** Null if the file doesn't tell, which is always so in standard cells. */
  net: string | null;
}

/** What a shape belongs to: a standard cell, a copy of a macro, or else the design itself. */
interface Owner {
  /** The number of the cell in `StoredLayout.cells`, and its row. */
  cell?: { index: number; row: number };
  /** The number of the copy in `CopyMap`. */
  copy?: number;
}

interface Hit extends Owner {
  distance: number;
  layer: number;
  box: Box;
}

/** How far to follow a line at once, in grid units. It looks at everything around each part. */
const STRIDE = 4096;
/** Layers that are closer than this touch each other, in nm. */
const TOUCHING = 1e-3;

/** Finds the shapes of a layout in the page's memory. The GPU only has some of them. */
export class ShapeFinder {
  private readonly design: TiledShapes;
  private readonly macros: TiledShapes[];
  private readonly copies: CopyMap;
  private readonly names: NameFinder | null;
  /** The kinds of standard cells and their names, by index. */
  private readonly kinds: { info: CellInfo; name: string }[] = [];
  /** What each of them has on each layer, from the corner of its space. */
  private readonly inCells = new Map<number, Box[]>();
  private readonly site: { width: number; height: number };

  constructor(private readonly stored: StoredLayout) {
    const { layout, tiles, loose, macros } = stored;
    const { library, names } = layout;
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
    this.names = names && new NameFinder(names, library.tech);
    for (const [name, info] of library.cells) this.kinds[info.index] = { info, name };
    const { width, height } = library.tech.site;
    this.site = { width: width / library.nmPerUnit, height: height / library.nmPerUnit };
  }

  get layout(): Layout {
    return this.stored.layout;
  }

  /**
   * Finds the closest shape on a line. Like the raytracer, it looks through shapes that the line
   * starts in, and prefers those outside of standard cells.
   */
  findOn(line: SightLine, hidden: ReadonlySet<number>): FoundShape | null {
    const { tech, nmPerUnit } = this.stored.layout.library;
    const heightsOf = (layer: number) => {
      const { bottom, thickness } = tech.layers[layer];
      return [bottom / nmPerUnit, (bottom + thickness) / nmPerUnit];
    };
    const layers = [...this.stored.layout.layers]
      .filter((layer) => !hidden.has(layer))
      .sort((a, b) => heightsOf(a)[0] - heightsOf(b)[0]);
    if (line.direction[2] < 0) layers.reverse();
    let nearest: Hit | null = null;
    for (const layer of layers) {
      nearest = this.findOnLayer(line, layer, heightsOf(layer), nearest);
    }
    return nearest && this.describe(nearest);
  }

  /** Finds a hit on a layer that is closer than the one so far. */
  private findOnLayer(
    { origin, direction }: SightLine,
    layer: number,
    [bottom, top]: number[],
    before: Hit | null,
  ): Hit | null {
    const { layout } = this.stored;
    const { nmPerUnit } = layout.library;
    const [x0, y0, x1, y1] = [...layout.min.slice(0, 2), ...layout.max.slice(0, 2)].map(
      (nm) => nm / nmPerUnit,
    );
    const spanIn = ([x0, y0, x1, y1]: Box) =>
      clip({ origin, direction }, [x0, y0, bottom], [x1, y1, top]);
    const [near, far] = spanIn([x0, y0, x1, y1]);
    const stride = STRIDE / Math.hypot(direction[0], direction[1]);
    let nearest = before;
    for (let from = Math.max(near, 0); from <= far; from += stride) {
      if (nearest && nearest.distance <= from) break;
      const ends = [from, Math.min(from + stride, far)];
      const [xs, ys] = [0, 1].map((axis) => ends.map((t) => origin[axis] + t * direction[axis]));
      const around: Box = [
        ...[Math.floor(Math.min(...xs)) - 1, Math.floor(Math.min(...ys)) - 1],
        ...[Math.ceil(Math.max(...xs)) + 1, Math.ceil(Math.max(...ys)) + 1],
      ] as Box;
      this.find(layer, around, (box, owner) => {
        const [distance, end] = spanIn(box);
        if (distance > end || distance <= 0) return;
        const hit = { ...owner, distance, layer, box };
        const [x, y] = [0, 1].map((axis) => origin[axis] + distance * direction[axis]);
        if (!nearest || distance < nearest.distance) nearest = hit;
        // Neighbors often draw the same shape. It belongs to the one whose space it was hit in.
        else if (distance === nearest.distance && nearest.cell && this.isInCell(owner, x, y)) {
          nearest = hit;
        }
      });
    }
    return nearest;
  }

  /** Visits everything on a layer that overlaps a box, first what is outside of standard cells. */
  private find(layer: number, box: Box, visit: (box: Box, owner: Owner) => void): void {
    this.design.find(layer, box, (found) => visit(found, {}));
    for (const copy of this.copiesAt(box)) {
      const { macro, list, at } = this.copyOf(copy);
      this.macros[macro].find(layer, boxInCopy(box, list, at), (found) =>
        visit(boxOfCopy(found, list, at), { copy }),
      );
    }
    this.findCells(box, (index, row) => {
      for (const found of this.rectsOf(index, row, layer)) {
        if (overlaps(found, box)) visit(found, { cell: { index, row } });
      }
    });
  }

  private copiesAt(box: Box): Set<number> {
    const found = new Set<number>();
    if (this.copies.count > 0) this.copies.map.find(box, (copy) => void found.add(copy));
    return found;
  }

  /** The macro of a copy, and where it is in `Macro.copies`. */
  private copyOf(copy: number) {
    const macro = this.copies.macroOf[copy];
    const list = this.stored.layout.macros[macro].copies;
    return { macro, list, at: this.copies.placeOf[copy] };
  }

  /** Visits the standard cells whose shapes can reach into a box. */
  private findCells([x0, y0, x1, y1]: Box, visit: (index: number, row: number) => void): void {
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

  /** What a placed standard cell has on a layer. */
  private rectsOf(cell: number, row: number, layer: number): Box[] {
    const { index, flipX, flipY } = unpackCell(this.stored.cells[cell]);
    const { info } = this.kinds[index];
    const { library } = this.stored.layout;
    const key = index * library.tech.layers.length + layer;
    let rects = this.inCells.get(key);
    if (!rects) {
      rects = rectsOn(library, info, layer).map(({ x0, y0, x1, y1 }) => [x0, y0, x1, y1]);
      this.inCells.set(key, rects);
    }
    const [x, y] = this.spaceOf(cell, row);
    const [width, height] = info.space;
    return rects.map(([x0, y0, x1, y1]) => [
      ...[x + (flipX ? width - x1 : x0), y + (flipY ? height - y1 : y0)],
      ...[x + (flipX ? width - x0 : x1), y + (flipY ? height - y0 : y1)],
    ]) as Box[];
  }

  /** The space that a placed standard cell takes up in its row. */
  private spaceOf(cell: number, row: number): Box {
    const { site, index } = unpackCell(this.stored.cells[cell]);
    const [width, height] = this.kinds[index].info.space;
    const [x, y] = [site * this.site.width, row * this.site.height];
    return [x, y, x + width, y + height];
  }

  private isInCell({ cell }: Owner, x: number, y: number): boolean {
    return cell !== undefined && overlaps(this.spaceOf(cell.index, cell.row), [x, y, x, y]);
  }

  /** Puts the shape together that a box is a part of. It has to be outside of standard cells. */
  private wholeShape(layer: number, box: Box, copy: number | undefined): Box[] {
    if (copy === undefined) return this.design.wholeShape(layer, box);
    const { macro, list, at } = this.copyOf(copy);
    const whole = this.macros[macro].wholeShape(layer, boxInCopy(box, list, at));
    return whole.map((part) => boxOfCopy(part, list, at));
  }

  private describe({ layer, box, cell, copy }: Hit): FoundShape {
    if (cell) {
      const own = this.rectsOf(cell.index, cell.row, layer);
      const boxes = connected(box, (around, visit) =>
        own.filter((other) => overlaps(other, around)).forEach(visit),
      );
      const { name, place } = this.placeOfCell(cell.index, cell.row);
      return {
        ...{ layer, boxes: withoutOverlaps(boxes), cell: name },
        blocks: this.blocksAround(this.spaceOf(cell.index, cell.row)),
        instance: this.names?.instanceAt(name, place) ?? null,
        net: null,
      };
    }
    const boxes = this.wholeShape(layer, box, copy);
    let blocks: string[] = [];
    let instance: string | null = null;
    if (copy !== undefined) {
      const { macro, list, at } = this.copyOf(copy);
      const { name, corner } = this.stored.layout.macros[macro];
      blocks = this.blocksAround(this.boxOfCopyAt(copy));
      const orientation = unpackOrientation(list[at + 2]);
      const place = placeAround(orientation, corner, [list[at], list[at + 1]]);
      instance = this.names?.instanceAt(name, place) ?? null;
    }
    const net = this.netOf(layer, boxes);
    return { layer, boxes: withoutOverlaps(boxes), cell: null, blocks, instance, net };
  }

  /** The kind of a placed standard cell, and where its origin is. */
  private placeOfCell(cell: number, row: number): { name: string; place: Place } {
    const { index, flipX, flipY } = unpackCell(this.stored.cells[cell]);
    const { name, info } = this.kinds[index];
    // Half a turn flips both ways, and mirroring flips once more upside down.
    const orientation = { mirrored: flipX !== flipY, quarterTurns: flipX ? 2 : 0 };
    const [left, bottom] = info.corner;
    const space = [left, bottom, left + info.space[0], bottom + info.space[1]];
    const [x, y] = turnBox(orientation, space, 0);
    const [toX, toY] = this.spaceOf(cell, row);
    return { name, place: { ...orientation, x: toX - x, y: toY - y } };
  }

  private boxOfCopyAt(copy: number): Box {
    return [...this.copies.boxes.subarray(copy * 4, copy * 4 + 4)] as Box;
  }

  /** The macros around the middle of something, or that are as large as it is, from the outermost. */
  private blocksAround([x0, y0, x1, y1]: Box): string[] {
    const [x, y] = [Math.floor((x0 + x1) / 2), Math.floor((y0 + y1) / 2)];
    return [...this.copiesAt([x, y, x + 1, y + 1])]
      .map((copy) => ({ macro: this.copyOf(copy).macro, box: this.boxOfCopyAt(copy) }))
      .filter(({ box }) => box[2] - box[0] >= x1 - x0 && box[3] - box[1] >= y1 - y0)
      .sort((a, b) => areaOf(b.box) - areaOf(a.box))
      .map(({ macro }) => this.stored.layout.macros[macro].name);
  }

  /**
   * The net of a shape outside of standard cells. Files don't have names for vias, but for what
   * they connect.
   */
  private netOf(layer: number, boxes: Box[]): string | null {
    if (!this.names) return null;
    const own = this.names.netOf(layer, boxes);
    if (own !== null) return own;
    const { tech } = this.stored.layout.library;
    const { bottom, thickness } = tech.layers[layer];
    for (const other of this.stored.layout.layers) {
      const { bottom: low, thickness: height } = tech.layers[other];
      const gap = Math.max(low - bottom - thickness, bottom - low - height);
      if (Math.abs(gap) > TOUCHING) continue;
      const touching: { box: Box; copy: number | undefined }[] = [];
      for (const box of boxes) {
        this.find(other, box, (found, { cell, copy }) => {
          if (!cell) touching.push({ box: found, copy });
        });
      }
      const seen: Box[] = [];
      for (const { box, copy } of touching) {
        if (seen.some((known) => contains(known, box))) continue;
        const whole = this.wholeShape(other, box, copy);
        const net = this.names.netOf(other, whole);
        if (net !== null) return net;
        seen.push(...whole);
      }
    }
    return null;
  }
}

/** Where a line enters and leaves a box. It misses the box if the first is larger. */
function clip({ origin, direction }: SightLine, low: Point, high: Point): [number, number] {
  let [near, far] = [-Infinity, Infinity];
  for (let axis = 0; axis < 3; axis++) {
    const { [axis]: start } = origin;
    const { [axis]: step } = direction;
    if (step === 0) {
      if (start < low[axis] || start > high[axis]) return [Infinity, -Infinity];
      continue;
    }
    const [a, b] = [(low[axis] - start) / step, (high[axis] - start) / step];
    near = Math.max(near, Math.min(a, b));
    far = Math.min(far, Math.max(a, b));
  }
  return [near, far];
}

function overlaps(a: Box, b: Box): boolean {
  return a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1];
}

function areaOf([x0, y0, x1, y1]: Box): number {
  return (x1 - x0) * (y1 - y0);
}

function withoutOverlaps(boxes: Box[]): Box[] {
  if (boxes.length === 1) return boxes;
  const shapes = boxes.map(([x0, y0, x1, y1]) => [x0, y0, x1, y0, x1, y1, x0, y1]);
  return toRects({ shapes }).map(({ x0, y0, x1, y1 }) => [x0, y0, x1, y1]);
}
