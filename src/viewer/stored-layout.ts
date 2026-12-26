import type { Tech } from "@/pdk/tech";

import { mappedLayers, type CoverageMapper, type CoveragePlan, type StoredMap } from "./coverage";
import type { DesignPlan } from "./design.worker";
import type { Layout } from "./layout";
import {
  tilesIn,
  type LayerGrid,
  type LooseLayer,
  type ShapeBatch,
  type TileArea,
} from "./loose-layers";
import type { MacroStamps } from "./macro-stamps";
import type { LayerBatch } from "./pack-layer";
import {
  binsPerTile,
  type SortedBatch,
  type SortedBoxes,
  type SortedShapes,
  type SortedWires,
  type Sorter,
} from "./sorter";

/**
 * A layout that is sorted and ready to be drawn. It is in the page's memory, and the raytracer
 * copies what it needs to the GPU.
 */
export interface StoredLayout {
  layout: Layout;
  /**
   * The first cell of each row, and all cells, as numbers like in `Layout.cells`. Those of all groups of rows
   * follow each other.
   */
  rows: Uint32Array;
  cells: Uint32Array;
  /** Where the tiles of all layers are. They count row by row. */
  tiles: TileArea;
  /** As in `Layout.loose`. */
  loose: StoredLayer[];
  /** As in `Layout.macros`. */
  macros: StoredMacro[];
  /** What the maps cover. Null if there are none. */
  maps: CoveragePlan | null;
  /** How long it took to sort it and to draw the maps, in ms. */
  sortTime: number;
}

/** What a layer has in each tile, by the number of the tile. Those without any shapes are missing. */
export type StoredTiles = Map<number, StoredTile>;

export interface StoredTile {
  /** How wide its bins are, as in `LayerGrid`. It can be different in each tile. */
  binBits: number;
  /** `origin` is where its tracks begin, as in `TileTracks`. It can be another one in each tile. */
  wires: (SortedWires<Uint32Array> & { origin: number }) | null;
  boxes: SortedBoxes<Uint32Array> | null;
}

/** What a macro has. All of its copies share it. */
export interface StoredMacro {
  /** Its own tiles, which start at its corner. */
  tiles: TileArea;
  /** As in `Layout.loose`, also if it has nothing on a layer. */
  layers: StoredTiles[];
}

/** What a layer has outside the cells. */
export interface StoredLayer {
  /** Without what is in macros. */
  tiles: StoredTiles;
  /** How much of the layer is covered, for distant views. This includes macros. */
  map: StoredMap;
}

/** Sorts a layout that has nothing but cells. */
export async function storeCells(sorter: Sorter, layout: Layout): Promise<StoredLayout> {
  await sorter.ready;
  const start = performance.now();
  const { starts, placed } = await sorter.sortCells(layout);
  return {
    // The sorted ones replace them, so don't keep both.
    layout: { ...layout, cells: new Uint32Array() },
    ...{ rows: starts, cells: placed, loose: [], macros: [], maps: null },
    tiles: { x: 0, y: 0, columns: 1, rows: 1 },
    sortTime: performance.now() - start,
  };
}

/** A layer while it is being sorted. */
interface OpenLayer {
  tiles: StoredTiles;
  map: ReturnType<CoverageMapper["start"]>;
  /** Once all of its batches are there. */
  stored: Promise<StoredLayer> | null;
}

/** Sorts a design on the GPU while it is being read, one batch of tiles after the other. */
export class DesignSorter {
  private readonly tiles: TileArea;
  private readonly plan: CoveragePlan | null;
  private readonly layers = new Map<number, OpenLayer>();
  /** The layout without any layers. */
  private cells: Promise<StoredLayout> | null = null;
  /** The layers that are done, for `snapshot`. */
  private readonly done: { described: LooseLayer; stored: StoredLayer }[] = [];
  private readonly macros: {
    tiles: TileArea;
    layers: Map<number, StoredTiles>;
    grids: Map<number, LayerGrid>;
  }[];
  /** Draws macros on the maps of the design. */
  private readonly stamps: MacroStamps | null;
  /** The GPU sorts one batch at a time, because that takes several times the batch's memory. */
  private queue: Promise<unknown>;
  private sortTime = 0;
  /** How many layers aren't done yet. */
  private missing: number;

