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

/** One physical layer. All lengths are in nm. */
export interface TechLayer {
  name: string;
  gds: GdsLayer;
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
}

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
  layers: TechLayer[];
}

type Json = Record<string, unknown>;

/** Checks a tech file. Throws an error that names the layer and field at fault. */
export function parseTech(json: unknown): Tech {
  const tech = object(json, "Tech file");
  if (tech.format !== 1) throw new Error("Tech file: format must be 1");
  onlyKeys(
    tech,
    ["format", "name", "version", "license", "site", "boundary", "layers"],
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
  return json as Tech;
}

function checkLayer(layer: Json, where: string) {
  const required = ["name", "gds", "bottom", "thickness", "color", "material", "source"];
  onlyKeys(layer, [...required, "keepInside", "cutBy"], where);
  gdsLayer(layer, "gds", where);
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
