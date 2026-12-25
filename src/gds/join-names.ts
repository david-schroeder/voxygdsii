import { LAYER_TAG_BITS, unpackReference, withName, type Names, type PartNames } from "./parse";
import { TextTable, type Texts } from "./text-table";

const TAG = 2 ** LAYER_TAG_BITS - 1;
const UNKNOWN = -1;

/**
 * Joins the names from all parts of a file. Every part has its own numbers for texts and layers, and
 * gets new ones here.
 */
export class NameJoiner {
  /** The layers that the new numbers stand for, as made by `layerKey`. */
  readonly layers: number[] = [];
  private readonly table = new TextTable();
  /** The new numbers, for each part. */
  private readonly inParts: { layers: number[]; texts: Int32Array; placed: number[] }[];

  /** `placed` are the names of all cells that are placed, as in `GdsFile.names`. */
  constructor(
    private readonly parts: PartNames[],
    placed: string[],
  ) {
    const indices = new Map(placed.map((name, i) => [name, i]));
    this.inParts = parts.map(({ layers, texts, placed }) => ({
      layers: layers.map((key) => this.layerOf(key)),
      texts: new Int32Array(texts.starts.length - 1).fill(UNKNOWN),
      placed: placed.map((name) => indices.get(name)!),
    }));
  }

  get textCount(): number {
    return this.table.count;
  }

  /** All texts that have a new number. */
  get texts(): Texts {
    return this.table.texts;
  }

  /** The shapes in a cell that have names, as in `Names.shapes`. */
  shapesOf(names: Names[]): Int32Array<ArrayBuffer> {
    const all = new Int32Array(names.reduce((sum, { shapes }) => sum + shapes.length, 0));
    let next = 0;
    for (const { part, shapes } of names) {
      const { layers } = this.inParts[part];
      for (const chunk of shapes.chunks()) {
        for (let i = 0; i < chunk.length; i += 3) {
          const layer = layers[(chunk[i] & TAG) | ((chunk[i + 1] & TAG) << LAYER_TAG_BITS)];
          // More than 256 layers don't fit.
          if (layer > (TAG << LAYER_TAG_BITS) + TAG) continue;
          all[next] = (chunk[i] & ~TAG) | (layer & TAG);
          all[next + 1] = (chunk[i + 1] & ~TAG) | (layer >> LAYER_TAG_BITS);
          all[next + 2] = this.textOf(part, chunk[i + 2]);
          next += 3;
        }
      }
    }
    return all.subarray(0, next);
  }

  /** The cells in a cell that have names, as in `Names.cells`, if `isListed` says so for their kind. */
  cellsOf(names: Names[], isListed: boolean[]): Int32Array<ArrayBuffer> {
    const all = new Int32Array(names.reduce((sum, { cells }) => sum + cells.length, 0));
    let next = 0;
    for (const { part, cells } of names) {
      const { placed } = this.inParts[part];
      for (const chunk of cells.chunks()) {
        for (let i = 0; i < chunk.length; i += 4) {
          const name = placed[unpackReference(chunk[i]).name];
          if (!isListed[name]) continue;
          all[next] = withName(chunk[i], name);
          all[next + 1] = chunk[i + 1];
          all[next + 2] = chunk[i + 2];
          all[next + 3] = this.textOf(part, chunk[i + 3]);
          next += 4;
        }
      }
    }
    return all.slice(0, next);
  }

  private layerOf(key: number): number {
    const known = this.layers.indexOf(key);
    return known >= 0 ? known : this.layers.push(key) - 1;
  }

  private textOf(part: number, before: number): number {
    const { texts } = this.inParts[part];
    if (texts[before] === UNKNOWN) {
      const { bytes, starts } = this.parts[part].texts;
      texts[before] = this.table.indexOf(bytes, starts[before], starts[before + 1]);
    }
    return texts[before];
  }
}