  constructor(
    private readonly sorter: Sorter,
    private readonly mapper: CoverageMapper,
    private readonly design: DesignPlan,
    private readonly tech: Tech,
  ) {
    const { layers, extent, nmPerUnit, macros } = design;
    this.queue = Promise.all([sorter.ready, mapper.ready]);
    this.missing = layers.length;
    this.tiles = tilesIn(extent ?? [0, 0, 1, 1]);
    this.plan = extent && mapper.plan(layers, extent, { tech, nmPerUnit });
    this.macros = macros.map(({ extent }) => ({
      ...{ tiles: tilesIn(extent), layers: new Map(), grids: new Map() },
    }));
    this.stamps =
      this.plan && macros.length > 0 ? mapper.stampMacros(this.plan, this.tiles, macros) : null;
  }

  /** Takes the cells of the layout. Everything else comes later. */
  async addCells(layout: Layout): Promise<void> {
    this.cells = this.queue.then(() => storeCells(this.sorter, layout));
    this.queue = this.cells;
    await this.cells;
  }

  /**
   * Finishes a layer. All of its batches have to be added before, and those of macros.
   * `described` is null if there is nothing on it.
   */
  async finishLayer(layer: number, described: LooseLayer | null): Promise<void> {
    this.missing--;
    const stored = await this.storeLayer(layer);
    if (described) this.done.push({ described, stored });
  }

  /**
   * All layers that are done, with the cells. Null if there is nothing to show yet, or if the last
   * layer is on its way: the finished layout comes right after it, and would have to wait.
   */
  async snapshot(): Promise<StoredLayout | null> {
    const cells = await this.cells;
    if (!cells || cells.layout.cellCount + this.done.length === 0) return null;
    if (this.missing === 0) return null;
    const { layout } = cells;
    const { layers } = this.tech;
    const done = this.done.toSorted(
      (a, b) => layers[a.described.layer].bottom - layers[b.described.layer].bottom,
    );
    const loose = done.map(({ described }) => described);
    const { min, max } = this.extentWith(layout);
    // Without layers, there is nothing to draw in macros.
    const macros = loose.length > 0 ? this.design.macros : [];
    return {
      ...cells,
      layout: {
        ...{ ...layout, min, max, loose },
        layers: new Set([...layout.layers, ...this.design.layers.map(({ layer }) => layer)]),
        looseCount: loose.reduce((sum, { count }) => sum + count, 0),
        macros: macros.map((macro, i) => ({
          ...macro,
          layers: loose.flatMap(({ layer }) => this.macros[i].grids.get(layer) ?? []),
        })),
      },
      ...{ tiles: this.tiles, loose: done.map(({ stored }) => stored) },
      macros: macros.length > 0 ? this.macrosFor(loose) : [],
      maps: loose.length > 0 ? this.plan : null,
    };
  }

  /**
   * Sorts a batch and draws it on the map of its layer. It belongs to the macro with the given index,
   * or else to the design. On each layer, those of macros have to come first.
   */
  add(batch: LayerBatch, macro: number | null): Promise<void> {
    const sorted = this.queue.then(() => this.sort(batch, macro));
    this.queue = sorted;
    return sorted;
  }

  private async sort({ grid, batch }: LayerBatch, macro: number | null): Promise<void> {
    const start = performance.now();
    const sorted = await this.sorter.sortBatch(grid, batch);
    if (macro === null) {
      const { tiles, map } = this.layerOf(grid.layer);
      this.mapper.draw(map, this.plan!, grid, sorted);
      this.stamps?.drawOver(map, grid, batch.tiles, sorted);
      sorted.free();
      keepTiles(tiles, this.tiles, grid, batch, sorted);
    } else {
      const { tiles, layers, grids } = this.macros[macro];
      grids.set(grid.layer, grid);
      const own: StoredTiles = layers.get(grid.layer) ?? new Map();
      layers.set(grid.layer, own);
      keepTiles(own, tiles, grid, batch, sorted);
      // This keeps the lists on the GPU until all maps are done.
      this.stamps!.add(macro, grid, batch.tiles, sorted);
    }
    this.sortTime += performance.now() - start;
  }

