import asap7 from "./asap7.json";
import sg13g2 from "./sg13g2.json";
import { parseTech, type Tech } from "./tech";

export interface Pdk {
  id: string;
  tech: Tech;
  /** URL of the gzipped GDS file with the standard cells. */
  cells: string;
  /** The files may be missing. */
  designs: readonly Design[];
}

/** A placed and routed example. */
export interface Design {
  name: string;
  /** URL of the gzipped GDS file. */
  url: string;
}

/** The bundled PDKs. The first one is the default. */
export const PDKS: readonly Pdk[] = [
  {
    // The L, SL and SRAM libraries differ from this one only in threshold-voltage
    // markers. Every physical shape is the same, so one library covers all four.
    id: "asap7",
    tech: parseTech(asap7),
    cells: "/pdks/asap7/cells.gds.gz",
    designs: [{ name: "gcd", url: "/pdks/asap7/designs/gcd.gds.gz" }],
  },
  {
    id: "sg13g2",
    tech: parseTech(sg13g2),
    cells: "/pdks/sg13g2/cells.gds.gz",
    designs: [],
  },
];
