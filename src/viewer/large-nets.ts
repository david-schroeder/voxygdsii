import { BlockNets, findRail, MOST_ISLANDS } from "./block-nets";
import { BoxMap } from "./box-map";
import { HIGH_RAIL, NO_RAIL, type CellNets } from "./cell-nets";
import type { Box } from "./drawings";
import { boxOf, type Islands } from "./islands";
import type { OnShare } from "./load-progress";
import { MOST_NETS, NET_SHIFT, TILE_SIZE } from "./loose-layers";
import { boxOfCopy, COPY_NUMBERS } from "./macros";
import type { Owner, PlacedShapes } from "./placed-shapes";
import { PLACED_NUMBERS } from "./rows";
import type { Pattern } from "./runs";
import type { NameFinder } from "./shape-names";
import type { SortedWires } from "./sorter";
import type { StoredTiles } from "./stored-layout";
import { connectTile, grow, RAIL, type Conductors, type TileJob, type TileNets } from "./tile-nets";
import type { TiledShapes } from "./tiled-shapes";

/** Smaller nets aren't numbered, because `NetFinder` is fast enough for them. */
const LEAST_SIZE = 3000;
/** The most nets that `meanings` has numbers for. */
const MOST_FOUND = 2 ** 16 - 1;
/** Looks at what blocks have in common in squares of this width, so that it can stop in between. */
const WINDOW = 2 ** 16;
/** How much of the search is done once all tiles are, and once all copies are joined, from 0 to 1. */
const TILES_END = 0.85;
const COPIES_END = 0.95;
/** Numbers per copy in `meanings`. */
const PER_COPY = MOST_NETS + 1;
/** Where the number of a rail is in `NetMarks.rows`, behind the end of the rail. */
export const RAIL_SHIFT = 29;
// To find the name of a net, this many of its boxes on each layer are remembered, for the design and for each
// macro. They come from about as much of the layer as so many tiles have, and not more than a few from each.
const MOST_SAMPLES = 1000;
const SAMPLED_TILES = 16;
const SAMPLES_PER_TILE = 100;
/** In how many copies of macros to look for the name of a net. */
const NAMED_COPIES = 20;
/** How many places with names to remember in each part of a net, and for all of it. */
const NAMED_POINTS = 10;
const MOST_POINTS = 200;

/** Some boxes of a net, by layer. */
type Samples = Map<number, Box[]>;

/** Tells rays what belongs to one or more large nets. */
export interface NetMarks {
  /** Their numbers in `LargeNets`. */
  nets: number[];
  /**
   * For the design, and then for each copy in `CopyMap`: a bit for each number that stands for one of the
   * nets there.
   */
  masks: Uint8Array;
  /**
   * `StoredLayout.rows`, and then the numbers of all rails, which count like those of shapes. This is the
   * same for all nets. The shader has the format.
   */
  rows: Uint32Array<ArrayBuffer>;
}

/**
 * Nets that are too large to be searched on a click. Shapes outside of cells have a number in some
 * bits, see `NET_SHIFT`. In a macro, it counts for all copies, but can mean another net in each.
 */
export class LargeNets {
  private readonly names = new Map<number, string | null>();
  private rows: NetMarks["rows"] | null = null;

  constructor(
    /** How many standard cells each net goes to. They are numbered from 1 on. */
    private readonly cellCounts: number[],
    /**
     * PER_COPY numbers for the design, and then for each copy in `CopyMap`. They have the net that
     * each number in the shapes stands for, or 0.
     */
    private readonly meanings: Uint16Array,
    /** As in `TileNets.rails`, for all groups of rows. The last number is like those in the shapes. */
    private readonly rails: Uint32Array,
    /** For each net some places that have the names of power nets. */
    private readonly named: Samples[],
    /** By the numbers in the shapes, for the design and for each macro. */
    private readonly samples: Samples[][],
    private readonly cells: CellNets,
    private readonly shapes: PlacedShapes,
    private readonly finder: NameFinder | null,
  ) {}

  get count(): number {
    return this.cellCounts.length;
  }

