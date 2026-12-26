import { describe, expect, test } from "vitest";

import { BinChooser, type BinBits } from "./bins";

const BITS = 18;
const SIZE = 2 ** BITS;
type Box = [x0: number, y0: number, x1: number, y1: number];

/** Counts the pieces that boxes are cut into, and the most and average number of them in used bins. */
function count(boxes: Box[], [x, y]: BinBits) {
  const bins = new Map<number, number>();
  for (const [x0, y0, x1, y1] of boxes) {
    for (let row = y0 >> y; row * 2 ** y < y1; row++) {
      for (let column = x0 >> x; column * 2 ** x < x1; column++) {
        const bin = row * SIZE + column;
        bins.set(bin, (bins.get(bin) ?? 0) + 1);
      }
    }
  }
  const pieces = [...bins.values()].reduce((sum, own) => sum + own, 0);
  return { pieces, average: pieces / bins.size };
}

const choose = (boxes: Box[], chooser = new BinChooser(9, BITS, 1000)) =>
  chooser.choose(Uint32Array.from(boxes.flat()), null);
const turned = (boxes: Box[]) => boxes.map(([x0, y0, x1, y1]): Box => [y0, x0, y1, x1]);

describe("bins", () => {
  // Straps of 80 nm all over the tile, about 1 um apart.
  const straps = Array.from({ length: 60 }, (_, i): Box => [0, i * 4320, SIZE, i * 4320 + 320]);

  test("are as long as straps", () => {
    const bins = choose(straps);
    expect(bins[0]).toBeGreaterThan(bins[1] + 3);
    const { pieces, average } = count(straps, bins);
    // With square bins, there would be 32 to 64 per strap.
    expect(pieces).toBeLessThan(60 * 5);
    expect(average).toBeLessThan(1.5);

    const upright = choose(turned(straps));
    expect(upright[1]).toBeGreaterThan(upright[0] + 3);
    expect(count(turned(straps), upright).pieces).toBeLessThan(60 * 20);
  });

  test("have about one shape each where a tile is most crowded", () => {
    for (const pitch of [600, 1100, 2500, 9000]) {
      const side = Math.floor(30_000 / pitch);
      const crowd = Array.from({ length: side ** 2 }, (_, i): Box => {
        const [x, y] = [100_000 + (i % side) * pitch, 50_000 + Math.floor(i / side) * pitch];
        return [x, y, x + pitch / 3, y + pitch / 4];
      });
      const bins = choose(crowd);
      const { average } = count(crowd, bins);
      expect(average).toBeLessThan(2);
      // Unless they are as small as they can be, larger ones would have too many.
      const area = 2 ** (bins[0] + bins[1]);
      expect(Math.max(area, 2 ** 18)).toBeGreaterThan(pitch ** 2 / 8);
    }
  });

  test("are large if there is little", () => {
    const [x, y] = choose([[5000, 5000, 5100, 5100]]);
    expect(x + y).toBeGreaterThan(24);
    // Both numbers of a piece have to be enough for any bin, and maps have at least one.
    expect(x + 2 * y).toBeLessThanOrEqual(41);
  });

  test("are small for many wires, and large for few", () => {
    const wires = (count: number) => {
      const sums = { along: 0, width: 72, length: count * 1000, ends: count * 2 } as const;
      return new BinChooser(9, BITS, 1000).choose(new Uint32Array(), sums);
    };
    const [few, many] = [wires(10), wires(50_000)];
    expect(few[0] + few[1]).toBeGreaterThan(24);
    expect(many[0] + many[1]).toBeLessThan(22);
    expect(wires(10_000_000)).toEqual([9, 9]);
  });

  test("have few different shapes on a layer", () => {
    const chooser = new BinChooser(9, BITS, 1000);
    const kinds = Array.from({ length: 40 }, (_, i) =>
      choose(straps.slice(0, 40 + (i % 20)), chooser).join(),
    );
    expect(new Set(kinds).size).toBeLessThan(3);
  });
});
