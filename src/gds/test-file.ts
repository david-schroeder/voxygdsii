// Writes GDSII files for tests.

type Points = readonly number[];

export const record = (type: number, ...data: number[]) => [
  ...[(4 + data.length) >> 8, (4 + data.length) & 0xff, type >> 8, type & 0xff],
  ...data,
];
export const integers = (...numbers: number[]) =>
  numbers.flatMap((n) => [n >> 24, n >> 16, n >> 8, n].map((byte) => byte & 0xff));
const text = (value: string) => {
  const bytes = [...new TextEncoder().encode(value)];
  return bytes.length % 2 === 0 ? bytes : [...bytes, 0];
};

export const HEADER = record(0x0002, 2, 88);
/** 0.001 user units and 1e-9 m per grid unit, copied from a real file. */
export const UNITS = record(
  0x0305,
  ...[0x3e, 0x41, 0x89, 0x37, 0x4b, 0xc6, 0xa7, 0xf0],
  ...[0x39, 0x44, 0xb8, 0x2f, 0xa0, 0x9b, 0x5a, 0x54],
);
/** A number in the format of GDSII: sign, base-16 exponent, 56-bit fraction. */
const real = (value: number) => {
  let [fraction, exponent] = [Math.abs(value), 64];
  while (fraction >= 1) [fraction, exponent] = [fraction / 16, exponent + 1];
  while (fraction > 0 && fraction < 1 / 16) [fraction, exponent] = [fraction * 16, exponent - 1];
  const bytes = [exponent | (value < 0 ? 0x80 : 0)];
  for (let i = 0; i < 7; i++) {
    fraction *= 256;
    bytes.push(Math.floor(fraction));
    fraction %= 1;
  }
  return bytes;
};
export const END_OF_ELEMENT = record(0x1100);
export const END = record(0x0400);

export const xy = (...points: Points) => record(0x1003, ...integers(...points));
export const cellEnd = record(0x0700);
export const cellStart = (name: string) => record(0x0606, ...text(name));
export const nameOf = (name: string) => record(0x1206, ...text(name));

/** An outline. The first point must not be repeated. */
export const polygon = (layer: number, datatype: number, points: Points) => [
  ...[record(0x0800), record(0x0d02, 0, layer), record(0x0e02, 0, datatype)].flat(),
  ...[xy(...points, points[0], points[1]), END_OF_ELEMENT].flat(),
];
export const rect = (layer: number, x0: number, y0: number, x1: number, y1: number) =>
  polygon(layer, 0, [x0, y0, x1, y0, x1, y1, x0, y1]);

/** Gives an element a name, like OpenROAD does. */
export const named = (name: string, element: readonly number[]) => [
  ...element.slice(0, -END_OF_ELEMENT.length),
  ...[record(0x2b02, 0, 1), record(0x2c06, ...text(name)), END_OF_ELEMENT].flat(),
];

/** A name without a shape, at a place. */
export const label = (layer: number, texttype: number, x: number, y: number, name: string) => [
  ...[record(0x0c00), record(0x0d02, 0, layer), record(0x1602, 0, texttype), xy(x, y)].flat(),
  ...[record(0x1906, ...text(name)), END_OF_ELEMENT].flat(),
];

interface Reference {
  mirrored?: boolean;
  /** In degrees. */
  angle?: number;
  scale?: number;
  /** Columns, rows, and how far apart they are. */
  grid?: [columns: number, rows: number, stepX: number, stepY: number];
}
export const reference = (name: string, x: number, y: number, options: Reference = {}) => {
  const { mirrored = false, angle = 0, scale = 1, grid } = options;
  const turns = [record(0x1a01, mirrored ? 0x80 : 0, 0), record(0x1b05, ...real(scale))];
  const start = [record(grid ? 0x0b00 : 0x0a00), nameOf(name), ...turns];
  const shape = [record(0x1c05, ...real(angle))];
  if (!grid) return [...start, ...shape, xy(x, y), END_OF_ELEMENT].flat();
  const [columns, rows, stepX, stepY] = grid;
  shape.push(record(0x1302, columns >> 8, columns & 0xff, rows >> 8, rows & 0xff));
  shape.push(xy(x, y, x + columns * stepX, y, x, y + rows * stepY));
  return [...start, ...shape, END_OF_ELEMENT].flat();
};

export const bytesOf = (...records: number[][]) => new Uint8Array(records.flat());
/** A whole file. The records of a cell come after its name. */
export const gdsFile = (cells: Record<string, number[][]>, nmPerUnit = 1) =>
  bytesOf(
    ...[HEADER, record(0x0305, ...real(0.001), ...real(nmPerUnit * 1e-9))],
    ...Object.entries(cells).flatMap(([name, records]) => [cellStart(name), ...records]),
    END,
  );