  cellCountOf(net: number): number {
    return this.cellCounts[net - 1];
  }

  /** What the file calls a net. Null if it doesn't tell. */
  nameOf(net: number): string | null {
    let name = this.names.get(net);
    if (name === undefined) {
      const { meanings, shapes } = this;
      const samples: Samples = new Map(this.named[net - 1]);
      // The design comes first.
      for (let at = 0, copies = 0; at < meanings.length && copies < NAMED_COPIES; at++) {
        if (meanings[at] !== net) continue;
        copies++;
        const copy = Math.floor(at / PER_COPY) - 1;
        const block = copy < 0 ? 0 : shapes.copies.macroOf[copy] + 1;
        for (const [layer, boxes] of this.samples[block][at % PER_COPY]) {
          const placed = boxes.map((box) => shapes.fromCopy(copy, box));
          samples.set(layer, [...(samples.get(layer) ?? []), ...placed]);
        }
      }
      name = this.finder?.netOf(samples) ?? null;
      this.names.set(net, name);
    }
    return name;
  }

  /** The box around the copies of macros that a net is in. Null if it is also outside of them. */
  extentOf(net: number): Box | null {
    const { meanings, shapes } = this;
    const extent: Box = [Infinity, Infinity, -Infinity, -Infinity];
    const add = ([x0, y0, x1, y1]: Box) => {
      extent[0] = Math.min(extent[0], x0);
      extent[1] = Math.min(extent[1], y0);
      extent[2] = Math.max(extent[2], x1);
      extent[3] = Math.max(extent[3], y1);
    };
    const copies = new Set<number>();
    for (let at = 0; at < meanings.length; at++) {
      if (meanings[at] !== net) continue;
      const copy = Math.floor(at / PER_COPY) - 1;
      if (copy < 0) return null;
      copies.add(copy);
      add(shapes.boxOfCopyAt(copy));
    }
    const { groups, placedGroups } = shapes.layout;
    for (let at = 0; at < placedGroups.length; at += PLACED_NUMBERS) {
      if (!copies.has(placedGroups[at + COPY_NUMBERS + 1])) continue;
      add(boxOfCopy(groups[placedGroups[at + COPY_NUMBERS]].extent, placedGroups, at));
    }
    return extent;
  }

  /** What the raytracer needs to highlight these nets together. */
  marksOf(nets: number[]): NetMarks {
    const { meanings } = this;
    const masks = new Uint8Array(meanings.length / PER_COPY);
    meanings.forEach((other, i) => {
      if (nets.includes(other)) masks[Math.floor(i / PER_COPY)] |= 1 << (i % PER_COPY);
    });
    return { nets, masks, rows: (this.rows ??= this.listRails()) };
  }

  /**
   * Behind the rows, this has where the list of each edge starts, with one more at the end. The lists have
   * the first cell of each rail, and the one after its last with the number of the rail.
   */
  private listRails(): NetMarks["rows"] {
    const { rails } = this;
    const { rows } = this.shapes.stored;
    const edgeCount = 2 * (rows.length - 1);
    const listed = new Uint32Array(rows.length + edgeCount + 1 + (rails.length / RAIL.numbers) * 2);
    listed.set(rows);
    const starts = listed.subarray(rows.length, rows.length + edgeCount + 1);
    let next = rows.length + starts.length;
    let edge = 0;
    for (let at = 0; at < rails.length; at += RAIL.numbers) {
      const number = rails[at + RAIL.number];
      // All others aren't part of any large net.
      if (number === 0) continue;
      while (edge <= rails[at + RAIL.place]) starts[edge++] = next;
      listed[next++] = rails[at + RAIL.first];
      listed[next++] = rails[at + RAIL.end] + number * 2 ** RAIL_SHIFT;
    }
    while (edge <= edgeCount) starts[edge++] = next;
    return listed.slice(0, next);
  }

