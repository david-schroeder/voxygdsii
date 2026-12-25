import { RecordList } from "./record-list";
import { TextTable, type Texts } from "./text-table";

/**
 * What a cell draws on one layer, in grid units. This is by far the largest part of a flat
 * design, so it is kept as plain numbers.
 */
export interface Shapes<List = RecordList> {
  count: number;
  /** x0, y0, x1, y1. Most shapes are rectangles, including the segments of paths. */
  rects: List;
  /** All others: how many numbers follow, and x, y of each corner. */
  outlines: List;
}
/** Cells that are placed inside another one. `unpackReference` tells which, and how turned. */
export interface References<List = RecordList> {
  /** x, y of each place, by cell and orientation. The same few come millions of times. */
  single: Map<number, List>;
  /**
   * Grids of cells: cell and orientation, x, y, columns, rows, and how far the grid reaches: x
   * and y after all columns, x and y after all rows.
   */
  grids: List;
}
export const GRID_NUMBERS = 9;

/**
 * What a part of a file calls the shapes in a cell and the cells that are placed in it. Place and
 * route tools can write the names of nets and instances. Labels count as names of the shapes below
 * them.
 */
export interface Names<List = RecordList> {
  /** Which part that is. The numbers of names, layers and cells are those in its `PartNames`. */
  part: number;
  /**
   * Three numbers for each shape or label: x and y of a point in it, and its name. The lowest
   * LAYER_TAG_BITS of x and y together are the number of its layer, with the lower half in x.
   */
  shapes: List;
  /** Four numbers for each cell with a name: cell and orientation, x, y, and its name. */
  cells: List;
}

/** What the numbers in `Names` stand for. */
export interface PartNames {
  texts: Texts;
  /** The layers of shapes with names and of labels, as made by `layerKey`. */
  layers: number[];
  /** The names of all cells that are placed. */
  placed: string[];
}
export const LAYER_TAG_BITS = 4;

/** How a cell is turned. It is mirrored upside down before the rotation. */
export interface Orientation {
  mirrored: boolean;
  /** Counterclockwise, in steps of 90°. */
  quarterTurns: number;
}

/** Lists are chunks of numbers on their way to another thread. */
export interface GdsCell<List = RecordList> {
  /** By layer. `layerKey` gives the key. */
  shapes: Map<number, Shapes<List>>;
  references: References<List>;
  /** Number of paths that are missing, because they are diagonal or have round ends. */
  skippedPaths: number;
  /** One for each part of the file that has names in the cell. */
  names: Names<List>[];
}

export interface GdsFile {
  /** Size of one grid unit in nm. */
  nmPerUnit: number;
  cells: Map<string, GdsCell>;
  /** Of all cells that are placed. They can be missing in the file. */
  names: string[];
  /**
   * What shapes and placed cells are called, for each part of the file. Joining millions of names takes
   * a while, so whoever needs them has to do that.
   */
  parts: PartNames[];
}

/** What has been read from some records that follow each other in a file. */
export interface GdsPart<List = RecordList> {
  /** 0 if they don't tell. */
  nmPerUnit: number;
  /** What comes before the name of the first cell. It belongs to the last cell of the part before. */
  rest: GdsCell<List>;
  /** With their names, in the same order as in the file. */
  cells: [name: string, cell: GdsCell<List>][];
  names: PartNames;
  /** Whether the end of the file is in it. */
  isLast: boolean;
}
/** GDSII layer number and datatype as one number. */
export function layerKey(layer: number, datatype: number): number {
  return layer * 0x10000 + datatype;
}

// Cell and orientation of a reference, from the lowest bit: quarter turns, whether it is mirrored,
// whether it is at an odd angle or scaled, and the index of the name.
const MIRRORED = 4;
const ODD = 8;
const NAME_SHIFT = 4;

/** Packs what `unpackReference` takes apart. */
export function packReference(name: number, { mirrored, quarterTurns }: Orientation): number {
  return (name << NAME_SHIFT) | (mirrored ? MIRRORED : 0) | quarterTurns;
}

