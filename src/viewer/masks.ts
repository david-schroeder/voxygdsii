import { layerKey, type GdsFile } from "@/gds/parse";
import { RecordList } from "@/gds/record-list";
import { toRects } from "@/gds/rects";
import type { PlacedCell } from "@/gds/walk";
import type { LayerRule } from "@/pdk/tech";

import { outlinesOf } from "./cell-library";
import type { Mask } from "./clip-layer";
import { boundsOf, copiesOf, extentOfAll, turnBox, type Box, type Drawing } from "./drawings";

/** The most squares of a `ShapeMap`. Each takes a byte. */
const MOST_SQUARES = 1e6;
/** How wide its squares are at least, as a power of two. In ASAP7, this is about 1 µm. */
const LEAST_SQUARE_BITS = 12;

/**
 * Finds the masks of layers in a design. The shapes of all cells count, because blocks are often
 * drawn in several cells that only make sense together. Standard cells next to them count, too.
 */
export class MaskFinder {
  /** What standard cells draw, by their name and the key of the layer. */
  private readonly inCells = new Map<string, Map<number, Int32Array>>();

  /**
   * `near` has the shapes that need masks. Of the standard cells, only those next to them count. If
   * it is null, all do.
   */
  constructor(
    private readonly gds: GdsFile,
    private readonly loose: PlacedCell[],
    private readonly standardCells: PlacedCell[],
    private readonly near: ShapeMap | null,
  ) {}

  find({ gds: [layer, datatype], growX = 0 }: LayerRule): Mask {
    const key = layerKey(layer, datatype);
    const grow = Math.round(growX / this.gds.nmPerUnit);
    const drawings: Drawing[] = [];
    for (const { cell, places, ...orientation } of this.loose) {
      const shapes = cell?.shapes.get(key);
      if (!shapes) continue;
      const [rects, outlines] = [shapes.rects, shapes.outlines].map((list) => [...list.chunks()]);
      drawings.push({ rects, outlines, isFill: false, orientation, places });
    }
    for (const { name, places, ...orientation } of this.standardCells) {
      const rects = this.rectsOf(name, key);
      if (rects.length === 0) continue;
      const drawing = { rects: [rects], outlines: [], isFill: false, orientation };
      const [x0, y0, x1, y1] = boundsOf({ ...drawing, places: [] });
      const near = this.near?.placesNear(places, [x0 - grow, y0, x1 + grow, y1]) ?? places;
      if (near.length > 0) drawings.push({ ...drawing, places: near });
    }
    return { drawings, growX: grow };
  }

  private rectsOf(name: string, key: number): Int32Array {
    let layers = this.inCells.get(name);
    if (!layers) {
      layers = new Map();
      for (const [layer, shapes] of outlinesOf(this.gds, name) ?? []) {
        const rects = toRects({ shapes }).flatMap(({ x0, y0, x1, y1 }) => [x0, y0, x1, y1]);
        layers.set(layer, Int32Array.from(rects));
      }
      this.inCells.set(name, layers);
    }
    return layers.get(key) ?? new Int32Array();
  }
}

/** Tells roughly where some shapes are, on a grid of squares. */
export class ShapeMap {
  private readonly left: number;
  private readonly bottom: number;
  private readonly bits: number;
  private readonly columns: number;
  private readonly rows: number;
  private readonly squares: Uint8Array;

  constructor(drawings: Drawing[]) {
    const [x0, y0, x1, y1] = drawings.length > 0 ? extentOfAll(drawings) : [0, 0, 0, 0];
    const across = (length: number, bits: number) => Math.floor(length / 2 ** bits) + 1;
    let bits = LEAST_SQUARE_BITS;
    while (across(x1 - x0, bits) * across(y1 - y0, bits) > MOST_SQUARES) bits++;
    [this.left, this.bottom, this.bits] = [x0, y0, bits];
    [this.columns, this.rows] = [across(x1 - x0, bits), across(y1 - y0, bits)];
    this.squares = new Uint8Array(this.columns * this.rows);
    for (const drawing of drawings) this.add(drawing);
  }

  /** The places where a box may touch one of the shapes. */
  placesNear(places: Int32Array[], box: Box): Int32Array[] {
    const near = new RecordList();
    for (const list of places) {
      for (let i = 0; i < list.length; i += 2) {
        if (!this.isNear(box, list[i], list[i + 1])) continue;
        const at = near.reserve(2);
        near.current[at] = list[i];
        near.current[at + 1] = list[i + 1];
      }
    }
    return [...near.chunks()];
  }

  /** Whether a box may touch one of the shapes if it is at a place. */
  isNear(box: Box, x: number, y: number): boolean {
    return this.visit(box, x, y, false);
  }

  private add(drawing: Drawing): void {
    const { rects, outlines, orientation, places } = drawing;
    const boxes: Box[] = [];
    // What a cell with many places draws is close together.
    if (copiesOf(drawing) > 1) boxes.push(boundsOf(drawing));
    else {
      for (const chunk of rects) {
        for (let i = 0; i < chunk.length; i += 4) boxes.push(turnBox(orientation, chunk, i));
      }
      if (outlines.length > 0) boxes.push(boundsOf({ ...drawing, rects: [] }));
    }
    for (const list of places) {
      for (let i = 0; i < list.length; i += 2) {
        for (const box of boxes) this.visit(box, list[i], list[i + 1], true);
      }
    }
  }

  /** Marks the squares that a box touches at a place, or finds out if any of them is marked. */
  private visit(box: Box, x: number, y: number, isMarking: boolean): boolean {
    const { left, bottom, bits, columns, rows, squares } = this;
    // Large designs do this for many millions of places. Shifting is much faster than dividing.
    const firstColumn = Math.max((box[0] + x - left) >> bits, 0);
    const lastColumn = Math.min((box[2] + x - left) >> bits, columns - 1);
    const firstRow = Math.max((box[1] + y - bottom) >> bits, 0);
    const lastRow = Math.min((box[3] + y - bottom) >> bits, rows - 1);
    for (let row = firstRow; row <= lastRow; row++) {
      for (let column = firstColumn; column <= lastColumn; column++) {
        if (isMarking) squares[row * columns + column] = 1;
        else if (squares[row * columns + column] === 1) return true;
      }
    }
    return false;
  }
}