  /** The net of a box from `PlacedShapes.find`, given its number there. It is 0 if it isn't large. */
  netOf(layer: number, box: Box, { cell, copy = -1 }: Owner, number: number): number {
    if (!cell) return this.meanings[(copy + 1) * PER_COPY + number];
    const place = this.shapes
      .rectsOf(cell.index, cell.row, layer)
      .findIndex((own) => own.every((v, i) => v === box[i]));
    const net = this.cells.of(this.shapes.kindOf(cell.index)).netOf.get(layer)?.[place];
    return net === undefined ? 0 : this.netInCell(cell.index, net);
  }

  /** The net that one of the nets inside a placed cell is a part of, or 0 if it isn't large. */
  netInCell(cell: number, inside: number): number {
    // Those off the rows are also shapes outside of cells.
    if (!this.shapes.isInRow(cell)) return 0;
    const { cells, index, copy } = this.shapes.storedCell(cell);
    const { rail } = this.cells.of(cells.kindOf(index)).nets[inside];
    if (rail === NO_RAIL) return 0;
    const isTop = (rail === HIGH_RAIL) !== cells.isFlipped(index);
    const row = cells.group.firstRow + cells.rowOf(index);
    const at = findRail(this.rails, index, row * 2 + (isTop ? 1 : 0));
    if (at === null) return 0;
    return this.meanings[(copy + 1) * PER_COPY + this.rails[at + RAIL.number]];
  }
}

/** Finds large nets and numbers their shapes. It can stop after every step, and go on later. */
export function* findLargeNets(
  shapes: PlacedShapes,
  cells: CellNets,
  names: NameFinder | null,
  onFound: OnShare = () => {},
): Generator<void, LargeNets> {
  const search = new NetSearch(shapes, cells);
  yield* search.connect(onFound);
  return yield* search.finish(names, onFound);
}

/** A tile of the design, which is the first block, or of a macro. */
export interface NetTask {
  block: number;
  job: TileJob;
}

/**
 * Finds large nets. First, `connectTile` has to find what is connected in each tile, anywhere and in any
 * order. This joins the results.
 *
 * It connects the islands of the design with those in every copy of a macro. What is connected within one of
 * them is one node. Nodes that are connected have the same root.
 */
export class NetSearch {
  readonly conductors: Conductors;
  /** The design, and then the macros. */
  private readonly blocks: BlockNets[];
  /** For each node one that is closer to the root. That of the root is itself. */
  private readonly parents: number[] = [];
  /** The nodes, by what `placeOf` takes apart. */
  private readonly nodes = new Map<number, number>();
  /** Some places in nodes that have the names of power nets. */
  private readonly named = new Map<number, { layer: number; box: Box }[]>();
  /** Which islands of two macros touch, for each way that they lie on each other. */
  private readonly contacts = new Map<string, Contacts>();
  /** The boxes around the copies of macros, with their rows. */
  private readonly boxes: Int32Array;
  private readonly map: BoxMap;
  /** About how many shapes and cells there are to look at. */
  readonly cost: number;
  private doneCost = 0;

  constructor(
    private readonly shapes: PlacedShapes,
    private readonly cells: CellNets,
  ) {
    const { copies, rows, layout } = shapes;
    const { groups, placedGroups } = layout;
    const groupsIn = [shapes.design, ...shapes.macros].map(() => new Set<number>());
    this.boxes = copies.boxes.slice();
    for (let at = 0; at < placedGroups.length; at += PLACED_NUMBERS) {
      const [group, copy] = placedGroups.subarray(at + COPY_NUMBERS, at + PLACED_NUMBERS);
      groupsIn[copy < 0 ? 0 : copies.macroOf[copy] + 1].add(group);
      if (copy < 0) continue;
      const [x0, y0, x1, y1] = boxOfCopy(groups[group].extent, placedGroups, at);
      const own = this.boxOf(copy);
      const box = [
        ...[Math.min(own[0], Math.floor(x0)), Math.min(own[1], Math.floor(y0))],
        ...[Math.max(own[2], Math.ceil(x1)), Math.max(own[3], Math.ceil(y1))],
      ];
      this.boxes.set(box, copy * 4);
    }
    this.map = new BoxMap(this.boxes);
    this.blocks = [shapes.design, ...shapes.macros].map(
      (own, i) =>
        new BlockNets(
          own,
          [...groupsIn[i]].sort((a, b) => a - b).map((group) => rows[group]),
          cells,
        ),
    );
    this.conductors = cells.conductors();
    this.cost = this.blocks.reduce((sum, { cost }) => sum + cost, 0);
  }