/** Takes the cell and orientation of a reference apart. The orientation is null if it is odd. */
/** The same reference with the number of another cell. */
export function withName(bits: number, name: number): number {
  return (name << NAME_SHIFT) | (bits & (2 ** NAME_SHIFT - 1));
}

export function unpackReference(bits: number): { name: number; orientation: Orientation | null } {
  const orientation = { mirrored: (bits & MIRRORED) !== 0, quarterTurns: bits & 3 };
  return { name: bits >>> NAME_SHIFT, orientation: (bits & ODD) !== 0 ? null : orientation };
}

// Record type and data type, as they appear in the file.
const HEADER = 0x0002;
const UNITS = 0x0305;
const STRNAME = 0x0606;
const BOUNDARY = 0x0800;
const PATH = 0x0900;
const SREF = 0x0a00;
const AREF = 0x0b00;
const SNAME = 0x1206;
const COLROW = 0x1302;
const STRANS = 0x1a01;
const MAG = 0x1b05;
const ANGLE = 0x1c05;
const WIDTH = 0x0f03;
const PATHTYPE = 0x2102;
const BGNEXTN = 0x3003;
const ENDEXTN = 0x3103;
const LAYER = 0x0d02;
const DATATYPE = 0x0e02;
const XY = 0x1003;
const PROPATTR = 0x2b02;
const PROPVALUE = 0x2c06;
const ENDEL = 0x1100;
const BOX = 0x2d00;
const TEXT = 0x0c00;
const TEXTTYPE = 0x1602;
const STRING = 0x1906;
const BOXTYPE = 0x2e02;
const ENDLIB = 0x0400;

/** The property that OpenROAD writes names to. */
const NAME_PROPERTY = 1;
/** What it calls cells that only fill gaps. There are many, and their names tell nothing. */
const FILLERS = ["FILLER_", "TAPCELL_", "PHY_"].map((name) => new TextEncoder().encode(name));
const NO_NAME = -1;

/** Files in the newer OASIS format start with "%SEMI-OASIS". */
const OASIS = [0x25, 0x53, 0x45, 0x4d];
const LONGEST_RECORD = 0xffff;

/** Throws an error if a file doesn't start like a GDSII file, given its first four bytes or more. */
export function checkStart(bytes: Uint8Array): void {
  if (OASIS.every((byte, i) => bytes[i] === byte)) {
    throw new Error("OASIS files are not supported yet. Convert it to GDSII first");
  }
  if (bytes.length < 4 || ((bytes[2] << 8) | bytes[3]) !== HEADER) {
    throw new Error("This is not a GDSII file");
  }
}

/** What is being read. The others are skipped. */
type Element = "other" | "outline" | "path" | "reference" | "label";

/**
 * Reads all cells with their polygons, paths and references to other cells. Takes the file in
 * pieces of any size, so that it doesn't have to be in memory as a whole. It can also read only a part
 * of a file, if that starts with an element or cell.
 */
export class GdsParser {
  private readonly rest = emptyCell();
  private readonly cells: GdsPart["cells"] = [];
  /** The names of placed cells. The same few come millions of times. */
  private readonly names = new TextTable();
  private readonly texts = new TextTable();
  private readonly namedLayers: number[] = [];
  private nmPerUnit = 0;
  private cell = this.rest;
  /** The start of a record that goes on in the next piece. */
  private readonly open = new Uint8Array(LONGEST_RECORD);
  private openLength = 0;
  private hasEnded = false;
  // The element that is being read.
  private element: Element = "other";
  private layer = 0;
  private datatype = 0;
  private points = new Int32Array(64);
  private pointNumbers = 0;
  private width = 0;
  private pathType = 0;
  private beginExtension = 0;
  private endExtension = 0;
  private name = 0;
  private mirrored = false;
  private angle = 0;
  private scale = 1;
  private columns = 1;
  private rows = 1;
  private property = 0;
  /** What the element is called, as a number in `texts`. */
  private ownName = NO_NAME;

