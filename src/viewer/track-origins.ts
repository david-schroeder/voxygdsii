import type { Tracks } from "@/pdk/tech";

import { copiesOf, countRects, turnBox, type Drawing } from "./drawings";
import { TILE_SIZE, type TileArea, type TileTracks, type TrackOrigins } from "./loose-layers";

/** About how many wires to look at. */
const SAMPLE = 2.5e5;
/** The most origins for a layer. Tiles with different ones can't be sorted together. */
const MOST_ORIGINS = 6;
/** Another origin has to bring this share of all wires onto tracks, and so many of them. */
const LEAST_SHARE = 0.01;
const LEAST_WIRES = 20_000;

/**
 * Finds out where tracks have to begin so that the most wires are on them. `corner` is what positions count
 * from in the end. `usual` is where the PDK has them, which wins if no other place is better.
 */
export function findOrigins(
  { tracks, origin: usual }: TileTracks,
  drawings: Drawing[],
  corner: { x: number; y: number },
  area: TileArea,
): TrackOrigins {
  const { period, offsets, width } = tracks;
  const only = { list: [usual], ofTile: null };
  // The shaders only know whole numbers.
  if (!Number.isInteger(period)) return only;
  const phaseOf = (position: number) => position - Math.floor(position / period) * period;
  /** By tile, how many wires have their lower edge at each place within a period. */
  const tiles = new Map<number, Map<number, number>>();
  const isHorizontal = tracks.direction === "horizontal";
  const step = sampleWires(drawings, tracks, (x, y) => {
    const [left, bottom] = [x - corner.x, y - corner.y];
    const column = Math.floor(left / TILE_SIZE) - area.x;
    const row = Math.floor(bottom / TILE_SIZE) - area.y;
    const tile = row * area.columns + column;
    let own = tiles.get(tile);
    if (!own) tiles.set(tile, (own = new Map()));
    const phase = phaseOf(isHorizontal ? bottom : left);
    own.set(phase, (own.get(phase) ?? 0) + 1);
  });
  const edges = offsets.map((offset) => offset - width / 2);
  const onTracks = (phases: Map<number, number>, origin: number) =>
    edges.reduce((sum, edge) => sum + (phases.get(phaseOf(origin + edge)) ?? 0), 0);
  const all = new Map<number, number>();
  for (const phases of tiles.values()) {
    for (const [phase, count] of phases) all.set(phase, (all.get(phase) ?? 0) + count);
  }
  const total = [...all.values()].reduce((sum, count) => sum + count, 0);
  const least = Math.max(total * LEAST_SHARE, LEAST_WIRES / step);

  // Those that bring the most wires onto tracks that aren't on any yet, one after the other.
  const possible = new Set([...all.keys()].flatMap((phase) => edges.map((edge) => phase - edge)));
  const known = new Map<number, Map<number, number>>();
  for (const origin of new Set([usual, ...possible].map(phaseOf))) {
    if (!Number.isInteger(origin)) continue;
    // Skip those that can't be worth it.
    if (origin !== phaseOf(usual) && onTracks(all, origin) < least) continue;
    const inTiles = [...tiles].map(([tile, phases]) => [tile, onTracks(phases, origin)] as const);
    known.set(origin, new Map(inTiles));
  }
  const best = new Map<number, { count: number; origin: number }>();
  const list: number[] = [];
  const gainOf = (counts: Map<number, number>) => {
    let gain = 0;
    for (const [tile, count] of counts) gain += Math.max(count - (best.get(tile)?.count ?? 0), 0);
    return gain;
  };
  while (list.length < MOST_ORIGINS) {
    let [most, chosen] = [list.length === 0 ? -1 : least, NaN];
    for (const [origin, counts] of known) {
      const gain = gainOf(counts);
      // The usual one comes first, so another has to be better than that.
      if (gain > most) [most, chosen] = [gain, origin];
    }
    const counts = known.get(chosen);
    if (!counts) break;
    for (const [tile, count] of counts) {
      if (count > (best.get(tile)?.count ?? 0)) best.set(tile, { count, origin: list.length });
    }
    list.push(chosen);
  }
  if (list.length === 1) return { list, ofTile: null };
  const ofTile = new Uint8Array(area.columns * area.rows);
  for (const [tile, { origin }] of best) ofTile[tile] = origin;
  return { list, ofTile };
}

/**
 * Visits the lower left corners of some shapes that are as wide as wires, spread over all of them. Returns
 * how many shapes each of them stands for.
 */
function sampleWires(
  drawings: Drawing[],
  { direction, width }: Tracks,
  visit: (x: number, y: number) => void,
): number {
  const across = direction === "horizontal" ? 1 : 0;
  const step = Math.max(countRects(drawings) / SAMPLE, 1);
  // Shapes often repeat in a regular order. Equal steps could miss some of them all the time, so take
  // random ones. They are the same every time.
  let random = 1;
  const nextRandom = () => (random = (random * 48271) % 0x7fffffff) / 0x7fffffff;
  let left = 0;
  for (const drawing of drawings) {
    const { rects, places, orientation } = drawing;
    const copies = copiesOf(drawing);
    for (const chunk of rects) {
      for (let i = 0; i < chunk.length; i += 4) {
        left += copies;
        if (left < step) continue;
        const count = Math.floor(left / step);
        left -= count * step;
        const box = turnBox(orientation, chunk, i);
        if (box[across + 2] - box[across] !== width) continue;
        let [list, first] = [0, 0];
        for (let k = 0; k < count; k++) {
          const place = Math.min(Math.floor(((k + nextRandom()) / count) * copies), copies - 1);
          while (place - first >= places[list].length / 2) first += places[list++].length / 2;
          const at = (place - first) * 2;
          visit(box[0] + places[list][at], box[1] + places[list][at + 1]);
        }
      }
    }
  }
  return step;
}