  /** What `connectTile` has to do. Some steps have nothing, and return null. */
  *tasks(): Generator<NetTask | null> {
    for (const [block, own] of this.blocks.entries()) {
      for (const job of own.jobs()) yield job && { block, job };
    }
  }

  /** Does all tasks right here. */
  *connect(onFound: OnShare = () => {}): Generator<void> {
    for (const task of this.tasks()) {
      if (task) onFound(this.add(task, connectTile(this.conductors, task.job)));
      yield;
    }
  }

  /** Takes what is connected in a tile. Returns how much of the search is done, from 0 to 1. */
  add({ block, job }: NetTask, nets: TileNets): number {
    this.blocks[block].add(job, nets);
    this.doneCost += costOf(job);
    return (this.doneCost / Math.max(this.cost, 1)) * TILES_END;
  }

  /** Joins what is in different blocks, and numbers the largest nets. Needs the results of all tasks. */
  *finish(names: NameFinder | null, onFound: OnShare = () => {}): Generator<void, LargeNets> {
    const roots: Set<number>[] = [];
    for (const block of this.blocks) {
      yield* block.finish();
      roots.push(block.rootsOfRails());
      yield;
    }
    for (let copy = -1; copy < this.shapes.copies.count; copy++) {
      for (const root of roots[this.blockOf(copy)]) this.nodeOf(copy, root);
      yield;
    }
    for (const point of names?.powerPoints() ?? []) {
      if (point) this.addPoint(point.layer, point.x, point.y);
      yield;
    }
    yield* this.joinCopies(onFound);
    onFound(COPIES_END);
    return yield* this.number(names, onFound);
  }

  /** Adds the islands at a point on a layer, which has the name of a power net. */
  private addPoint(layer: number, x: number, y: number): void {
    if (!this.cells.neighbors.has(layer)) return;
    const around: Box = [x - 1, y - 1, x + 1, y + 1];
    for (const copy of [-1, ...this.shapes.copiesAt(around)]) {
      const { islands } = this.blocks[this.blockOf(copy)];
      for (const part of islands.partsIn(layer, this.shapes.toCopy(copy, around))) {
        for (const island of islands.islandsOf(part)) {
          const node = this.nodeOf(copy, island);
          const known = this.named.get(node) ?? [];
          this.named.set(node, known);
          if (known.length < NAMED_POINTS) known.push({ layer, box: around });
        }
      }
    }
  }

  /** Joins what touches where macros lie on the design or on each other. */
  private *joinCopies(onFound: OnShare): Generator<void> {
    if (this.shapes.copies.count === 0) return;
    /** For each copy, those that touch it. */
    const near = new Map<number, { other: number; contacts: Contacts[0] }[]>();
    let steps = 0;
    // This also goes through those that are added in the meantime.
    for (const [place, node] of this.nodes) {
      const [copy, number] = placeOf(place);
      let others = near.get(copy);
      if (!others) {
        near.set(copy, (others = []));
        for (const other of this.copiesNear(copy)) {
          const contacts = yield* this.contactsOf(copy, other);
          if (contacts.size > 0) others.push({ other, contacts });
        }
        const share = near.size / (this.shapes.copies.count + 1);
        onFound(TILES_END + share * (COPIES_END - TILES_END));
      }
      for (const { other, contacts } of others) {
        contacts.get(number)?.forEach((touched) => this.join(node, this.nodeOf(other, touched)));
      }
      if (++steps % 500 === 0) yield;
    }
  }

