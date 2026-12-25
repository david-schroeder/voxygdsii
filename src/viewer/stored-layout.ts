import type { Tech } from "@/pdk/tech";

import { mappedLayers, type CoverageMapper, type CoveragePlan, type StoredMap } from "./coverage";
import type { DesignPlan } from "./design.worker";
import type { Layout } from "./layout";
import { tilesIn, type LayerGrid, type TileArea } from "./loose-layers";
import type { LayerBatch } from "./pack-layer";
import { binsPerTile, type SortedShapes, type Sorter } from "./sorter";

/**
 * A layout that is sorted and ready to be drawn. It is in the page's memory, and the raytracer
 * copies what it needs to the GPU.
 */
export interface StoredLayout {
  layout: Layout;
  /** The first cell of each row, and all cells, as numbers like in `Layout.cells`. */
  rows: Uint32Array;
  cells: Uint32Array;
  /** Where the tiles of all layers are. They count row by row. */
  tiles: TileArea;
  /** As in `Layout.loose`. */
  loose: StoredLayer[];
  /** What the maps cover. Null if there are none. */
  maps: CoveragePlan | null;
  /** How long it took to sort it and to draw the maps, in ms. */
  sortTime: number;
}

/** What a layer has outside the cells. */
export interface StoredLayer {
  /** By the number of the tile. Those without any shapes are missing. */
  tiles: Map<number, SortedShapes<Uint32Array>>;
  /** How much of the layer is covered, for distant views. */
  map: StoredMap;
}

/** Sorts a layout that has nothing but cells. */
export async function storeCells(sorter: Sorter, layout: Layout): Promise<StoredLayout> {
  const start = performance.now();
  const { starts, placed } = await sorter.sortCells(layout);
  return {
    // The sorted ones replace them, so don't keep both.
    layout: { ...layout, cells: new Uint32Array() },
    ...{ rows: starts, cells: placed, loose: [], maps: null },
    tiles: { x: 0, y: 0, columns: 1, rows: 1 },
    sortTime: performance.now() - start,
  };
}

/** Sorts a design on the GPU while it is being read, one batch of tiles after the other. */
export class DesignSorter {
  private readonly tiles: TileArea;
  private readonly plan: CoveragePlan | null;
  private readonly layers = new Map<
    number,
    { tiles: StoredLayer["tiles"]; map: ReturnType<CoverageMapper["start"]> }
  >();
  /** The GPU sorts one batch at a time, because that takes several times the batch's memory. */
  private queue = Promise.resolve();
  private sortTime = 0;

  constructor(
    private readonly sorter: Sorter,
    private readonly mapper: CoverageMapper,
    { layers, extent, nmPerUnit }: DesignPlan,
    tech: Tech,
  ) {
    this.tiles = tilesIn(extent ?? [0, 0, 1, 1]);
    this.plan = extent && mapper.plan(layers, extent, { tech, nmPerUnit });
  }

  /** Sorts a batch and draws it on the map of its layer. */
  add(batch: LayerBatch): Promise<void> {
    this.queue = this.queue.then(() => this.sort(batch));
    return this.queue;
  }

  private async sort({ grid, batch }: LayerBatch): Promise<void> {
    const { sorter, mapper, layers, tiles, plan } = this;
    const start = performance.now();
    const sorted = await sorter.sortBatch(grid, batch);
    let layer = layers.get(grid.layer);
    if (!layer) layers.set(grid.layer, (layer = { tiles: new Map(), map: mapper.start(plan!) }));
    mapper.draw(layer.map, plan!, grid, sorted);
    sorted.free();
    for (let i = 0; i < batch.tiles.length / 2; i++) {
      const [x, y] = [batch.tiles[i * 2] - tiles.x, batch.tiles[i * 2 + 1] - tiles.y];
      layer.tiles.set(y * tiles.columns + x, cutTile(grid, sorted.inPage, i));
    }
    this.sortTime += performance.now() - start;
  }

  /** Takes the finished layout, once all batches have been added. */
  async finish(layout: Layout): Promise<StoredLayout> {
    await this.queue;
    const start = performance.now();
    const loose: StoredLayer[] = [];
    for (const { layer } of layout.loose) {
      const { tiles, map } = this.layers.get(layer)!;
      loose.push({ tiles, map: await this.mapper.finish(map, this.plan!) });
    }
    const cells = await storeCells(this.sorter, layout);
    return {
      ...{ ...cells, tiles: this.tiles, loose, maps: loose.length > 0 ? this.plan : null },
      sortTime: this.sortTime + performance.now() - start,
    };
  }
}

/** The lists of one tile of a batch. They aren't copied. */
function cutTile(
  grid: LayerGrid,
  { wires, boxes }: SortedShapes<Uint32Array>,
  tile: number,
): SortedShapes<Uint32Array> {
  const { bins, marks } = binsPerTile(grid);
  const cut = (
    lists: { marks: Uint32Array; starts: Uint32Array },
    shapes: Uint32Array,
    size: number,
  ) => {
    const starts = lists.starts.subarray(tile * size, (tile + 1) * size + 1);
    const [first, end] = [starts[0], starts[size]];
    if (first === end) return null;
    return {
      marks: lists.marks.subarray(tile * marks, (tile + 1) * marks),
      starts,
      shapes: shapes.subarray(first * 2, end * 2),
    };
  };
  const ownWires = wires && cut(wires, wires.wires, grid.tracks!.perTile);
  const ownBoxes = boxes && cut(boxes, boxes.pieces, bins);
  return {
    wires: ownWires && { marks: ownWires.marks, starts: ownWires.starts, wires: ownWires.shapes },
    boxes: ownBoxes && { marks: ownBoxes.marks, starts: ownBoxes.starts, pieces: ownBoxes.shapes },
  };
}

/** Which layers have a map while some are hidden, as indices into `Layout.loose`. */
export function visibleMaps({ layout, maps }: StoredLayout, hidden: ReadonlySet<number>): number[] {
  return maps ? mappedLayers(layout.loose, layout.library, maps.squareBits, hidden) : [];
}
