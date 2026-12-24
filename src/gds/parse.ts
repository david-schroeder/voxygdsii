/** A closed outline as x, y pairs in grid units. The first point is not repeated. */
export interface GdsPolygon {
  layer: number;
  datatype: number;
  points: Int32Array;
}

export interface GdsFile {
  /** Size of one grid unit in nm. */
  nmPerUnit: number;
  cells: Map<string, GdsPolygon[]>;
}

// Record type and data type, as they appear in the file.
const UNITS = 0x0305;
const STRNAME = 0x0606;
const BOUNDARY = 0x0800;
const PATH = 0x0900;
const SREF = 0x0a00;
const AREF = 0x0b00;
const LAYER = 0x0d02;
const DATATYPE = 0x0e02;
const XY = 0x1003;
const ENDEL = 0x1100;
const BOX = 0x2d00;
const BOXTYPE = 0x2e02;
const ENDLIB = 0x0400;

/**
 * Reads the polygons of every cell. Labels are skipped. Paths and references to
 * other cells are not supported yet and throw, so that no geometry goes missing
 * unnoticed.
 */
export function parseGds(buffer: ArrayBuffer): GdsFile {
  const view = new DataView(buffer);
  const cells: GdsFile["cells"] = new Map();
  let nmPerUnit = 0;
  let cellName = "";
  let cell: GdsPolygon[] = [];
  let polygon: GdsPolygon | null = null;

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
        cellName = new TextDecoder().decode(new Uint8Array(buffer, start, end - start));
        cellName = cellName.replace(/\0+$/, "");
        cell = [];
        cells.set(cellName, cell);
        break;
      case BOUNDARY:
      case BOX:
        polygon = { layer: 0, datatype: 0, points: new Int32Array() };
        break;
      case PATH:
      case SREF:
      case AREF:
        throw new Error(`Cell ${cellName} uses paths or other cells, which is not supported yet`);
      case LAYER:
        if (polygon) polygon.layer = view.getInt16(start);
        break;
      case DATATYPE:
      case BOXTYPE:
        if (polygon) polygon.datatype = view.getInt16(start);
        break;
      case XY:
        if (polygon) {
          // The last point repeats the first one.
          polygon.points = new Int32Array((end - start) / 4 - 2);
          for (let i = 0; i < polygon.points.length; i++) {
            polygon.points[i] = view.getInt32(start + i * 4);
          }
        }
        break;
      case ENDEL:
        if (polygon) cell.push(polygon);
        polygon = null;
        break;
      case ENDLIB:
        if (!nmPerUnit) throw new Error("The GDS file does not state its units");
        return { nmPerUnit, cells };
    }
  }
  throw new Error("The GDS file is cut off");
}

/** Reads GDS's own floating point format: sign, base-16 exponent, 56-bit fraction. */
function readReal(view: DataView, offset: number): number {
  const first = view.getUint8(offset);
  const high = view.getUint32(offset) & 0xffffff;
  const fraction = (high * 2 ** 32 + view.getUint32(offset + 4)) / 2 ** 56;
  return (first & 0x80 ? -1 : 1) * fraction * 16 ** ((first & 0x7f) - 64);
}
