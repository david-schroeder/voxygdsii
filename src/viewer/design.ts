import type { GdsFile, GdsPolygon } from "@/gds/parse";
import { toRects } from "@/gds/rects";
import { place, topCells, walk, type Placement } from "@/gds/walk";
import { tracksOf, type Tech, type Tracks } from "@/pdk/tech";

import { fitsRows, packCells } from "./cell-library";
import { LayoutBuilder, type Layout } from "./layout";

interface PlacedCell {
  name: string;
  /** The lower left corner of the cell's space. */
  x: number;
  y: number;
  flipX: boolean;
  flipY: boolean;
}

/**
 * Turns a placed and routed design into a layout. Standard cells are recognized by their
 * outline, which has to fit a row. Everything else becomes wires and vias, as far as it lies
 * on the tracks of its layer. The rest is counted in `skipped`.
 */
export function readDesign(gds: GdsFile, tech: Tech): Layout {
  const names = [...gds.cells.keys()].filter((name) => fitsRows(gds, tech, name));
  const library = packCells(gds, tech, names);
  const { cells } = library;
  const top = topCells(gds).sort((a, b) => sizeOf(gds, b) - sizeOf(gds, a))[0];
  if (top === undefined || cells.has(top)) throw new Error("The file has no placed cells");

  const builder = new LayoutBuilder(library);
  const layers = new Map(
    tech.layers.map((layer, index) => {
      const tracks = tracksOf(tech, layer);
      return [keyOf(...layer.gds), { index, tracks: tracks && toUnits(tracks, gds.nmPerUnit) }];
    }),
  );
  const placed: PlacedCell[] = [];

  walk(gds, top, {
    enter(name, placement) {
      const cell = cells.get(name);
      if (!cell) return true;
      const { mirrored, quarterTurns } = placement;
      if (quarterTurns % 2 === 1) {
        builder.skipped.cells++;
        return false;
      }
      const [left, bottom] = cell.corner;
      const [x0, y0] = place(placement, left, bottom);
      const [x1, y1] = place(placement, left + cell.space[0], bottom + cell.space[1]);
      // Half a turn flips both ways, and mirroring flips once more upside down.
      const flipX = quarterTurns === 2;
      placed.push({
        name,
        x: Math.min(x0, x1),
        y: Math.min(y0, y1),
        flipX,
        flipY: flipX !== mirrored,
      });
      return false;
    },
    polygon(polygon, placement) {
      const layer = layers.get(keyOf(polygon.layer, polygon.datatype));
      // Labels, outlines and other drawings that aren't part of the chip.
      if (!layer) return;
      const added = layer.tracks && addWire(builder, layer.index, layer.tracks, polygon, placement);
      if (!added) builder.skipShapes(layer.index, 1);
    },
    skip: (count) => builder.skipShapes(null, count),
  });

  const site = { x: tech.site.width / gds.nmPerUnit, y: tech.site.height / gds.nmPerUnit };
  const origin = { x: firstLine(placed, "x", site.x), y: firstLine(placed, "y", site.y) };
  for (const { name, x, y, flipX, flipY } of placed) {
    const column = nearInteger((x - origin.x) / site.x);
    const row = nearInteger((y - origin.y) / site.y);
    if (column === null || row === null) builder.skipped.cells++;
    else builder.addCell(cells.get(name)!, row, column, flipX, flipY);
  }
  return builder.finish(origin);
}

/** Adds a shape as a wire if it is a rectangle that lies on a track. */
function addWire(
  builder: LayoutBuilder,
  layer: number,
  tracks: Tracks,
  { points }: GdsPolygon,
  placement: Placement,
): boolean {
  const rect = rectangleOf(points);
  if (!rect) return false;
  const [x0, y0] = place(placement, rect[0], rect[1]);
  const [x1, y1] = place(placement, rect[2], rect[3]);
  const horizontal = tracks.direction === "horizontal";
  const [across0, across1, along0, along1] = horizontal ? [y0, y1, x0, x1] : [x0, x1, y0, y1];
  if (Math.abs(across1 - across0) !== tracks.width) return false;

  const { period, offsets } = tracks;
  const center = (across0 + across1) / 2;
  const repeat = Math.floor(center / period);
  const track = offsets.indexOf(center - repeat * period);
  if (track < 0) return false;
  const [start, end] = along0 < along1 ? [along0, along1] : [along1, along0];
  builder.addWire(layer, tracks, repeat * offsets.length + track, start, end);
  return true;
}

/** The corners of a rectangle, or null for other shapes. */
function rectangleOf(points: Int32Array): [x0: number, y0: number, x1: number, y1: number] | null {
  if (points.length === 8) {
    const [ax, ay, bx, by, cx, cy, dx, dy] = points;
    const isRectangle =
      (ay === by && bx === cx && cy === dy && dx === ax) ||
      (ax === bx && by === cy && cx === dx && dy === ay);
    if (isRectangle && ax !== cx && ay !== cy) return [ax, ay, cx, cy];
  }
  // Rectangles can have extra points on their edges.
  for (let i = 0; i < points.length; i += 2) {
    const j = (i + 2) % points.length;
    if (points[i] !== points[j] && points[i + 1] !== points[j + 1]) return null;
  }
  const rects = toRects({ shapes: [points] });
  if (rects.length !== 1) return null;
  const [{ x0, y0, x1, y1 }] = rects;
  return [x0, y0, x1, y1];
}

/** Lengths in a tech file are in nm, and those in a design in grid units. */
function toUnits(tracks: Tracks, nmPerUnit: number): Tracks {
  // Rounds off what is left of numbers like 0.25000000000000006.
  const convert = (nm: number) => Math.round((nm / nmPerUnit) * 1e6) / 1e6;
  return {
    direction: tracks.direction,
    width: convert(tracks.width),
    period: convert(tracks.period),
    offsets: tracks.offsets.map(convert),
  };
}

/** Finds the grid that most cells are on, and the first line of it that has a cell. */
function firstLine(placed: PlacedCell[], axis: "x" | "y", step: number): number {
  const counts = new Map<number, number>();
  const phaseOf = (cell: PlacedCell) => {
    const phase = cell[axis] - Math.floor(cell[axis] / step + 1e-6) * step;
    return Math.round(phase * 1e3) / 1e3;
  };
  for (const cell of placed) {
    const phase = phaseOf(cell);
    counts.set(phase, (counts.get(phase) ?? 0) + 1);
  }
  const [usual] = [...counts].sort((a, b) => b[1] - a[1])[0] ?? [0];
  let first = Infinity;
  for (const cell of placed) if (phaseOf(cell) === usual) first = Math.min(first, cell[axis]);
  return first;
}

function nearInteger(value: number): number | null {
  const nearest = Math.round(value);
  return nearest >= 0 && Math.abs(value - nearest) < 1e-6 ? nearest : null;
}

function sizeOf({ cells }: GdsFile, name: string): number {
  const { polygons, references } = cells.get(name)!;
  return polygons.length + references.length;
}

function keyOf(layer: number, datatype: number): number {
  return layer * 0x10000 + datatype;
}
