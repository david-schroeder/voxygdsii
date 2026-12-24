import type { CellInfo, CellLibrary } from "./cell-library";

// How a placed cell fits into 32 bits. The site comes first, so sorting the numbers
// sorts the cells by x.
const SITE_SHIFT = 14;
const CELL_SHIFT = 2;
const MAX_SITE = 2 ** (32 - SITE_SHIFT) - 1;
const MAX_CELL = 2 ** (SITE_SHIFT - CELL_SHIFT) - 1;

export interface PlacedCell {
  name: string;
  /** Where the cell starts in its row, counted in sites. */
  site: number;
  /** Mirrored left to right. */
  flipX?: boolean;
  /** Mirrored upside down. */
  flipY?: boolean;
}

/**
 * Rows of placed standard cells, packed for the raytracer. The rows touch, and row 0
 * starts at y = 0.
 *
 * Each row is a list of cells sorted by x. Searching it by halves is the same as
 * walking down a balanced tree, but the tree itself takes no memory.
 */
export interface CellRows {
  library: CellLibrary;
  cellCount: number;
  boxCount: number;
  /** Extent in nm. */
  min: [x: number, y: number, z: number];
  max: [x: number, y: number, z: number];
  /** Indices into `Tech.layers` of the layers that are used. */
  layers: Set<number>;
  /** Where each row starts in `placedData`, and where the last one ends. */
  rowData: Uint32Array<ArrayBuffer>;
  /** Per placed cell: flipX | flipY << 1 | cell << 2 | site << 14. */
  placedData: Uint32Array<ArrayBuffer>;
  /** The WGSL struct `Block`. */
  blockData: Float32Array<ArrayBuffer>;
}

/** Collects cells row by row, from left to right, in packed form. */
class RowPacker {
  private placed = new Uint32Array(1024);
  private count = 0;
  private readonly rowStarts = [0];
  private rowEnd = 0;
  private widest = 0;
  private boxCount = 0;
  /** The cell types that occur, by their index. */
  private readonly used: CellInfo[] = [];
  private readonly low = { x: Infinity, y: Infinity };
  private readonly high = { x: -Infinity, y: -Infinity };

  constructor(private readonly library: CellLibrary) {}

  add(cell: CellInfo, start: number, flipX: boolean, flipY: boolean): void {
    if (start < this.rowEnd) throw new Error("Cells in a row overlap");
    this.rowEnd = start + cell.sites;
    if (this.rowEnd > MAX_SITE || cell.index > MAX_CELL) throw new Error("The row is too long");

    if (this.count === this.placed.length) {
      const larger = new Uint32Array(this.count * 2);
      larger.set(this.placed);
      this.placed = larger;
    }
    this.placed[this.count++] =
      start * 2 ** SITE_SHIFT + (cell.index << CELL_SHIFT) + (flipY ? 2 : 0) + (flipX ? 1 : 0);

    const { width, height } = this.library.tech.site;
    const { low, high } = this;
    const { min, max } = cell;
    const x = start * width;
    const y = (this.rowStarts.length - 1) * height;
    low.x = Math.min(low.x, x + (flipX ? cell.sites * width - max[0] : min[0]));
    high.x = Math.max(high.x, x + (flipX ? cell.sites * width - min[0] : max[0]));
    low.y = Math.min(low.y, y + (flipY ? height - max[1] : min[1]));
    high.y = Math.max(high.y, y + (flipY ? height - min[1] : max[1]));
    this.used[cell.index] = cell;
    this.boxCount += cell.boxCount;
  }

  endRow(): void {
    this.widest = Math.max(this.widest, this.rowEnd);
    this.rowStarts.push(this.count);
    this.rowEnd = 0;
  }

  finish(): CellRows {
    if (this.count === 0) throw new Error("There are no cells to show");
    const { library, low, high } = this;
    const { nmPerUnit, overhang, tech } = library;
    const used = this.used.filter(Boolean);
    const bottom = Math.min(...used.map(({ min }) => min[2]));
    const top = Math.max(...used.map(({ max }) => max[2]));
    return {
      library,
      cellCount: this.count,
      boxCount: this.boxCount,
      min: [low.x, low.y, bottom],
      max: [high.x, high.y, top],
      layers: new Set(used.flatMap(({ layers }) => [...layers])),
      rowData: new Uint32Array(this.rowStarts),
      placedData: this.placed.slice(0, this.count),
      blockData: new Float32Array([
        // One unit more, so that rounding can't make a ray miss a cell it only just touches.
        ...[overhang.x + 1, overhang.y + 1],
        ...[tech.site.width / nmPerUnit, tech.site.height / nmPerUnit],
        ...[bottom / nmPerUnit, top / nmPerUnit],
        ...[this.widest, 0],
      ]),
    };
  }
}

export function packRows(library: CellLibrary, rows: PlacedCell[][]): CellRows {
  const packer = new RowPacker(library);
  for (const row of rows) {
    for (const { name, site, flipX, flipY } of row.toSorted((a, b) => a.site - b.site)) {
      const cell = library.cells.get(name);
      if (!cell) throw new Error(`${library.tech.name} has no cell called ${name}`);
      packer.add(cell, site, flipX ?? false, flipY ?? false);
    }
    packer.endRow();
  }
  return packer.finish();
}

/**
 * Fills equally long rows with random cells. As in real layouts, every other row is
 * upside down, so that neighboring rows share their power rails. The result is always
 * the same for the same arguments.
 */
export function randomRows(library: CellLibrary, rowCount: number, cellsPerRow: number): CellRows {
  const narrowestFirst = [...library.cells.values()].sort((a, b) => a.sites - b.sites);
  const average = narrowestFirst.reduce((sum, { sites }) => sum + sites, 0) / library.cells.size;
  const rowSites = Math.round(average * cellsPerRow);
  const packer = new RowPacker(library);
  let seed = 1;

  for (let row = 0; row < rowCount; row++) {
    let fitting = narrowestFirst.length;
    let site = 0;
    for (;;) {
      while (fitting > 0 && site + narrowestFirst[fitting - 1].sites > rowSites) fitting--;
      if (fitting === 0) break;
      // A xorshift generator: fast, and unlike Math.random it repeats itself.
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      const pick = (seed >>> 0) % (fitting * 2);
      const cell = narrowestFirst[pick >>> 1];
      packer.add(cell, site, (pick & 1) === 1, row % 2 === 1);
      site += cell.sites;
    }
    packer.endRow();
  }
  return packer.finish();
}
