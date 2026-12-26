import type { CoverageMapper, StoredMap } from "./coverage";
import {
  MOST_NETS,
  NET_SHIFT,
  type BatchGrid,
  type LayerGrid,
  type TileArea,
} from "./loose-layers";
import { COPY_NUMBERS, type Macro } from "./macros";
import { binsPerTile, checkSize, type ShapesOnGpu } from "./sorter";
import type { StoredLayout, StoredTiles } from "./stored-layout";

/** What a net has on a layer in some tiles, sorted like the shapes of the layer. */
interface PickedShapes {
  grid: BatchGrid;
  /** The place of each tile. */
  tiles: Int32Array<ArrayBuffer>;
  wires: PickedList | null;
  boxes: PickedList | null;
}

interface PickedList {
  starts: Uint32Array<ArrayBuffer>;
  shapes: Uint32Array<ArrayBuffer>;
}

/** Copies of a macro where the same numbers stand for the net. */
interface Variant extends Pick<Macro, "extent" | "copies"> {
  macro: number;
  mask: number;
}

/**
 * Draws maps of which share of each square a large net covers, like those of all shapes that the layout
 * has already. `layers` are indices into `Layout.loose`, and `masks` those of `NetMarks`. Where the net
 * has nothing on a layer, the map is null. Ends early if `isOutdated` says so.
 */
export async function drawNetMaps(
  device: GPUDevice,
  mapper: CoverageMapper,
  { layout, tiles, loose, macros, maps: plan }: StoredLayout,
  masks: Uint8Array,
  layers: number[],
  isOutdated: () => boolean,
): Promise<Map<number, StoredMap | null>> {
  const drawn = new Map<number, StoredMap | null>();
  if (!plan) return drawn;
  const variants = variantsOf(layout.macros, masks);
  const stamps = variants.length > 0 ? mapper.stampMacros(plan, tiles, variants) : null;
  for (const place of layers) {
    if (isOutdated()) break;
    const grid = layout.loose[place];
    let isEmpty = true;
    const own = pickNet(grid, tiles, loose[place].tiles, masks[0]);
    for (const [index, { macro, mask }] of variants.entries()) {
      const inMacro = layout.macros[macro].layers.find(({ layer }) => layer === grid.layer);
      if (!inMacro) continue;
      for (const picked of pickNet(
        ...([inMacro, macros[macro].tiles, macros[macro].layers[place], mask] as const),
      )) {
        isEmpty = false;
        stamps!.add(index, picked.grid, picked.tiles, upload(device, picked));
      }
    }
    if (isEmpty && own.length === 0) {
      drawn.set(place, null);
      continue;
    }
    const map = mapper.start(plan);
    for (const picked of own) {
      const batch = upload(device, picked);
      mapper.draw(map, plan, picked.grid, batch);
      stamps?.drawOver(map, picked.grid, picked.tiles, batch);
      batch.free();
    }
    stamps?.drawRest(map, grid.layer);
    drawn.set(place, await mapper.finish(map, plan));
  }
  stamps?.free();
  return drawn;
}

/** Groups the copies of each macro by the numbers that stand for the net in them. */
function variantsOf(macros: Macro[], masks: Uint8Array): Variant[] {
  const variants: Variant[] = [];
  let next = 1;
  for (const [macro, { extent, copies }] of macros.entries()) {
    const own = new Map<number, number[]>();
    for (let at = 0; at < copies.length; at += COPY_NUMBERS) {
      const mask = masks[next++];
      if (mask === 0) continue;
      if (!own.has(mask)) own.set(mask, []);
      own.get(mask)!.push(...copies.subarray(at, at + COPY_NUMBERS));
    }
    for (const [mask, list] of own) {
      variants.push({ macro, mask, extent, copies: Int32Array.from(list) });
    }
  }
  return variants;
}

/**
 * Picks the shapes of a net. `mask` has a bit for each number that stands for it. Tiles where tracks begin at
 * different places, or where bins aren't equally wide, are apart from each other.
 */