  /** Numbers the largest nets, and writes that into the shapes. */
  private *number(names: NameFinder | null, onFound: OnShare): Generator<void, LargeNets> {
    const { stored, copies } = this.shapes;
    const sizeAt = (copy: number, number: number) => this.blocks[this.blockOf(copy)].sizeOf(number);
    const sizes = new Float64Array(this.parents.length);
    const cellCounts = new Float64Array(this.parents.length);
    for (const [place, node] of this.nodes) {
      const { shapeCount, cellCount } = sizeAt(...placeOf(place));
      const root = this.rootOf(node);
      sizes[root] += shapeCount + cellCount;
      cellCounts[root] += cellCount;
    }
    yield;
    const roots = [...sizes.keys()]
      .filter((node) => sizes[node] >= LEAST_SIZE)
      .sort((a, b) => sizes[b] - sizes[a])
      .slice(0, MOST_FOUND);
    const nets = new Map(roots.map((root, i) => [root, i + 1]));
    yield;

    // For each part of a block, its net in each copy that has it in one.
    const inCopies = this.blocks.map(() => new Map<number, NetInCopy[]>());
    for (const [place, node] of this.nodes) {
      const net = nets.get(this.rootOf(node)) ?? 0;
      if (net === 0) continue;
      const [copy, number] = placeOf(place);
      const own = inCopies[this.blockOf(copy)];
      const known = own.get(number);
      if (known) known.push({ copy, net });
      else own.set(number, [{ copy, net }]);
    }
    yield;

    const meanings = new Uint16Array((copies.count + 1) * PER_COPY);
    const rails = this.shapes.rows.map((): Uint32Array => new Uint32Array());
    const samples: Samples[][] = [];
    for (const [i, block] of this.blocks.entries()) {
      const byRoot = numberParts(inCopies[i], block, meanings);
      const numbers = block.numbersOf(byRoot);
      for (const [k, own] of block.rails.entries()) {
        for (let at = RAIL.number; at < own.length; at += RAIL.numbers) own[at] = numbers[own[at]];
        rails[this.shapes.rows.indexOf(block.groups[k])] = own;
      }
      yield;
      const layers = i === 0 ? stored.loose.map(({ tiles }) => tiles) : stored.macros[i - 1].layers;
      const own = Array.from({ length: PER_COPY }, (): Samples => new Map());
      samples.push(own);
      for (const [index, tiles] of layers.entries()) {
        const { layer } = stored.layout.loose[index];
        yield* this.mark(block.islands, layer, tiles, numbers, own);
        const share = (i + (index + 1) / layers.length) / this.blocks.length;
        onFound(COPIES_END + share * (1 - COPIES_END));
      }
    }
    const { cells, shapes } = this;
    const inNets = roots.map((root) => cellCounts[root]);
    const named = this.namedPlaces(roots);
    const own = [named, samples] as const;
    return new LargeNets(inNets, meanings, joinLists(rails), ...own, cells, shapes, names);
  }

  /** Some places with names in each net, given the roots of all nets. Those in the design come first. */
  private namedPlaces(roots: number[]): Samples[] {
    const nets = new Map(roots.map((root) => [root, { places: new Map() as Samples, count: 0 }]));
    // The nodes of the design were the first ones.
    for (const [node, places] of [...this.named].sort((a, b) => a[0] - b[0])) {
      const net = nets.get(this.rootOf(node));
      for (const { layer, box } of places) {
        if (!net || net.count === MOST_POINTS) break;
        net.count++;
        net.places.set(layer, [...(net.places.get(layer) ?? []), box]);
      }
    }
    return roots.map((root) => nets.get(root)!.places);
  }

  /** Writes the numbers of islands into the shapes on a layer. Tiles with mixed runs get larger. */
  private *mark(
    islands: Islands,
    layer: number,
    tiles: StoredTiles,
    numbers: Uint8Array,
    samples: Samples[],
  ): Generator<void> {
    if (!this.cells.neighbors.has(layer)) return;
    for (const [tile, own] of tiles) {
      const { wires, boxes } = own;
      if (boxes) islands.mark(boxes.pieces, numbers);
      const mixed = wires ? islands.mark(wires.wires, numbers) : [];
      if (mixed.length > 0) {
        const split = splitRuns(wires!, mixed, islands.patternOf(layer)!);
        tiles.set(tile, { ...own, wires: { ...split, origin: wires!.origin } });
      }
      const window = sampledWindow(islands.shapes, tile, tiles.size);
      takeSamples(islands.shapes, layer, window, samples);
      yield;
    }
  }

