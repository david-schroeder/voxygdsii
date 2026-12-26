import type { StoredMap } from "./coverage";
import type { LooseLayer } from "./loose-layers";

/** A layer with a map. */
export interface MappedLayer {
  /** Where it is in `Layout.loose`. */
  place: number;
  layer: LooseLayer;
  /** The map of the whole layout. */
  map: StoredMap;
  /** Whether this is a map of the highlighted net only. */
  isNet: boolean;
}

/** What each layer of a texture with maps has. Null for those that are free. */
export type MapPlaces = readonly (MappedLayer | null)[];

/**
 * Finds a layer of the texture for each map. Those that were there before stay where they are, so
 * that only the others have to be copied, which are at `added`. These get the free ones first.
 */
export function placeMaps(
  before: MapPlaces,
  wanted: MappedLayer[],
): { places: MapPlaces; added: number[] } {
  const maps = new Set(wanted.map(({ map }) => map));
  const places = before.map((own) => (own && maps.has(own.map) ? own : null));
  const present = new Set(places.map((own) => own?.map));
  const added: number[] = [];
  for (const layer of wanted) {
    if (present.has(layer.map)) continue;
    const free = places.indexOf(null);
    const place = free < 0 ? places.length : free;
    places[place] = layer;
    added.push(place);
  }
  return { places, added: added.sort((a, b) => a - b) };
}

/** Groups numbers that follow each other. They have to be in order. */
export function runsOf(numbers: number[]): { first: number; count: number }[] {
  const runs: { first: number; count: number }[] = [];
  for (const number of numbers) {
    const last = runs.at(-1);
    if (last && last.first + last.count === number) last.count++;
    else runs.push({ first: number, count: 1 });
  }
  return runs;
}

/** Makes sure that a texture has enough layers. If not, a larger one replaces it, with the same content. */
export function withLayers(device: GPUDevice, texture: GPUTexture, count: number): GPUTexture {
  const { label, width, height, depthOrArrayLayers, format, mipLevelCount, usage } = texture;
  if (depthOrArrayLayers >= count) return texture;
  const size = [width, height, count];
  const larger = device.createTexture({ label, size, format, mipLevelCount, usage });
  const encoder = device.createCommandEncoder();
  for (let mipLevel = 0; mipLevel < mipLevelCount; mipLevel++) {
    encoder.copyTextureToTexture({ texture, mipLevel }, { texture: larger, mipLevel }, [
      ...[width, height].map((v) => v >> mipLevel),
      depthOrArrayLayers,
    ]);
  }
  device.queue.submit([encoder.finish()]);
  texture.destroy();
  return larger;
}
