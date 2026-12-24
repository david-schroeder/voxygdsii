/** A closed outline as x, y pairs in grid units. The first point is not repeated. */
export interface GdsPolygon {
  layer: number;
  datatype: number;
  points: Int32Array;
}

/** A cell placed inside another one: once, or as a grid. */
export interface GdsReference {
  name: string;
  /** Mirrored upside down. This happens before the rotation. */
  mirrored: boolean;
  /** Counterclockwise, in degrees. */
  angle: number;
  scale: number;
  x: number;
  y: number;
  columns: number;
  rows: number;
  /** From one column to the next, and from one row to the next. */
  columnStep: [x: number, y: number];
  rowStep: [x: number, y: number];
}

export interface GdsCell {
  /** Includes the paths, as one rectangle per segment. */
  polygons: GdsPolygon[];
  references: GdsReference[];
  /** Number of paths that are missing, because they are diagonal or have round ends. */
  skippedPaths: number;
}

export interface GdsFile {
  /** Size of one grid unit in nm. */
  nmPerUnit: number;
  cells: Map<string, GdsCell>;
}

/** A path that is being read. */
interface Path {
  width: number;
  type: number;
  /** How far the path reaches beyond its first and last point, for type 4. */
  extensions: [begin: number, end: number];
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
const ENDEL = 0x1100;
const BOX = 0x2d00;
const BOXTYPE = 0x2e02;
const ENDLIB = 0x0400;

/** How files in the newer OASIS format start. */
const OASIS = "%SEMI-OASIS";

/** Reads all cells with their polygons, paths and references to other cells. Skips labels. */
export function parseGds(buffer: ArrayBuffer): GdsFile {
  const view = new DataView(buffer);
  const decoder = new TextDecoder();
  const readText = (start: number, end: number) =>
    decoder.decode(new Uint8Array(buffer, start, end - start)).replace(/\0+$/, "");
  if (readText(0, Math.min(OASIS.length, view.byteLength)) === OASIS) {
    throw new Error("OASIS files are not supported yet. Convert it to GDSII first");
  }
  if (view.byteLength < 4 || view.getUint16(2) !== HEADER) {
    throw new Error("This is not a GDSII file");
  }
  const cells: GdsFile["cells"] = new Map();
  let nmPerUnit = 0;
  let cell: GdsCell = { polygons: [], references: [], skippedPaths: 0 };
  // The element that is being read. Paths use both `polygon` and `path`.
  let polygon: GdsPolygon | null = null;
  let path: Path | null = null;
  let reference: GdsReference | null = null;

  for (let offset = 0; offset + 4 <= view.byteLength;) {
    const length = view.getUint16(offset);
    const record = view.getUint16(offset + 2);
    const start = offset + 4;
    const end = offset + length;
    if (length < 4 || end > view.byteLength) throw new Error("The GDS file is damaged");
    offset = end;

    switch (record) {
      case UNITS:
        nmPerUnit = readReal(view, start + 8) * 1e9;
        break;
      case STRNAME:
        cell = { polygons: [], references: [], skippedPaths: 0 };
        cells.set(readText(start, end), cell);
        break;
      case BOUNDARY:
      case BOX:
        polygon = { layer: 0, datatype: 0, points: new Int32Array() };
        break;
      case PATH:
        polygon = { layer: 0, datatype: 0, points: new Int32Array() };
        path = { width: 0, type: 0, extensions: [0, 0] };
        break;
      case SREF:
      case AREF:
        reference = {
          ...{ name: "", mirrored: false, angle: 0, scale: 1, x: 0, y: 0, columns: 1, rows: 1 },
          ...{ columnStep: [0, 0], rowStep: [0, 0] },
        };
        break;
      case SNAME:
        if (reference) reference.name = readText(start, end);
        break;
      case COLROW:
        if (reference) reference.columns = view.getInt16(start);
        if (reference) reference.rows = view.getInt16(start + 2);
        break;
      case STRANS:
        if (reference) reference.mirrored = (view.getUint8(start) & 0x80) !== 0;
        break;
      case MAG:
        if (reference) reference.scale = readReal(view, start);
        break;
      case ANGLE:
        if (reference) reference.angle = readReal(view, start);
        break;
      case WIDTH:
        if (path) path.width = view.getInt32(start);
        break;
      case PATHTYPE:
        if (path) path.type = view.getInt16(start);
        break;
      case BGNEXTN:
        if (path) path.extensions[0] = view.getInt32(start);
        break;
      case ENDEXTN:
        if (path) path.extensions[1] = view.getInt32(start);
        break;
      case LAYER:
        if (polygon) polygon.layer = view.getInt16(start);
        break;
      case DATATYPE:
      case BOXTYPE:
        if (polygon) polygon.datatype = view.getInt16(start);
        break;
      case XY: {
        const points = new Int32Array((end - start) / 4);
        for (let i = 0; i < points.length; i++) points[i] = view.getInt32(start + i * 4);
        // In an outline, the last point repeats the first one.
        if (polygon) polygon.points = path ? points : points.subarray(0, -2);
        if (reference) setPosition(reference, points);
        break;
      }
      case ENDEL:
        if (path && polygon) addPath(cell, polygon, path);
        else if (polygon) cell.polygons.push(polygon);
        if (reference) cell.references.push(reference);
        polygon = null;
        path = null;
        reference = null;
        break;
      case ENDLIB:
        if (!nmPerUnit) throw new Error("The GDS file does not state its units");
        return { nmPerUnit, cells };
    }
  }
  throw new Error("The GDS file is cut off");
}

/** Takes the points of a reference: where it is and, for a grid, where the grid ends. */
function setPosition(reference: GdsReference, points: Int32Array): void {
  const [x, y, columnsX = x, columnsY = y, rowsX = x, rowsY = y] = points;
  const { columns, rows } = reference;
  Object.assign(reference, { x, y });
  reference.columnStep = [(columnsX - x) / columns, (columnsY - y) / columns];
  reference.rowStep = [(rowsX - x) / rows, (rowsY - y) / rows];
}

/** Adds a path to a cell as one rectangle per segment. */
function addPath(cell: GdsCell, { layer, datatype, points }: GdsPolygon, path: Path): void {
  const half = path.width / 2;
  const last = points.length - 4;
  const [begin, end] = path.type === 4 ? path.extensions : path.type === 2 ? [half, half] : [0, 0];
  const rectangles: Int32Array[] = [];
  let supported = path.type !== 1 && path.width > 0;
  for (let i = 0; i <= last; i += 2) {
    const [x0, y0, x1, y1] = points.subarray(i, i + 4);
    if (x0 !== x1 && y0 !== y1) supported = false;
    // Segments that meet in a corner overlap there.
    const before = i === 0 ? begin : half;
    const after = i === last ? end : half;
    const [dx, dy] = [Math.sign(x1 - x0), Math.sign(y1 - y0)];
    const xs = [x0 - dx * before - Math.abs(dy) * half, x1 + dx * after + Math.abs(dy) * half];
    const ys = [y0 - dy * before - Math.abs(dx) * half, y1 + dy * after + Math.abs(dx) * half];
    const [left, right] = xs.sort((a, b) => a - b);
    const [bottom, top] = ys.sort((a, b) => a - b);
    rectangles.push(Int32Array.of(left, bottom, right, bottom, right, top, left, top));
  }
  if (supported) rectangles.forEach((points) => cell.polygons.push({ layer, datatype, points }));
  else cell.skippedPaths++;
}

/** Reads GDS's own floating point format: sign, base-16 exponent, 56-bit fraction. */
function readReal(view: DataView, offset: number): number {
  const first = view.getUint8(offset);
  const high = view.getUint32(offset) & 0xffffff;
  const fraction = (high * 2 ** 32 + view.getUint32(offset + 4)) / 2 ** 56;
  return (first & 0x80 ? -1 : 1) * fraction * 16 ** ((first & 0x7f) - 64);
}