  private rootOf(node: number): number {
    const { parents } = this;
    let root = node;
    while (parents[root] !== root) {
      parents[root] = parents[parents[root]];
      root = parents[root];
    }
    return root;
  }

  private join(a: number, b: number): void {
    this.parents[this.rootOf(a)] = this.rootOf(b);
  }

  private addNode(): number {
    return this.parents.push(this.parents.length) - 1;
  }

  /** The node of an island in a copy, or in the design for -1. */
  private nodeOf(copy: number, number: number): number {
    const place = (copy + 1) * MOST_ISLANDS + this.blocks[this.blockOf(copy)].rootOf(number);
    let node = this.nodes.get(place);
    if (node === undefined) this.nodes.set(place, (node = this.addNode()));
    return node;
  }

  /** The index of the block that a copy is one of. */
  private blockOf(copy: number): number {
    return copy < 0 ? 0 : this.shapes.copies.macroOf[copy] + 1;
  }

  private boxOf(copy: number): Box {
    const [x0, y0, x1, y1] = this.boxes.subarray(copy * 4, copy * 4 + 4);
    return [x0, y0, x1, y1];
  }

  /** The copies that something in a copy can touch, or in the design, which is -1. */
  private *copiesNear(copy: number): Generator<number> {
    if (copy < 0) {
      for (let other = 0; other < this.shapes.copies.count; other++) yield other;
      return;
    }
    yield -1;
    const near = new Set<number>();
    this.map.find(grow(this.boxOf(copy)), (other) => void near.add(other));
    near.delete(copy);
    yield* near;
  }

  /** What of the second touches islands of the first, by the roots of those. */
  private *contactsOf(copy: number, other: number): Generator<void, Contacts[0]> {
    const key = this.relationOf(copy, other);
    const known = this.contacts.get(key);
    if (known) return known[0];
    const isLarger = other < 0 || (copy >= 0 && this.areaOf(other) > this.areaOf(copy));
    const found = yield* this.findContacts(isLarger ? other : copy, isLarger ? copy : other);
    const contacts: Contacts = isLarger ? [found[1], found[0]] : found;
    this.contacts.set(key, contacts);
    this.contacts.set(this.relationOf(other, copy), [contacts[1], contacts[0]]);
    return contacts[0];
  }

  /** Is the same for all pairs of copies that lie on each other in the same way. */
  private relationOf(copy: number, other: number): string {
    if (copy < 0 || other < 0) return `${copy},${other}`;
    const [first, second] = [copy, other].map((own) => this.shapes.copies.macroOf[own]);
    // Two sides of a corner tell where the second is, as seen from the first, and how it is turned.
    const sides: Box[] = [
      [0, 0, 1, 0],
      [0, 0, 0, 2],
    ];
    const seen = sides.map((side) => this.shapes.toCopy(copy, this.shapes.fromCopy(other, side)));
    return `${first},${second},${seen.join()}`;
  }

  private areaOf(copy: number): number {
    const [x0, y0, x1, y1] = this.boxOf(copy);
    return (x1 - x0) * (y1 - y0);
  }

