import type { CoverageMapper, CoveragePlan, Drawing } from "./coverage";
import { BLOCK, CELL_BITS, WORKGROUP_BLOCKS } from "./coverage.wgsl";
import { TILE_BITS, TILE_SIZE, type BatchGrid, type TileArea } from "./loose-layers";
import { boxInTile, boxOfCopy, COPY_NUMBERS, tilesAt, type Macro } from "./macros";
import type { ShapesOnGpu } from "./sorter";

/** The most squares to add up at once, along x and along y. Each takes 4 bytes. */
const REGION_SQUARES = 4096;
/** The most workgroups in one direction. */
const MOST_GROUPS = 65535;
/** With fewer copies, dividing a macro into cells takes longer than measuring its shapes for each. */
const LEAST_COPIES = 4;

/** What a macro has on a layer in some of its tiles. */
interface Stamp {
  macro: Pick<Macro, "extent" | "copies">;
  grid: BatchGrid;
  /** The shapes, or else how much of each cell they cover. */
  shapes: ShapesOnGpu | null;
  cells: GPUBuffer | null;
  /** The macro's box in each of these tiles. */
  boxes: ReturnType<typeof boxInTile>[];
}

/**
 * Draws macros on the maps of a design, at all of their places. Sorted shapes only know their own
 * tile, so this adds up which share of each square the design and every copy cover, before the
 * squares are stored. Where a copy overlaps something else, the overlap counts twice.
 *
 * Squares can have thousands of shapes, and measuring them again for each copy takes minutes on large chips.
 * So macros are divided into cells if they have more shapes than that. These are eight times narrower than
 * squares, and only measured once.
 */
export class MacroStamps {
  private readonly stamps = new Map<number, Stamp[]>();
  /** By layer, a 1 for every tile of the design that has a copy in it and isn't drawn yet. */
  private readonly missing = new Map<number, Uint8Array>();
  /** Squares are added up in regions of this many tiles in both directions. */
  private readonly regionTiles: number;
  private readonly squaresPerTile: number;
  private readonly sums: GPUBuffer;
  /** A 1 for every tile that is being drawn. */
  private readonly isDrawn: Uint8Array;