export function pickNet(
  grid: LayerGrid,
  { x, y, columns }: TileArea,
  tiles: StoredTiles,
  mask: number,
): PickedShapes[] {
  if (mask === 0) return [];
  const isPicked = (second: number) => ((mask >> ((second >>> NET_SHIFT) & MOST_NETS)) & 1) !== 0;
  const countIn = (shapes: Uint32Array | undefined) => {
    let count = 0;
    for (let i = 1; i < (shapes?.length ?? 0); i += 2) if (isPicked(shapes![i])) count++;
    return count;
  };
  const found = [...tiles]
    .map(([tile, { bins, wires, boxes }]) => ({
      ...{ tile, bins, wires, boxes },
      origin: wires?.origin ?? grid.tracks?.origin ?? 0,
      wireCount: countIn(wires?.wires),
      pieceCount: countIn(boxes?.pieces),
    }))
    .filter(({ wireCount, pieceCount }) => wireCount + pieceCount > 0);
  const { tracks } = grid;
  const alike = Map.groupBy(found, ({ origin, bins }) => `${origin},${bins}`);

  const gridOf = ({ origin, bins }: (typeof found)[0]): BatchGrid => ({
    ...{ ...grid, bins },
    tracks: tracks && { ...tracks, origin },
  });

  type Lists = { starts: Uint32Array; shapes: Uint32Array } | null;
  const pick = (lists: Lists[], count: number, perTile: number): PickedList | null => {
    if (count === 0) return null;
    const starts = new Uint32Array(lists.length * perTile + 1);
    const shapes = new Uint32Array(count * 2);
    let next = 0;
    for (const [i, own] of lists.entries()) {
      for (let line = 0; line < perTile; line++) {
        starts[i * perTile + line] = next / 2;
        if (!own) continue;
        const [first, end] = [own.starts[line], own.starts[line + 1]].map(
          (start) => (start - own.starts[0]) * 2,
        );
        for (let at = first; at < end; at += 2) {
          if (!isPicked(own.shapes[at + 1])) continue;
          shapes[next++] = own.shapes[at];
          shapes[next++] = own.shapes[at + 1];
        }
      }
    }
    starts[lists.length * perTile] = next / 2;
    return { starts, shapes };
  };
  const sum = (counts: number[]) => counts.reduce((sum, count) => sum + count, 0);
  return [...alike.values()].map((own) => ({
    grid: gridOf(own[0]),
    tiles: Int32Array.from(
      own.flatMap(({ tile }) => [x + (tile % columns), y + Math.floor(tile / columns)]),
    ),
    wires: pick(
      own.map(({ wires }) => wires && { starts: wires.starts, shapes: wires.wires }),
      sum(own.map(({ wireCount }) => wireCount)),
      tracks?.perTile ?? 0,
    ),
    boxes: pick(
      own.map(({ boxes }) => boxes && { starts: boxes.starts, shapes: boxes.pieces }),
      sum(own.map(({ pieceCount }) => pieceCount)),
      binsPerTile(own[0]).rows,
    ),
  }));
}

/** Copies shapes to the GPU, in the form that the mapper needs. */
function upload(device: GPUDevice, { tiles, wires, boxes }: PickedShapes): ShapesOnGpu {
  const buffers: GPUBuffer[] = [];
  const create = (data: Uint32Array<ArrayBuffer> | Int32Array<ArrayBuffer>) => {
    checkSize(device, data.byteLength);
    const buffer = device.createBuffer({
      ...{ label: "net", size: Math.max(data.byteLength, 16) },
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(buffer, 0, data);
    buffers.push(buffer);
    return buffer;
  };
  return {
    onGpu: {
      wires: wires && { starts: create(wires.starts), wires: create(wires.shapes) },
      boxes: boxes && { starts: create(boxes.starts), pieces: create(boxes.shapes) },
    },
    ...{ tiles: create(tiles), tileCount: tiles.length / 2 },
    free: () => buffers.forEach((buffer) => buffer.destroy()),
  };
}