  /** `part` tells which part of a file it is. */
  constructor(
    private readonly part = 0,
    private hasStarted = part > 0,
  ) {}

  push(piece: Uint8Array): void {
    let bytes = piece;
    // Complete the record that began in the last piece: first its length, then all of it.
    while (this.openLength > 0 && bytes.length > 0) {
      const known = this.openLength >= 4 ? (this.open[0] << 8) | this.open[1] : 4;
      const taken = bytes.subarray(0, Math.max(known - this.openLength, 0));
      this.open.set(taken, this.openLength);
      this.openLength += taken.length;
      bytes = bytes.subarray(taken.length);
      if (this.openLength < 4) return;
      const done = this.read(this.open.subarray(0, this.openLength));
      if (done > 0) this.openLength = 0;
    }
    if (bytes.length === 0) return;
    const done = this.read(bytes);
    if (this.hasEnded) return;
    this.open.set(bytes.subarray(done));
    this.openLength = bytes.length - done;
  }

  finish(): GdsPart {
    if (!this.hasStarted) throw new Error("This is not a GDSII file");
    const { nmPerUnit, rest, cells, texts, namedLayers } = this;
    const placed = Array.from({ length: this.names.count }, (_, i) => this.names.get(i));
    return {
      ...{ nmPerUnit, rest, cells, isLast: this.hasEnded },
      names: { texts: texts.texts, layers: namedLayers, placed },
    };
  }
  /** Reads all complete records and returns how many bytes that were. */
  private read(bytes: Uint8Array): number {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = 0;
    while (!this.hasEnded && offset + 4 <= bytes.length) {
      const length = view.getUint16(offset);
      const record = view.getUint16(offset + 2);
      if (!this.hasStarted) {
        checkStart(bytes);
        this.hasStarted = true;
      }
      if (length < 4) throw new Error("The GDS file is damaged");
      if (offset + length > bytes.length) break;
      this.readRecord(record, bytes, view, offset + 4, offset + length);
      offset += length;
    }
    return offset;
  }

  private readRecord(
    record: number,
    bytes: Uint8Array,
    view: DataView,
    start: number,
    end: number,
  ): void {
    switch (record) {
      case UNITS:
        this.nmPerUnit = readReal(view, start + 8) * 1e9;
        break;
      case STRNAME:
        this.cell = emptyCell();
        this.cells.push([readText(bytes, start, end), this.cell]);
        break;
      case BOUNDARY:
      case BOX:
        this.begin("outline");
        break;
      case PATH:
        this.begin("path");
        break;
      case TEXT:
        this.begin("label");
        break;
      case SREF:
      case AREF:
        this.begin("reference");
        break;
      case SNAME:
        this.name = this.names.indexOf(bytes, start, end);
        break;
      case COLROW:
        this.columns = view.getInt16(start);
        this.rows = view.getInt16(start + 2);
        break;
      case STRANS:
        this.mirrored = (bytes[start] & 0x80) !== 0;
        break;
      case MAG:
        this.scale = readReal(view, start);
        break;
      case ANGLE:
        this.angle = readReal(view, start);
        break;
      case WIDTH:
        this.width = view.getInt32(start);
        break;
      case PATHTYPE:
        this.pathType = view.getInt16(start);
        break;
      case BGNEXTN:
        this.beginExtension = view.getInt32(start);
        break;
      case ENDEXTN:
        this.endExtension = view.getInt32(start);
        break;
      case LAYER:
        this.layer = view.getInt16(start);
        break;
      case DATATYPE:
      case BOXTYPE:
      case TEXTTYPE:
        this.datatype = view.getInt16(start);
        break;
      case XY:
        this.readPoints(view, start, end);
        break;
      case PROPATTR:
        this.property = view.getInt16(start);
        break;
      case PROPVALUE:
        if (this.property === NAME_PROPERTY && this.element !== "label") {
          this.readName(bytes, start, end);
        }
        break;
      case STRING:
        this.readName(bytes, start, end);
        break;
      case ENDEL:
        if (this.element === "outline") this.addOutline();
        else if (this.element === "path") this.addPath();
        else if (this.element === "reference") this.addReference();
        if (this.ownName !== NO_NAME) this.addName();
        this.element = "other";
        break;
      case ENDLIB:
        this.hasEnded = true;
        break;
    }
  }