  /** Gives up, and frees what is on the GPU. */
  free(): void {
    const free = () => {
      this.stamps?.free();
      for (const { map, stored } of this.layers.values()) {
        if (!stored) [map.coarser, map.data].forEach((buffer) => buffer.destroy());
      }
    };
    // Batches that have been added are still being sorted.
    this.queue.then(free, free);
  }

  private layerOf(layer: number): OpenLayer {
    let own = this.layers.get(layer);
    if (!own) {
      own = { tiles: new Map(), map: this.mapper.start(this.plan!), stored: null };
      this.layers.set(layer, own);
    }
    return own;
  }

  /** Copies the map of a layer from the GPU, once all of its batches are sorted. */
  private storeLayer(layer: number): Promise<StoredLayer> {
    const own = this.layerOf(layer);
    // The next batches don't have to wait for the copy.
    own.stored ??= this.queue.then(async () => {
      const { tiles, map } = own;
      this.stamps?.drawRest(map, layer);
      return { tiles, map: await this.mapper.finish(map, this.plan!) };
    });
    return own.stored;
  }

  private macrosFor(loose: LooseLayer[]): StoredMacro[] {
    return this.macros.map(({ tiles, layers }) => ({
      ...{ tiles, layers: loose.map(({ layer }) => layers.get(layer) ?? new Map()) },
    }));
  }

  /** The extent of a layout with all that is still missing. It can be too large. */
  private extentWith({ min, max }: Layout): Pick<Layout, "min" | "max"> {
    const { extent, layers, nmPerUnit } = this.design;
    if (!extent) return { min, max };
    const planned = layers.map(({ layer }) => this.tech.layers[layer]);
    const low = [
      ...[extent[0] * nmPerUnit, extent[1] * nmPerUnit],
      Math.min(...planned.map(({ bottom }) => bottom)),
    ];
    const high = [
      ...[extent[2] * nmPerUnit, extent[3] * nmPerUnit],
      Math.max(...planned.map(({ bottom, thickness }) => bottom + thickness)),
    ];
    return {
      min: min.map((v, axis) => Math.min(v, low[axis])) as Layout["min"],
      max: max.map((v, axis) => Math.max(v, high[axis])) as Layout["max"],
    };
  }

  /** Takes the finished layout, once all batches have been added. */
  async finish(layout: Layout): Promise<StoredLayout> {
    await this.queue;
    const start = performance.now();
    const loose = await Promise.all(layout.loose.map(({ layer }) => this.storeLayer(layer)));
    this.stamps?.free();
    const cells = await this.cells!;
    const { library } = cells.layout;
    return {
      ...{ ...cells, tiles: this.tiles, loose, macros: this.macrosFor(layout.loose) },
      // The GPU may already have this library.
      layout: { ...layout, library, cells: new Uint32Array() },
      maps: loose.length > 0 ? this.plan : null,
      sortTime: this.sortTime + performance.now() - start,
    };
  }
}
/** Adds the tiles of a batch to the others of its layer. */
function keepTiles(
  kept: StoredTiles,
  area: TileArea,
  grid: LayerGrid,
  { tiles }: ShapeBatch,
  { inPage }: SortedBatch,
): void {
  for (let i = 0; i < tiles.length / 2; i++) {
    const [x, y] = [tiles[i * 2] - area.x, tiles[i * 2 + 1] - area.y];
    kept.set(y * area.columns + x, cutTile(grid, inPage, i));
  }
}

/** The lists of one tile of a batch. They aren't copied. */
function cutTile(
  grid: LayerGrid,
  { wires, boxes }: SortedShapes<Uint32Array>,
  tile: number,
): StoredTile {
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
    binBits: grid.binBits,
    wires: ownWires && {
      ...{ marks: ownWires.marks, starts: ownWires.starts, wires: ownWires.shapes },
      origin: grid.tracks!.origin,
    },
    boxes: ownBoxes && { marks: ownBoxes.marks, starts: ownBoxes.starts, pieces: ownBoxes.shapes },
  };
}

/** Which layers have a map while some are hidden, as indices into `Layout.loose`. */
export function visibleMaps({ layout, maps }: StoredLayout, hidden: ReadonlySet<number>): number[] {
  return maps ? mappedLayers(layout.loose, layout.library, maps.squareBits, hidden) : [];
}