  constructor(
    private readonly device: GPUDevice,
    private readonly mapper: CoverageMapper,
    private readonly plan: CoveragePlan,
    private readonly area: TileArea,
    private readonly macros: Pick<Macro, "extent" | "copies">[],
  ) {
    this.squaresPerTile = 2 ** (TILE_BITS - plan.squareBits);
    this.regionTiles = Math.max(Math.floor(REGION_SQUARES / this.squaresPerTile), 1);
    this.isDrawn = new Uint8Array(area.columns * area.rows);
    this.sums = device.createBuffer({
      size: (this.regionTiles * this.squaresPerTile) ** 2 * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
  }

  /** Adds some tiles of a macro. This has to come before drawing its layer. Takes over the shapes. */
  add(index: number, grid: BatchGrid, tiles: Int32Array, shapes: ShapesOnGpu): void {
    const { layer } = grid;
    const macro = this.macros[index];
    const boxes = Array.from({ length: tiles.length / 2 }, (_, i) =>
      boxInTile(macro, { x: tiles[i * 2], y: tiles[i * 2 + 1], columns: 1, rows: 1 }, 0),
    );
    const cells = this.measureCells(macro, grid, shapes);
    if (cells) shapes.free();
    const stamp = { macro, grid, boxes, cells, shapes: cells ? null : shapes };
    this.stamps.set(layer, [...(this.stamps.get(layer) ?? []), stamp]);
    const { columns, rows } = this.area;
    const missing = this.missing.get(layer) ?? new Uint8Array(columns * rows);
    this.missing.set(layer, missing);
    for (let at = 0; at < macro.copies.length; at += COPY_NUMBERS) {
      for (const box of boxes) {
        for (const tile of tilesAt(boxOfCopy(box, macro.copies, at), this.area)) missing[tile] = 1;
      }
    }
  }

  /** Measures the cells of a macro. Returns null if its shapes are better, because there are few. */
  private measureCells(
    { copies }: Stamp["macro"],
    grid: BatchGrid,
    shapes: ShapesOnGpu,
  ): GPUBuffer | null {
    const { device, mapper, plan } = this;
    const squareBits = plan.squareBits - CELL_BITS;
    if (squareBits < 0 || copies.length / COPY_NUMBERS < LEAST_COPIES) return null;
    const perTile = 2 ** (TILE_BITS - squareBits);
    const bytes = shapes.tileCount * perTile ** 2 * 2;
    if (bytes > bytesOf(shapes)) return null;
    const cells = device.createBuffer({ size: bytes, usage: GPUBufferUsage.STORAGE });
    const encoder = device.createCommandEncoder();
    const groups = Math.ceil(perTile / BLOCK / WORKGROUP_BLOCKS);
    const free = mapper.run(encoder, "measureCells", {
      ...{ plan: { ...plan, squareBits }, grid, shapes },
      buffers: [[6, cells]],
      groups: [groups, groups, shapes.tileCount],
    });
    device.queue.submit([encoder.finish()]);
    free();
    return cells;
  }

  /** Draws those tiles of a batch again that have copies in them. */
  drawOver(map: Drawing, grid: BatchGrid, tiles: Int32Array, shapes: ShapesOnGpu): void {
    const { x, y, columns } = this.area;
    const missing = this.missing.get(grid.layer);
    if (!missing) return;
    const regions = new Map<number, number[]>();
    for (let i = 0; i < tiles.length / 2; i++) {
      const tile = (tiles[i * 2 + 1] - y) * columns + tiles[i * 2] - x;
      if (missing[tile] === 0) continue;
      missing[tile] = 0;
      this.addTo(regions, tile, i);
    }
    for (const [region, places] of regions) {
      const own = places.flatMap((i) => [tiles[i * 2], tiles[i * 2 + 1], i, 0]);
      this.draw(map, grid.layer, region, Int32Array.from(own), { grid, shapes });
    }
  }

  /** Draws all tiles where a layer has nothing but copies of macros. */
  drawRest(map: Drawing, layer: number): void {
    const { x, y, columns } = this.area;
    const regions = new Map<number, number[]>();
    this.missing.get(layer)?.forEach((isMissing, tile) => {
      if (isMissing) this.addTo(regions, tile, tile);
    });
    for (const [region, tiles] of regions) {
      const own = tiles.flatMap((i) => [x + (i % columns), y + Math.floor(i / columns), 0, 0]);
      this.draw(map, layer, region, Int32Array.from(own), null);
    }
  }

  free(): void {
    this.sums.destroy();
    for (const { shapes, cells } of [...this.stamps.values()].flat()) {
      shapes?.free();
      cells?.destroy();
    }
  }

  /** Adds a number to the region that a tile is in. */
  private addTo(regions: Map<number, number[]>, tile: number, value: number): void {
    const { regionTiles } = this;
    const { columns } = this.area;
    const row = Math.floor(Math.floor(tile / columns) / regionTiles);
    const region = row * columns + Math.floor((tile % columns) / regionTiles);
    const known = regions.get(region);
    if (known) known.push(value);
    else regions.set(region, [value]);
  }

  /**
   * Draws some tiles of a region, given as x, y and their number in the batch. `source` is the batch
   * with what the design has in them itself.
   */
  private draw(
    { coarser, data }: Drawing,
    layer: number,
    region: number,
    tiles: Int32Array<ArrayBuffer>,
    source: { grid: BatchGrid; shapes: ShapesOnGpu } | null,
  ): void {
    const { device, mapper, plan, area, regionTiles, squaresPerTile, sums } = this;
    const firstX = area.x + (region % area.columns) * regionTiles;
    const firstY = area.y + Math.floor(region / area.columns) * regionTiles;
    const square = 2 ** plan.squareBits;
    const size = regionTiles * squaresPerTile;
    const [left, bottom] = [firstX, firstY].map(
      (tile, axis) => (tile * TILE_SIZE - plan.corner[axis]) / square,
    );
    const options = {
      plan,
      region: [left, bottom, size, size] as [number, number, number, number],
    };

    const encoder = device.createCommandEncoder();
    const free: (() => void)[] = [];
    const upload = (numbers: Int32Array<ArrayBuffer>) => {
      const buffer = device.createBuffer({
        size: numbers.byteLength,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      device.queue.writeBuffer(buffer, 0, numbers);
      free.push(() => buffer.destroy());
      return buffer;
    };
    encoder.clearBuffer(sums);
    const listed = upload(tiles);
    const count = tiles.length / 4;
    if (source) {
      const groups = Math.ceil(squaresPerTile / BLOCK / WORKGROUP_BLOCKS);
      const step = mapper.run(encoder, "addTiles", {
        ...{ ...options, ...source },
        buffers: [
          [9, sums],
          [10, listed],
        ],
        groups: [groups, groups, count],
      });
      free.push(step);
    }
    // Other copies would be added up for nothing, and once more for each batch.
    const mark = (value: number) => {
      for (let i = 0; i < tiles.length; i += 4) {
        this.isDrawn[(tiles[i + 1] - area.y) * area.columns + tiles[i] - area.x] = value;
      }
    };
    mark(1);
    for (const { grid, shapes, cells, ...stamp } of this.stamps.get(layer) ?? []) {
      for (const { places, width, height } of placesIn(stamp, area, this.isDrawn)) {
        // One square more, because copies can start anywhere in one.
        const [across, up] = [width, height].map((v) => Math.ceil(v / square) + 1);
        const groupSquares = WORKGROUP_BLOCKS * (cells ? 1 : BLOCK);
        const count = places.length / PLACE_NUMBERS;
        const buffers: [number, GPUBuffer][] = [
          [9, sums],
          [10, upload(places)],
        ];
        if (cells) buffers.push([5, cells]);
        const step = mapper.run(encoder, cells ? "addCells" : "addCopies", {
          ...(shapes ? { ...options, grid, shapes } : options),
          buffers,
          groups: [Math.ceil(across / groupSquares), Math.ceil(up / groupSquares), count],
        });
        free.push(step);
      }
    }
    mark(0);
    const blocks = Math.ceil(squaresPerTile / BLOCK / WORKGROUP_BLOCKS);
    const step = mapper.run(encoder, "pack", {
      ...options,
      buffers: [
        [6, coarser],
        [7, data],
        [9, sums],
        [10, listed],
      ],
      groups: [blocks, blocks, count],
    });
    free.push(step);
    device.queue.submit([encoder.finish()]);
    free.forEach((run) => run());
  }
}

/** What the lists of shapes take on the GPU. */
function bytesOf({ onGpu: { wires, boxes } }: ShapesOnGpu): number {
  const lists = [wires?.starts, wires?.wires, boxes?.starts, boxes?.pieces];
  return lists.reduce((sum, list) => sum + (list?.size ?? 0), 0);
}

/** Numbers per tile of a copy: the place of the copy, the tile, and the box in it. */
const PLACE_NUMBERS = 8;

/** Lists the tiles of all copies that reach into marked tiles, and how large they are at most. */
function* placesIn(
  { macro: { copies }, boxes }: Pick<Stamp, "macro" | "boxes">,
  area: TileArea,
  isMarked: Uint8Array,
): Generator<{ places: Int32Array<ArrayBuffer>; width: number; height: number }> {
  let numbers: number[] = [];
  let [width, height] = [0, 0];
  const take = () => {
    const taken = { places: Int32Array.from(numbers), width, height };
    numbers = [];
    [width, height] = [0, 0];
    return taken;
  };
  // Those that are turned by 90 degrees have another width and height.
  for (const isTurned of [0, 1]) {
    for (let at = 0; at < copies.length; at += COPY_NUMBERS) {
      if (copies[at + 2] % 2 !== isTurned) continue;
      for (const [tile, box] of boxes.entries()) {
        const placed = boxOfCopy(box, copies, at);
        if (!tilesAt(placed, area).some((tile) => isMarked[tile] === 1)) continue;
        const [x0, y0, x1, y1] = placed;
        numbers.push(copies[at], copies[at + 1], copies[at + 2], tile, ...box);
        [width, height] = [Math.max(width, x1 - x0), Math.max(height, y1 - y0)];
        if (numbers.length === MOST_GROUPS * PLACE_NUMBERS) yield take();
      }
    }
    if (numbers.length > 0) yield take();
  }
}
