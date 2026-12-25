import { toRects } from "@/gds/rects";

import { CellNets } from "./cell-nets";
import { turnBox, type Box } from "./drawings";
import { findLargeNets, type NetMarks } from "./large-nets";
import type { Layout } from "./layout";
import { unpackOrientation } from "./macros";
import { NetFinder, type FoundNet } from "./net-finder";
import { overlaps, PlacedShapes, type Owner } from "./placed-shapes";
import { NameFinder, placeAround, type Place } from "./shape-names";
import type { StoredLayout } from "./stored-layout";
import { connected } from "./tiled-shapes";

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
  /** What it is connected to. Null if its layer doesn't conduct. */
  net: FoundNet | null;
}

interface Hit extends Owner {
  distance: number;
  layer: number;
  box: Box;
}

/** How far to follow a line at once, in grid units. It looks at everything around each part. */
const STRIDE = 4096;

/** Finds the shapes of a layout in the page's memory. The GPU only has some of them. */
export class ShapeFinder {
  private readonly shapes: PlacedShapes;
  private names: NameFinder | null = null;
  private readonly inCells: CellNets;
  private readonly nets: NetFinder;
  /** Where the shapes were found. */
  private readonly hits = new WeakMap<FoundShape, Hit>();

  constructor(stored: StoredLayout) {
    this.shapes = new PlacedShapes(stored);
    this.inCells = new CellNets(this.shapes);
    this.nets = new NetFinder(this.shapes, this.inCells);
    this.takeNames();
  }

  /** Has to be called when `Layout.names` comes later. */
  takeNames(): void {
    const { names, library } = this.layout;
    this.names = names && new NameFinder(names, library.tech);
    this.nets.names = this.names;
  }
  get layout(): Layout {
    return this.shapes.layout;
  }

  /**
   * Finds nets that are too large to be followed on a click, and writes their numbers into the shapes.
   * It can stop after every step, and go on later. Returns `CellLibrary.rectData` with marks on rails.
   */
  *findLargeNets(): Generator<void, Uint32Array<ArrayBuffer>> {
    this.nets.large = yield* findLargeNets(this.shapes, this.inCells, this.names);
    return this.inCells.markRails();
  }

  /** What rays need to know about a net from `FoundNet.number`. */
  marksOf(net: number): NetMarks | null {
    return this.nets.large?.marksOf(net) ?? null;
  }

  /** Describes a shape again, once names or large nets are known. */
  update(shape: FoundShape, isNew: "names" | "nets"): FoundShape {
    return this.describe(this.hits.get(shape)!, isNew === "nets" ? shape.net : null);
  }
  /**
   * Finds the closest shape on a line. Like the raytracer, it looks through shapes that the line
   * starts in, and prefers those outside of standard cells.
   */
  findOn(line: SightLine, hidden: ReadonlySet<number>): FoundShape | null {
    const { tech, nmPerUnit } = this.layout.library;
    const heightsOf = (layer: number) => {
      const { bottom, thickness } = tech.layers[layer];
      return [bottom / nmPerUnit, (bottom + thickness) / nmPerUnit];
    };
    const layers = [...this.layout.layers]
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
    const { layout } = this;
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
      this.shapes.find(layer, around, (box, owner) => {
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

  private isInCell({ cell }: Owner, x: number, y: number): boolean {
    return cell !== undefined && overlaps(this.shapes.spaceOf(cell.index, cell.row), [x, y, x, y]);
  }

  private describe(hit: Hit, netBefore: FoundNet | null = null): FoundShape {
    const shape = this.lookUp(hit, netBefore);
    this.hits.set(shape, hit);
    return shape;
  }

  private lookUp({ layer, box, cell, copy }: Hit, netBefore: FoundNet | null): FoundShape {
    if (cell) {
      const own = this.shapes.rectsOf(cell.index, cell.row, layer);
      const boxes = connected(box, (around, visit) =>
        own.filter((other) => overlaps(other, around)).forEach(visit),
      );
      const { name, place } = this.placeOfCell(cell.index, cell.row);
      return {
        ...{ layer, boxes: withoutOverlaps(boxes), cell: name },
        blocks: this.blocksAround(this.shapes.spaceOf(cell.index, cell.row)),
        instance: this.names?.instanceAt(name, place) ?? null,
        net: this.nets.find(layer, box, { cell }, netBefore),
      };
    }
    const boxes = this.shapes.wholeShape(layer, box, copy);
    let blocks: string[] = [];
    let instance: string | null = null;
    if (copy !== undefined) {
      const { macro, list, at } = this.shapes.copyOf(copy);
      const { name, corner } = this.layout.macros[macro];
      blocks = this.blocksAround(this.shapes.boxOfCopyAt(copy));
      const orientation = unpackOrientation(list[at + 2]);
      const place = placeAround(orientation, corner, [list[at], list[at + 1]]);
      instance = this.names?.instanceAt(name, place) ?? null;
    }
    const net = this.nets.find(layer, box, { copy }, netBefore);
    return { layer, boxes: withoutOverlaps(boxes), cell: null, blocks, instance, net };
  }

  /** The kind of a placed standard cell, and where its origin is. */
  private placeOfCell(cell: number, row: number): { name: string; place: Place } {
    const { index, flipX, flipY } = this.shapes.cellAt(cell);
    const { name, info } = this.shapes.kinds[index];
    // Half a turn flips both ways, and mirroring flips once more upside down.
    const orientation = { mirrored: flipX !== flipY, quarterTurns: flipX ? 2 : 0 };
    const [left, bottom] = info.corner;
    const space = [left, bottom, left + info.space[0], bottom + info.space[1]];
    const [x, y] = turnBox(orientation, space, 0);
    const [toX, toY] = this.shapes.spaceOf(cell, row);
    return { name, place: { ...orientation, x: toX - x, y: toY - y } };
  }

  /** The macros around the middle of something, or that are as large as it is, from the outermost. */
  private blocksAround([x0, y0, x1, y1]: Box): string[] {
    const [x, y] = [Math.floor((x0 + x1) / 2), Math.floor((y0 + y1) / 2)];
    return [...this.shapes.copiesAt([x, y, x + 1, y + 1])]
      .map((copy) => ({
        macro: this.shapes.copyOf(copy).macro,
        box: this.shapes.boxOfCopyAt(copy),
      }))
      .filter(({ box }) => box[2] - box[0] >= x1 - x0 && box[3] - box[1] >= y1 - y0)
      .sort((a, b) => areaOf(b.box) - areaOf(a.box))
      .map(({ macro }) => this.layout.macros[macro].name);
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

function areaOf([x0, y0, x1, y1]: Box): number {
  return (x1 - x0) * (y1 - y0);
}

function withoutOverlaps(boxes: Box[]): Box[] {
  if (boxes.length === 1) return boxes;
  const shapes = boxes.map(([x0, y0, x1, y1]) => [x0, y0, x1, y0, x1, y1, x0, y1]);
  return toRects({ shapes }).map(({ x0, y0, x1, y1 }) => [x0, y0, x1, y1]);
}