  private begin(element: Element): void {
    this.element = element;
    this.pointNumbers = 0;
    this.layer = 0;
    this.datatype = 0;
    this.width = 0;
    this.pathType = 0;
    this.beginExtension = 0;
    this.endExtension = 0;
    this.mirrored = false;
    this.angle = 0;
    this.scale = 1;
    this.columns = 1;
    this.rows = 1;
    this.ownName = NO_NAME;
  }

  private readName(bytes: Uint8Array, start: number, end: number): void {
    if (this.element === "other") return;
    const isFiller =
      this.element === "reference" &&
      FILLERS.some((name) => name.every((byte, i) => bytes[start + i] === byte));
    if (!isFiller && end > start) this.ownName = this.texts.indexOf(bytes, start, end);
  }

  /** Keeps the name of the element, with a place that finds it again. */
  private addName(): void {
    const { points, cell } = this;
    if (cell.names.length === 0) {
      cell.names.push({ part: this.part, shapes: new RecordList(), cells: new RecordList() });
    }
    const [{ shapes, cells }] = cell.names;
    if (this.element === "reference") {
      // The name of a whole grid says little about each cell in it.
      if (this.columns > 1 || this.rows > 1) return;
      cells.append([this.referenceBits(), points[0], points[1], this.ownName]);
      return;
    }
    if (this.pointNumbers < (this.element === "label" ? 2 : 4)) return;
    const key = layerKey(this.layer, this.datatype);
    let layer = this.namedLayers.indexOf(key);
    if (layer < 0) layer = this.namedLayers.push(key) - 1;
    // The middle of an edge or of a path's first segment is always in the shape.
    const next = this.element === "label" ? 0 : 2;
    const [x, y] = [(points[0] + points[next]) >> 1, (points[1] + points[next + 1]) >> 1];
    const mask = 2 ** LAYER_TAG_BITS - 1;
    const packedX = (x << LAYER_TAG_BITS) | (layer & mask);
    const packedY = (y << LAYER_TAG_BITS) | (layer >> LAYER_TAG_BITS);
    // Leaves out what doesn't fit: more than 256 layers, or places that are centimeters away.
    if (packedX >> LAYER_TAG_BITS !== x || packedY >> LAYER_TAG_BITS !== y) return;
    if (layer > (mask << LAYER_TAG_BITS) + mask) return;
    shapes.append([packedX, packedY, this.ownName]);
  }

  /** Some tools spread the points of large polygons over several records. */
  private readPoints(view: DataView, start: number, end: number): void {
    if (this.element === "other") return;
    const count = (end - start) >> 2;
    if (this.pointNumbers + count > this.points.length) {
      const larger = new Int32Array((this.pointNumbers + count) * 2);
      larger.set(this.points);
      this.points = larger;
    }
    for (let i = 0; i < count; i++) {
      this.points[this.pointNumbers + i] = view.getInt32(start + i * 4);
    }
    this.pointNumbers += count;
  }

  private shapes(): Shapes {
    const key = layerKey(this.layer, this.datatype);
    let shapes = this.cell.shapes.get(key);
    if (!shapes) {
      shapes = { count: 0, rects: new RecordList(), outlines: new RecordList() };
      this.cell.shapes.set(key, shapes);
    }
    shapes.count++;
    return shapes;
  }

  private addRect(x0: number, y0: number, x1: number, y1: number): void {
    const { rects } = this.shapes();
    const at = rects.reserve(4);
    rects.current[at] = x0;
    rects.current[at + 1] = y0;
    rects.current[at + 2] = x1;
    rects.current[at + 3] = y1;
  }

