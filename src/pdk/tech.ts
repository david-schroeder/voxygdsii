/** The materials a layer can be made of. */
const MATERIALS = ["metal", "oxide", "polysilicon", "silicon"] as const;

/** A GDS layer number and datatype. */
export type GdsLayer = [layer: number, datatype: number];

/** Another drawn layer that shapes this one. */
export interface LayerRule {
  gds: GdsLayer;
  /** Widens the other layer's shapes by this many nm on the left and right first. */
  growX?: number;
}

/**
 * The evenly repeating lines that a layer's wires run along. Positions are those of the wires'
 * center lines, across the direction they run in.
 */
export interface Tracks {
  direction: "horizontal" | "vertical";
  /** Width of the wires. */
  width: number;
  /** The tracks repeat after this distance, starting from the layout's origin. */
  period: number;
  /** The positions within a period, in ascending order. */
  offsets: number[];
}

/** Largest number of tracks in a period. The shader has room for this many. */
export const MAX_OFFSETS = 16;

/** One physical layer. All lengths are in nm. */
export interface TechLayer {
  name: string;
  gds: GdsLayer;
  /** Metal fill is often drawn separately, to tell it from what the circuit needs. */
  fill?: GdsLayer;
  bottom: number;
  thickness: number;
  /** As `#rrggbb`. */
  color: string;
  material: (typeof MATERIALS)[number];
  /** Where the height comes from. */
  source: string;
  /** Only the parts inside this layer exist. */
  keepInside?: LayerRule;
  /** The parts inside this layer are removed. */
  cutBy?: LayerRule;
  /** For routing layers. Vias lie on the tracks of the metal above, so they name that layer. */
  tracks?: (Tracks | { of: string; width: number }) & { source: string };
}

/** What a pin of a standard cell can do. Clocks and resets are inputs, too. */
export const PIN_ROLES = ["output", "input", "clock", "reset"] as const;
export type PinRole = (typeof PIN_ROLES)[number];

/** The names of pins that have each role. Those of power aren't listed. */
export type Pins = Record<PinRole, string[]> & {
  /** Pins that do something else in some cells, by the name of the cell. */
  exceptions?: Record<string, Record<string, PinRole>>;
  /** Where the roles come from. */
  source: string;
};

/** Everything the viewer needs to know about a PDK, apart from its cells. */
export interface Tech {
  format: 1;
  name: string;
  version: string;
  license: string;
  /** The grid that standard cells are placed on, in nm. A row is one site tall. */
  site: { width: number; height: number };
  /** The layer that outlines the space a cell takes up in its row. */
  boundary: GdsLayer;
  /** Without this, nobody knows which way signals go. */
  pins?: Pins;
  layers: TechLayer[];
}

/** What a pin does. Null if the tech file doesn't tell. */
export function roleOf({ pins }: Tech, cell: string, pin: string): PinRole | null {
  if (!pins) return null;
  const role = PIN_ROLES.find((role) => pins[role].includes(pin));
  return pins.exceptions?.[cell]?.[pin] ?? role ?? null;
}
/** The tracks of a layer, or null if it is not a routing layer. */
export function tracksOf(tech: Tech, { tracks }: TechLayer): Tracks | null {
  if (!tracks) return null;
  if (!("of" in tracks)) return tracks;
  const metal = tech.layers.find(({ name }) => name === tracks.of)?.tracks;
  return metal && !("of" in metal) ? { ...metal, width: tracks.width } : null;
}

type Json = Record<string, unknown>;

/** Checks a tech file. Throws an error that names the layer and field at fault. */
export function parseTech(json: unknown): Tech {
  const tech = object(json, "Tech file");
  if (tech.format !== 1) throw new Error("Tech file: format must be 1");
  onlyKeys(
    tech,
    ["format", "name", "version", "license", "site", "boundary", "pins", "layers"],
    "Tech file",
  );
  for (const key of ["name", "version", "license"]) text(tech, key, "Tech file");
  const site = object(tech.site, "Tech file, site");
  onlyKeys(site, ["width", "height"], "Tech file, site");
  for (const key of ["width", "height"]) {
    if (number(site, key, "Tech file, site") <= 0) {
      throw new Error(`Tech file, site: ${key} must be positive`);
    }
  }
  gdsLayer(tech, "boundary", "Tech file");
  if (tech.pins !== undefined) checkPins(object(tech.pins, "Tech file, pins"), "Tech file, pins");

  const { layers } = tech;
  // The raytracer stores a layer's index in 8 bits, with one value for "nothing hit".
  if (!Array.isArray(layers) || layers.length === 0 || layers.length > 255) {
    throw new Error("Tech file: layers must be a list of 1 to 255 layers");
  }
  const names = new Set<string>();
  for (const [index, value] of layers.entries()) {
    const layer = object(value, `Layer ${index + 1}`);
    const name = text(layer, "name", `Layer ${index + 1}`);
    if (names.has(name)) throw new Error(`Layer "${name}" is defined twice`);
    names.add(name);
    checkLayer(layer, `Layer "${name}"`);
  }
  for (const layer of layers as TechLayer[]) {
    if (layer.tracks && !tracksOf(json as Tech, layer)) {
      throw new Error(`Layer "${layer.name}", tracks: of must name a layer with its own tracks`);
    }
  }
  return json as Tech;
}

