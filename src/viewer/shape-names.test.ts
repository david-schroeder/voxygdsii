import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { expect, test } from "vitest";

import { parseGds } from "@/gds/parse";
import { gdsFile, named, reference } from "@/gds/test-file";
import { PDKS } from "@/pdk";

import { readDesign } from "./design";
import { NameFinder } from "./shape-names";
import { copyCell } from "./store-for-test";

const [{ tech, cells }] = PDKS;
const INVERTER = "INVx1_ASAP7_75t_R";
const library = parseGds(gunzipSync(readFileSync(`public${cells}`)));

test("finds the names of all instances, also in turned blocks", () => {
  const placesIn = (columns: number, rows: number) =>
    Array.from({ length: columns * rows }, (_, i) => {
      const [x, row] = [(i % columns) * 648, Math.floor(i / columns)];
      const mirrored = row % 2 === 1;
      return { name: `u_${i}`, x, y: (row + (mirrored ? 1 : 0)) * 1080, mirrored };
    });
  const place = ({ name, x, y, mirrored }: ReturnType<typeof placesIn>[number]) =>
    named(name, reference(INVERTER, x, y, { mirrored }));
  const [outside, inside] = [placesIn(60, 50), placesIn(5, 4)];
  // The second block is turned by half.
  const blocks = [
    named("left", reference("block", 0, 108_000)),
    named("right", reference("block", 38_880, 112_320, { angle: 180 })),
  ];
  const top = [...outside.map(place), ...blocks];
  const gds = parseGds(gdsFile({ block: inside.map(place), top }, library.nmPerUnit));
  copyCell(library, INVERTER, gds);
  const { layout } = readDesign(gds, tech);
  const finder = new NameFinder(layout.names!, tech);
  const [left, bottom] = layout.origin;
  const nameAt = (x: number, y: number, mirrored: boolean, quarterTurns = 0) =>
    finder.instanceAt(INVERTER, { x: x - left, y: y - bottom, mirrored, quarterTurns });

  const all = (of: typeof outside) => of.map(({ name }) => name);
  expect(outside.map(({ x, y, mirrored }) => nameAt(x, y, mirrored))).toEqual(all(outside));
  expect(inside.map(({ x, y, mirrored }) => nameAt(x, 108_000 + y, mirrored))).toEqual(
    all(inside).map((name) => `left/${name}`),
  );
  expect(inside.map(({ x, y, mirrored }) => nameAt(38_880 - x, 112_320 - y, mirrored, 2))).toEqual(
    all(inside).map((name) => `right/${name}`),
  );

  // There has to be the same cell, at the same place and turned in the same way.
  expect(nameAt(0, 0, true)).toBeNull();
  expect(nameAt(1, 0, false)).toBeNull();
  expect(finder.instanceAt("other", { x: 0, y: 0, mirrored: false, quarterTurns: 0 })).toBeNull();
});