  private addOutline(): void {
    const { points } = this;
    // The last point repeats the first one.
    const numbers = this.pointNumbers - 2;
    if (numbers === 8) {
      const [ax, ay, bx, by, cx, cy, dx, dy] = points;
      const isRect =
        (ay === by && bx === cx && cy === dy && dx === ax) ||
        (ax === bx && by === cy && cx === dx && dy === ay);
      if (isRect && ax !== cx && ay !== cy) {
        this.addRect(Math.min(ax, cx), Math.min(ay, cy), Math.max(ax, cx), Math.max(ay, cy));
        return;
      }
    }
    if (numbers <= 0) return;
    const { outlines } = this.shapes();
    const at = outlines.reserve(1 + numbers);
    outlines.current[at] = numbers;
    outlines.current.set(points.subarray(0, numbers), at + 1);
  }

  /** Adds a path as one rectangle per segment. */
  private addPath(): void {
    const { points, width, pathType } = this;
    const half = width / 2;
    const last = this.pointNumbers - 4;
    let supported = pathType !== 1 && width > 0;
    for (let i = 0; i <= last; i += 2) {
      if (points[i] !== points[i + 2] && points[i + 1] !== points[i + 3]) supported = false;
    }
    if (!supported) {
      this.cell.skippedPaths++;
      return;
    }
    let [begin, end] = [0, 0];
    if (pathType === 2) [begin, end] = [half, half];
    else if (pathType === 4) [begin, end] = [this.beginExtension, this.endExtension];
    for (let i = 0; i <= last; i += 2) {
      const x0 = points[i];
      const y0 = points[i + 1];
      const x1 = points[i + 2];
      const y1 = points[i + 3];
      // Segments that meet in a corner overlap there.
      const before = i === 0 ? begin : half;
      const after = i === last ? end : half;
      const dx = Math.sign(x1 - x0);
      const dy = Math.sign(y1 - y0);
      const [aroundX, aroundY] = [Math.abs(dy) * half, Math.abs(dx) * half];
      const [startX, endX] = [x0 - dx * before, x1 + dx * after];
      const [startY, endY] = [y0 - dy * before, y1 + dy * after];
      this.addRect(
        Math.min(startX, endX) - aroundX,
        Math.min(startY, endY) - aroundY,
        Math.max(startX, endX) + aroundX,
        Math.max(startY, endY) + aroundY,
      );
    }
  }

  private referenceBits(): number {
    const { angle, scale, name, mirrored } = this;
    const quarterTurns = Math.round(angle / 90);
    const isOdd = Math.abs(angle - quarterTurns * 90) > 1e-6 || Math.abs(scale - 1) > 1e-9;
    const turns = ((quarterTurns % 4) + 4) % 4;
    return packReference(name, { mirrored, quarterTurns: turns }) | (isOdd ? ODD : 0);
  }

  private addReference(): void {
    const { points, columns, rows } = this;
    const bits = this.referenceBits();
    const [x, y] = points;
    if (columns === 1 && rows === 1) {
      const { single } = this.cell.references;
      let places = single.get(bits);
      if (!places) single.set(bits, (places = new RecordList()));
      const at = places.reserve(2);
      places.current[at] = x;
      places.current[at + 1] = y;
      return;
    }
    const { grids } = this.cell.references;
    const reach = [points[2] - x, points[3] - y, points[4] - x, points[5] - y];
    grids.append([bits, x, y, columns, rows, ...reach]);
  }
}

/** Reads a file that is in memory. */
export function parseGds(bytes: Uint8Array): GdsFile {
  const parser = new GdsParser();
  parser.push(bytes);
  return joinParts([parser.finish()]);
}

