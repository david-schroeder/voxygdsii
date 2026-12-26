import { LAYER_TAG_BITS, layerKey } from "@/gds/parse";
import type { Tech } from "@/pdk/tech";

/**
 * The indices of layers, given by their keys, or -1 for those that aren't drawn. Labels often have a
 * datatype of their own, so all others with the number of a layer that conducts belong to it.
 */
export function layersFor(keys: number[], { layers }: Tech): number[] {
  return keys.map((key) => {
    const own = layers.findIndex(({ gds, fill }) =>
      [gds, ...(fill ? [fill] : [])].some((drawn) => layerKey(...drawn) === key),
    );
    if (own >= 0) return own;
    return layers.findIndex(
      ({ gds, material }) =>
        gds[0] === Math.floor(key / layerKey(1, 0)) &&
        (material === "metal" || material === "polysilicon"),
    );
  });
}

const TAG = 2 ** LAYER_TAG_BITS - 1;

/** Takes a point with a name apart, given its first two numbers in `Names.shapes`. */
export function namedPoint(first: number, second: number): { key: number; x: number; y: number } {
  return {
    key: (first & TAG) | ((second & TAG) << LAYER_TAG_BITS),
    x: first >> LAYER_TAG_BITS,
    y: second >> LAYER_TAG_BITS,
  };
}
