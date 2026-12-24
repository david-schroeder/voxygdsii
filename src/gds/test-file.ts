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
export const END_OF_ELEMENT = record(0x1100);
export const END = record(0x0400);

export const xy = (...points: Points) => record(0x1003, ...integers(...points));
export const cellStart = (name: string) => record(0x0606, ...text(name));
export const nameOf = (name: string) => record(0x1206, ...text(name));

/** An outline. The first point must not be repeated. */
export const polygon = (layer: number, datatype: number, points: Points) => [
  ...[record(0x0800), record(0x0d02, 0, layer), record(0x0e02, 0, datatype)].flat(),
  ...[xy(...points, points[0], points[1]), END_OF_ELEMENT].flat(),
];
export const rect = (layer: number, x0: number, y0: number, x1: number, y1: number) =>
  polygon(layer, 0, [x0, y0, x1, y0, x1, y1, x0, y1]);

export const bytesOf = (...records: number[][]) => new Uint8Array(records.flat());
/** A whole file. The records of a cell come after its name. */
export const gdsFile = (cells: Record<string, number[][]>) =>
  bytesOf(
    ...[HEADER, UNITS],
    ...Object.entries(cells).flatMap(([name, records]) => [cellStart(name), ...records]),
    END,
  );