  /** Goes through everything in the outer one that is where the inner one is. */
  private *findContacts(outer: number, inner: number): Generator<void, Contacts> {
    const { shapes } = this;
    const [own, others] = [outer, inner].map((copy) => this.blocks[this.blockOf(copy)]);
    const found: Contacts = [new Map(), new Map()];
    const add = (a: number, b: number) => {
      const [first, second] = [own.rootOf(a), others.rootOf(b)];
      addTo(found[0], first, second);
      addTo(found[1], second, first);
    };
    let [x0, y0, x1, y1] = grow(this.boxOf(inner));
    if (outer >= 0) {
      const box = grow(this.boxOf(outer));
      [x0, y0] = [Math.max(x0, box[0]), Math.max(y0, box[1])];
      [x1, y1] = [Math.min(x1, box[2]), Math.min(y1, box[3])];
    }
    if (x0 >= x1 || y0 >= y1) return found;
    const region = shapes.toCopy(outer, [x0, y0, x1, y1]);
    const intoInner = (box: Box) => shapes.toCopy(inner, shapes.fromCopy(outer, box));
    for (const layer of this.cells.layers) {
      if (!others.islands.canTouch(layer) && !others.canTouchRails(layer)) continue;
      for (const tile of own.islands.shapes.tilesOf(layer, region)) {
        for (const window of windowsIn(
          region,
          tile.map((v) => v * TILE_SIZE),
        )) {
          for (const part of own.islands.partsIn(layer, window)) {
            const box = intoInner(boxOf(part));
            const touched = others.islands.touching(layer, box);
            for (const rail of others.railsTouching(layer, box)) touched.add(rail);
            if (touched.size === 0) continue;
            for (const a of own.islands.islandsOf(part)) for (const b of touched) add(a, b);
          }
          yield;
        }
      }
    }
    if (own.groups.length === 0) return found;
    for (let y = region[1]; y < region[3]; y += WINDOW) {
      const strip: Box = [region[0], y, region[2], Math.min(y + WINDOW, region[3])];
      const rails = own.railsNear(strip).map((own) => ({ ...own, box: intoInner(own.box) }));
      for (const [island, rail] of others.islands.touchingAny(rails)) add(rail, island);
      for (const { layer, box, node } of rails) {
        for (const rail of others.railsTouching(layer, box)) add(node, rail);
      }
      yield;
    }
    return found;
  }
}

/** About how long it takes to find what is connected in a tile, compared to others. */
function costOf({ layers, rows }: TileJob): number {
  const inLayers = layers.map(
    ({ lists: { wires, boxes } }) => ((wires?.wires.length ?? 0) + (boxes?.pieces.length ?? 0)) / 2,
  );
  return [...inLayers, ...rows.map(({ cells }) => cells.length)].reduce((sum, v) => sum + v, 0);
}

/** Cuts the part of a tile that is in a region into squares. */
function* windowsIn([x0, y0, x1, y1]: Box, [left, bottom]: number[]): Generator<Box> {
  const [right, top] = [Math.min(x1, left + TILE_SIZE), Math.min(y1, bottom + TILE_SIZE)];
  for (let y = Math.max(y0, bottom); y < top; y += WINDOW) {
    for (let x = Math.max(x0, left); x < right; x += WINDOW) {
      yield [x, y, Math.min(x + WINDOW, right), Math.min(y + WINDOW, top)];
    }
  }
}

/** Where to look for samples in a tile. It is somewhere else in each, and larger if there are few tiles. */
function sampledWindow({ area }: TiledShapes, tile: number, count: number): Box {
  const width = Math.ceil(TILE_SIZE * Math.sqrt(Math.min(SAMPLED_TILES / count, 1)));
  const [x, y] = [tile % area.columns, Math.floor(tile / area.columns)];
  const [left, bottom] = [area.x + x, area.y + y].map((v, axis) => {
    const share = ((x + 1) * [0.618, 0.414][axis] + (y + 1) * [0.732, 0.236][axis]) % 1;
    return v * TILE_SIZE + Math.floor(share * (TILE_SIZE - width));
  });
  return [left, bottom, left + width, bottom + width];
}

/** Adds some boxes in a window to those of their nets. */
function takeSamples(shapes: TiledShapes, layer: number, window: Box, samples: Samples[]): void {
  const counts = samples.map(() => 0);
  shapes.find(layer, window, (box, net) => {
    if (net === 0 || counts[net] === SAMPLES_PER_TILE) return;
    const known = samples[net].get(layer) ?? [];
    if (known.length === MOST_SAMPLES) return;
    counts[net]++;
    known.push(box);
    samples[net].set(layer, known);
  });
}