function checkPins(pins: Json, where: string) {
  onlyKeys(pins, [...PIN_ROLES, "exceptions", "source"], where);
  text(pins, "source", where);
  const known = new Set<string>();
  for (const role of PIN_ROLES) {
    const names = pins[role];
    if (!Array.isArray(names) || !names.every((name) => typeof name === "string" && name)) {
      throw new Error(`${where}: ${role} must be a list of names`);
    }
    for (const name of names) {
      if (known.has(name)) throw new Error(`${where}: "${name}" is listed twice`);
      known.add(name);
    }
  }
  if (pins.exceptions === undefined) return;
  for (const [cell, own] of Object.entries(object(pins.exceptions, `${where}, exceptions`))) {
    for (const [pin, role] of Object.entries(object(own, `${where}, ${cell}`))) {
      if (PIN_ROLES.some((known) => known === role)) continue;
      throw new Error(`${where}, ${cell}: ${pin} must be one of ${PIN_ROLES.join(", ")}`);
    }
  }
}

function checkLayer(layer: Json, where: string) {
  const required = ["name", "gds", "bottom", "thickness", "color", "material", "source"];
  onlyKeys(layer, [...required, "fill", "keepInside", "cutBy", "tracks"], where);
  gdsLayer(layer, "gds", where);
  if (layer.fill !== undefined) gdsLayer(layer, "fill", where);
  number(layer, "bottom", where);
  if (number(layer, "thickness", where) <= 0) {
    throw new Error(`${where}: thickness must be positive`);
  }
  if (!/^#[0-9a-f]{6}$/i.test(text(layer, "color", where))) {
    throw new Error(`${where}: color must look like #39bfff`);
  }
  if (!MATERIALS.some((material) => material === layer.material)) {
    throw new Error(`${where}: material must be one of ${MATERIALS.join(", ")}`);
  }
  text(layer, "source", where);
  for (const key of ["keepInside", "cutBy"]) {
    if (layer[key] === undefined) continue;
    const rule = object(layer[key], `${where}, ${key}`);
    onlyKeys(rule, ["gds", "growX"], `${where}, ${key}`);
    gdsLayer(rule, "gds", `${where}, ${key}`);
    if (rule.growX !== undefined) number(rule, "growX", `${where}, ${key}`);
  }
  if (layer.tracks !== undefined) {
    checkTracks(object(layer.tracks, `${where}, tracks`), `${where}, tracks`);
  }
}

function checkTracks(tracks: Json, where: string) {
  text(tracks, "source", where);
  if (number(tracks, "width", where) <= 0) throw new Error(`${where}: width must be positive`);
  if (tracks.of !== undefined) {
    text(tracks, "of", where);
    return onlyKeys(tracks, ["of", "width", "source"], where);
  }
  onlyKeys(tracks, ["direction", "width", "period", "offsets", "source"], where);
  if (tracks.direction !== "horizontal" && tracks.direction !== "vertical") {
    throw new Error(`${where}: direction must be horizontal or vertical`);
  }
  const period = number(tracks, "period", where);
  const { offsets } = tracks;
  const valid =
    Array.isArray(offsets) &&
    offsets.length > 0 &&
    offsets.length <= MAX_OFFSETS &&
    offsets.every((v, i) => typeof v === "number" && v >= (i ? offsets[i - 1] : 0) && v < period);
  if (!valid) {
    throw new Error(`${where}: offsets must be 1 to ${MAX_OFFSETS} ascending positions`);
  }
}

function object(value: unknown, where: string): Json {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${where} must be an object`);
  }
  return value as Json;
}

function onlyKeys(value: Json, keys: string[], where: string) {
  const unknown = Object.keys(value).find((key) => !keys.includes(key));
  if (unknown) throw new Error(`${where}: unknown field "${unknown}"`);
}

function text(value: Json, key: string, where: string): string {
  const field = value[key];
  if (typeof field !== "string" || !field) throw new Error(`${where}: ${key} must be text`);
  return field;
}

function number(value: Json, key: string, where: string): number {
  const field = value[key];
  if (typeof field !== "number" || !Number.isFinite(field)) {
    throw new Error(`${where}: ${key} must be a number`);
  }
  return field;
}

function gdsLayer(value: Json, key: string, where: string) {
  const gds = value[key];
  const valid =
    Array.isArray(gds) && gds.length === 2 && gds.every((n) => Number.isInteger(n) && n >= 0);
  if (!valid) throw new Error(`${where}: ${key} must be [layer, datatype]`);
}