/** Makes a file of all its parts, which have to be in order. It takes over their memory. */
export function joinParts(parts: GdsPart[]): GdsFile {
  if (!parts.at(-1)?.isLast) throw new Error("The GDS file is cut off");
  const nmPerUnit = parts.find(({ nmPerUnit }) => nmPerUnit)?.nmPerUnit;
  if (!nmPerUnit) throw new Error("The GDS file does not state its units");
  const cells: GdsFile["cells"] = new Map();
  const indices = new Map<string, number>();
  let last = emptyCell();
  for (const { rest, cells: own, names } of parts) {
    // Every part has its own numbers for the cells that are placed.
    const numbers = names.placed.map((name) => {
      if (!indices.has(name)) indices.set(name, indices.size);
      return indices.get(name)!;
    });
    renumber(rest.references, numbers);
    extend(last, rest);
    for (const [name, cell] of own) {
      renumber(cell.references, numbers);
      cells.set(name, cell);
      last = cell;
    }
  }
  return { nmPerUnit, cells, names: [...indices.keys()], parts: parts.map(({ names }) => names) };
}

/** Replaces the numbers of cells in references. */
function renumber(references: References, numbers: number[]): void {
  if (numbers.every((number, i) => number === i)) return;
  const convert = (bits: number) => withName(bits, numbers[bits >>> NAME_SHIFT]);
  references.single = new Map(
    [...references.single].map(([bits, places]) => [convert(bits), places]),
  );
  for (const chunk of references.grids.chunks()) {
    for (let i = 0; i < chunk.length; i += GRID_NUMBERS) chunk[i] = convert(chunk[i]);
  }
}

/** Adds what comes next in a cell. */
function extend(cell: GdsCell, { shapes, references, skippedPaths, names }: GdsCell): void {
  for (const [key, more] of shapes) {
    const known = cell.shapes.get(key);
    if (!known) {
      cell.shapes.set(key, more);
      continue;
    }
    known.count += more.count;
    known.rects.appendList(more.rects);
    known.outlines.appendList(more.outlines);
  }
  for (const [bits, places] of references.single) {
    const known = cell.references.single.get(bits);
    if (known) known.appendList(places);
    else cell.references.single.set(bits, places);
  }
  cell.references.grids.appendList(references.grids);
  cell.skippedPaths += skippedPaths;
  cell.names.push(...names);
}

/** What is in a list: boxes, points, or something else. */
export type ListKind = "boxes" | "points" | "other";

/** Converts all lists in a part, for the way to another thread and back. */
export function convertPart<From, To>(
  { rest, cells, ...others }: GdsPart<From>,
  convertAs: (list: From, kind: ListKind) => To,
): GdsPart<To> {
  const convert = (list: From) => convertAs(list, "other");
  const convertCell = (cell: GdsCell<From>): GdsCell<To> => ({
    skippedPaths: cell.skippedPaths,
    shapes: new Map(
      [...cell.shapes].map(([key, { count, rects, outlines }]) => [
        key,
        { count, rects: convertAs(rects, "boxes"), outlines: convert(outlines) },
      ]),
    ),
    references: {
      single: new Map(
        [...cell.references.single].map(([bits, places]) => [bits, convertAs(places, "points")]),
      ),
      grids: convert(cell.references.grids),
    },
    names: cell.names.map(({ part, shapes, cells }) => ({
      ...{ part, shapes: convert(shapes), cells: convert(cells) },
    })),
  });
  return {
    ...others,
    rest: convertCell(rest),
    cells: cells.map(([name, cell]) => [name, convertCell(cell)]),
  };
}

function emptyCell(): GdsCell {
  const references = { single: new Map(), grids: new RecordList() };
  return { shapes: new Map(), references, skippedPaths: 0, names: [] };
}
const decoder = new TextDecoder();

/** Names can be padded with a zero. */
function readText(bytes: Uint8Array, start: number, end: number): string {
  let last = end;
  while (last > start && bytes[last - 1] === 0) last--;
  return decoder.decode(bytes.slice(start, last));
}

/** Reads GDS's own floating point format: sign, base-16 exponent, 56-bit fraction. */
function readReal(view: DataView, offset: number): number {
  const first = view.getUint8(offset);
  const high = view.getUint32(offset) & 0xffffff;
  const fraction = (high * 2 ** 32 + view.getUint32(offset + 4)) / 2 ** 56;
  return (first & 0x80 ? -1 : 1) * fraction * 16 ** ((first & 0x7f) - 64);
}
