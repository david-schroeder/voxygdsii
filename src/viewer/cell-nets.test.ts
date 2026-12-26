import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { expect, test } from "vitest";

import { parseGds } from "@/gds/parse";
import { PDKS } from "@/pdk";
import { roleOf } from "@/pdk/tech";

import { packCells } from "./cell-library";
import { CellNets, NO_RAIL } from "./cell-nets";
import { LayoutBuilder } from "./layout";
import { PlacedShapes } from "./placed-shapes";
import { storeForTest } from "./store-for-test";

test.each(PDKS)("knows the pins of all cells in $id", ({ tech, cells }) => {
  const library = packCells(parseGds(gunzipSync(readFileSync(`public${cells}`))), tech);
  const builder = new LayoutBuilder(library);
  let site = 0;
  for (const info of library.cells.values()) {
    builder.addCell(info, 0, site, false, false);
    site += info.sites;
  }
  const layout = builder.finish();
  const shapes = new PlacedShapes(storeForTest({ layout, batches: new Map(), inMacros: [] }));
  const inCells = new CellNets(shapes);
  let driven = 0;
  for (const { name, info } of shapes.kinds) {
    const { nets } = inCells.of(info.index);
    const labels = new Set(info.pins.map((pin) => pin.name));
    const signals = [...labels].filter((pin) => roleOf(tech, name, pin));
    const onNets = nets.flatMap(({ pin, role }) => (role ? [pin] : []));
    // Each is on one net, and no two of them are on the same.
    expect([name, ...onNets.toSorted()]).toEqual([name, ...signals.toSorted()]);
    for (const { pin, role, rail } of nets) {
      if (rail !== NO_RAIL) expect([name, role]).toEqual([name, null]);
      if (role === "output") driven++;
      if (pin) expect(labels).toContain(pin);
    }
  }
  expect(driven).toBeGreaterThan(80);
});