/** For each part of one, by its root, the parts of the other that touch it, and the other way round. */
type Contacts = [Map<number, Set<number>>, Map<number, Set<number>>];

function addTo(map: Map<number, Set<number>>, key: number, value: number): void {
  const known = map.get(key);
  if (known) known.add(value);
  else map.set(key, new Set([value]));
}

function placeOf(place: number): [copy: number, number: number] {
  return [Math.floor(place / MOST_ISLANDS) - 1, place % MOST_ISLANDS];
}

function joinLists(lists: Uint32Array[]): Uint32Array {
  const joined = new Uint32Array(lists.reduce((sum, { length }) => sum + length, 0));
  let next = 0;
  for (const list of lists) {
    joined.set(list, next);
    next += list.length;
  }
  return joined;
}

interface NetInCopy {
  copy: number;
  net: number;
}

/**
 * Chooses the numbers for the parts of a macro or of the design, by their roots. Those that are on the same
 * net in every copy share one. Writes to `meanings` what they are in each copy, as in `LargeNets`.
 */
function numberParts(
  nets: Map<number, NetInCopy[]>,
  block: BlockNets,
  meanings: Uint16Array,
): Map<number, number> {
  const alike = new Map<string, { roots: number[]; size: number }>();
  for (const [root, own] of nets) {
    const key = own
      .sort((a, b) => a.copy - b.copy)
      .map(({ copy, net }) => `${copy}:${net}`)
      .join();
    const known = alike.get(key) ?? { roots: [], size: 0 };
    alike.set(key, known);
    known.roots.push(root);
    const { shapeCount, cellCount } = block.sizeOf(root);
    known.size += shapeCount + cellCount;
  }
  const numbers = new Map<number, number>();
  const largest = [...alike.values()].sort((a, b) => b.size - a.size).slice(0, MOST_NETS);
  for (const [i, { roots }] of largest.entries()) {
    for (const root of roots) numbers.set(root, i + 1);
    for (const { copy, net } of nets.get(roots[0])!) {
      meanings[(copy + 1) * PER_COPY + i + 1] = net;
    }
  }
  return numbers;
}

/** Takes runs apart where the number of the net changes. */
export function splitRuns(
  { marks, starts, wires }: SortedWires<Uint32Array>,
  mixed: { at: number; numbers: Uint8Array }[],
  { length, step }: Pattern,
): SortedWires<Uint32Array> {
  const isRun = 2 ** 31;
  const parts = new Map(
    mixed.map(({ at, numbers }) => {
      const firsts = [...numbers.keys()].filter((i) => i === 0 || numbers[i] !== numbers[i - 1]);
      return [at, { numbers, firsts }];
    }),
  );
  const added = mixed.reduce((sum, { at }) => sum + parts.get(at)!.firsts.length - 1, 0);
  const split = new Uint32Array(wires.length + added * 2);
  const newStarts = new Uint32Array(starts.length);
  let next = 0;
  for (let track = 0; track + 1 < starts.length; track++) {
    newStarts[track] = next / 2;
    for (let i = starts[track] - starts[0]; i < starts[track + 1] - starts[0]; i++) {
      const [start, end] = [wires[i * 2], wires[i * 2 + 1]];
      const run = parts.get(i * 2 + 1);
      if (!run) {
        split[next++] = start;
        split[next++] = end;
        continue;
      }
      const { numbers, firsts } = run;
      for (const [k, first] of firsts.entries()) {
        const last = (firsts[k + 1] ?? numbers.length) - 1;
        const from = start + first * step;
        // The highest bit of the start isn't part of the position.
        const to = (from % 2 ** 31) + (last - first) * step + length;
        split[next++] = from;
        split[next++] = to + numbers[first] * 2 ** NET_SHIFT + (last > first ? isRun : 0);
      }
    }
  }
  newStarts[starts.length - 1] = next / 2;
  return { marks, starts: newStarts, wires: split };
}
