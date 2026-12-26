import { existsSync, readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { describe, expect, test } from "vitest";

import { parseGds } from "@/gds/parse";
import { gdsFile, rect, reference } from "@/gds/test-file";
import { PDKS } from "@/pdk";

import { sortDesign } from "./design";
import { bitsOf, TILE_BITS, TILE_SIZE, unpackWire, type PackedBatch } from "./loose-layers";
import { cutJob, joinParts, packLayer, splitLayer, type LayerJob } from "./pack-layer";

const [{ tech, designs }] = PDKS;

/** All that is in the tiles, in an order that doesn't depend on the batches. */
function contentsOf(batches: PackedBatch[]): string[] {
  return batches
    .flatMap(({ grid: { binBits, tracks }, batch: { tiles, wires, boxes } }) => {
      const perTile = tracks?.perTile ?? 1;
      const columnBits = TILE_BITS - binBits;
      const nameOf = (place: number) => `${tiles[place * 2]}/${tiles[place * 2 + 1]}`;
      const all: string[] = [];
      for (let i = 0; i < (wires?.length ?? 0); i += 2) {
        const { track, ...wire } = unpackWire(wires![i], wires![i + 1]);
        const place = Math.floor(track / perTile);
        all.push([nameOf(place), track % perTile, ...Object.values(wire)].join());
      }
      for (let i = 0; i < (boxes?.pieces.length ?? 0); i += 2) {
        const { pieces, keys, indexBits } = boxes!;
        const row = bitsOf(keys[i], keys[i + 1], indexBits + columnBits, 32);
        const place = row >> columnBits;
        const bin = [binBits, row % 2 ** columnBits];
        all.push([nameOf(place), ...bin, pieces[i], pieces[i + 1]].join());
      }
      return all;
    })
    .sort();
}

/** Packs a layer at once, or in parts. */
function pack(job: LayerJob, mostHeld?: number) {
  const split = mostHeld ? splitLayer(job, mostHeld) : null;
  const batches: PackedBatch[] = [];
  const packed = (split?.parts ?? [undefined]).map((part) => {
    const shares = [0];
    const own = split && part ? cutJob(split, part) : job;
    const packer = packLayer(own, part, (share) => shares.push(share));
    let next = packer.next();
    for (; !next.done; next = packer.next()) batches.push(next.value);
    // Whoever waits for it sees that it goes on, and never back.
    expect(shares.length).toBeGreaterThan(1);
    expect(shares).toEqual(shares.toSorted((a, b) => a - b));
    expect(shares.at(-1)).toBeLessThanOrEqual(1);
    return next.value;
  });
  return {
    ...{ count: packed.length, packed: joinParts(packed, split?.slantedCount) },
    contents: contentsOf(batches),
  };
}

describe("packLayer", () => {
  function expectSameInParts(jobs: LayerJob[], mostHeld: number) {
    let most = 0;
    for (const job of jobs) {
      const [whole, cut] = [pack(job), pack(job, mostHeld)];
      expect(whole.count).toBe(1);
      expect(cut.packed.slantedCount).toBe(whole.packed.slantedCount);
      const { sums, ...counts } = cut.packed.stats;
      expect(whole.packed.stats).toMatchObject(counts);
      // Large numbers that are added up in another order.
      for (const i of [0, 1, 2]) {
        expect(sums[i] / whole.packed.stats.sums[i]).toBeCloseTo(1, 12);
      }
      expect(cut.contents).toEqual(whole.contents);
      most = Math.max(most, cut.count);
    }
    return most;
  }

  test("splits copies of a block evenly", () => {
    // The places of the copies follow each other, so that a regular sample would miss most.
    const block = Array.from({ length: 5000 }, (_, i) =>
      rect(20, 0, i * 20, 30 + (i % 7), i * 20 + 9),
    );
    const places = Array.from({ length: 64 }, (_, i) =>
      reference("block", (i % 8) * 270_000, Math.floor(i / 8) * 270_000),
    );
    const { jobs } = sortDesign(parseGds(gdsFile({ block, top: places }, 0.25)), tech);
    const { parts } = splitLayer(jobs[0], 80_000)!;
    // All 320,000 shapes have one piece, or two on the edge of a bin.
    expect(parts.length).toBeLessThan(8);
    const counts = parts.map((part) => {
      const batches = [...packLayer(cutJob(splitLayer(jobs[0], 80_000)!, part), part)];
      return batches.reduce((sum, { batch }) => sum + batch.boxes!.pieces.length / 2, 0);
    });
    expect(Math.max(...counts)).toBeLessThan(100_000);
  });

  test("gets the same in one go and in parts", () => {
    const nm = (value: number) => value * 4;
    const box = (layer: number, x: number, y: number, width: number, height: number) =>
      rect(layer, nm(x), nm(y), nm(x + width), nm(y + height));
    // Four blocks of 60 um, which reach over the edges of the tiles, with rows of vias, wires and
    // boxes that are off the tracks.
    const block = Array.from({ length: 150 }, (_, i) => [
      box(20, (i * 7919) % 50_000, 36 + i * 360, 900 + i * 50, 18),
      box(20, (i * 6101) % 50_000, 40 + i * 360, 700, 18),
    ]).flat();
    const vias = Array.from({ length: 40 }, (_, i) => box(21, i * 36, 0, 18, 18));
    const rows = Array.from({ length: 100 }, (_, i) =>
      reference("vias", nm((i * 4327) % 55_000), nm(i * 540)),
    );
    const places = [
      [0, 0],
      [60_480, 0],
      [0, 60_480],
      [60_480, 60_480],
    ].map(([x, y]) => reference("block", nm(x), nm(y)));
    const cells = { vias, block: [...block, ...rows], top: places };
    const { jobs } = sortDesign(parseGds(gdsFile(cells, 0.25)), tech);
    expect(jobs).toHaveLength(2);
    expect(expectSameInParts(jobs, 150)).toBeGreaterThan(3);
  });

  test("covers the same in parts if other layers cut this one", () => {
    // Long fins with active areas of different sizes on them. Pieces can be split differently
    // where a part ends, so compare the area that they cover.
    const nm = (value: number) => value * 4;
    const box = (layer: number, x: number, y: number, width: number, height: number) =>
      rect(layer, nm(x), nm(y), nm(x + width), nm(y + height));
    const fins = Array.from({ length: 300 }, (_, i) => box(2, -40_000, i * 540, 170_000, 7));
    const areas = Array.from({ length: 1200 }, (_, i) =>
      box(11, ((i * 7919) % 160_000) - 40_000, ((i * 6101) % 300) * 540 - 20, 200 + (i % 900), 60),
    );
    const { jobs } = sortDesign(parseGds(gdsFile({ top: [...fins, ...areas] }, 0.25)), tech);
    const job = jobs.find(({ layer }) => tech.layers[layer].name === "Fin")!;
    const areaIn = (contents: string[]) => {
      const byBin = new Map<string, number>();
      for (const piece of contents) {
        const [tile, bits, row, low, high] = piece.split(",");
        const binBits = Number(bits);
        // Its corners, and the column of the bin after a bit for fill.
        const [x0, y0, x1, y1] = [0, 1, 2, 3].map((i) =>
          bitsOf(Number(low), Number(high), i * binBits, binBits),
        );
        const column = bitsOf(Number(low), Number(high), 4 * binBits + 1, TILE_BITS - binBits);
        const bin = [tile, bits, row, column].join();
        byBin.set(bin, (byBin.get(bin) ?? 0) + (x1 + 1 - x0) * (y1 + 1 - y0));
      }
      return byBin;
    };
    const [whole, cut] = [pack(job), pack(job, 700)];
    expect(cut.count).toBeGreaterThan(3);
    expect(areaIn(whole.contents).size).toBeGreaterThan(400);
    expect(areaIn(cut.contents)).toEqual(areaIn(whole.contents));
  });

  // Has cells that hide some shapes.
  const path = `public${designs[0].url}`;
  test.skipIf(!existsSync(path))("does so for gcd", () => {
    const { jobs } = sortDesign(parseGds(gunzipSync(readFileSync(path))), tech);
    expect(expectSameInParts(jobs, 500)).toBeGreaterThan(1);
  });
});

test("tiles are 65.5 um wide in ASAP7", () => {
  expect(TILE_SIZE * 0.25).toBe(65_536);
});
