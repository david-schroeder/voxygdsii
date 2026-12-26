import { HIGH_RAIL, NO_RAIL, type CellNets } from "./cell-nets";
import type { Box } from "./drawings";
import { boxOf, Islands, type Island, type OuterBox, type Pattern } from "./islands";
import type { OnShare } from "./load-progress";
import { MOST_NETS, NET_SHIFT } from "./loose-layers";
import { overlaps, type Owner, type PlacedShapes } from "./placed-shapes";
import type { NameFinder } from "./shape-names";
import type { SortedWires } from "./sorter";
import type { StoredTiles } from "./stored-layout";

/** Smaller nets aren't numbered, because `NetFinder` is fast enough for them. */
const LEAST_SIZE = 3000;
/** The most nets that `meanings` has numbers for. */
const MOST_FOUND = 2 ** 16 - 1;
/** How many of a net's islands to look at for its name. */
const NAMED_ISLANDS = 20;
/** Looks at what blocks have in common in squares of this width, so that it can stop in between. */
const WINDOW = 2 ** 16;
/** There are fewer islands than this in the design and in every macro. */
const MOST_ISLANDS = 2 ** 26;
/** How many cells to look at in one step. */
const CELLS_PER_STEP = 100;
/** About how much of the search is done once the rails are, from 0 to 1. */
const RAILS_END = 0.95;
/** Numbers per copy in `meanings`. */
const PER_COPY = MOST_NETS + 1;
/** Numbers per rail in a list of rails. */
const RAIL = { first: 0, end: 1, place: 2, net: 3, numbers: 4 };

/** Where an island is: in which copy of a macro, or -1 for the design, and its number there. */
interface PlacedIsland {
  copy: number;
  island: Island;
}

/** A net that is too large to be searched on a click, like those of power. */
export interface LargeNet {
  /** How many standard cells it goes to. */
  cellCount: number;
  /** Some of its largest islands. */
  islands: PlacedIsland[];
}

/** Tells rays what belongs to one or more large nets. */
export interface NetMarks {
  /** Their numbers in `LargeNets`. */
  nets: number[];
  /**
   * For the design, and then for each copy in `CopyMap`: a bit for each number that stands for one of the
   * nets there.
   */
  masks: Uint8Array;
  /** `StoredLayout.rows`, and then the cells whose rail is part of the nets. The shader has the format. */
  rows: Uint32Array<ArrayBuffer>;
}

/**
 * Nets that are too large to be searched on a click. Shapes outside of cells have a number in some
 * bits, see `NET_SHIFT`. In a macro, it counts for all copies, but can mean another net in each.
 */
export class LargeNets {
  private readonly names = new Map<number, string | null>();

  constructor(
    /** They are numbered from 1 on. */
    private readonly all: LargeNet[],
    /**
     * PER_COPY numbers for the design, and then for each copy in `CopyMap`. They have the net that
     * each number in the shapes stands for, or 0.
     */
    private readonly meanings: Uint16Array,
    /**
     * Cells side by side whose rails touch, row by row, with RAIL.numbers for each. They have the
     * numbers of its cells in `StoredLayout.cells`, from the first to before the last. Then comes twice
     * the number of the row, and one more for the rail at the upper edge. The last one is the net.
     */
    private readonly rails: Uint32Array,
    private readonly cells: CellNets,
    private readonly shapes: PlacedShapes,
    private readonly finder: NameFinder | null,
  ) {}

  get count(): number {
    return this.all.length;
  }

  cellCountOf(net: number): number {
    return this.all[net - 1].cellCount;
  }

  /** What the file calls a net. Null if it doesn't tell. */
  nameOf(net: number): string | null {
    let name = this.names.get(net);
    if (name === undefined) {
      const samples = new Map<number, Box[]>();
      for (const { copy, island } of this.all[net - 1].islands) {
        for (const [layer, boxes] of island.samples) {
          const own = samples.get(layer) ?? [];
          samples.set(layer, own);
          for (const box of boxes) own.push(this.shapes.fromCopy(copy, box));
        }
      }
      name = this.finder?.netOf(samples) ?? null;
      this.names.set(net, name);
    }
    return name;
  }

  /** The box around the copies of macros that a net is in. Null if it is also outside of them. */
  extentOf(net: number): Box | null {
    const { meanings, rails, shapes } = this;
    const extent: Box = [Infinity, Infinity, -Infinity, -Infinity];
    const add = ([x0, y0, x1, y1]: Box) => {
      extent[0] = Math.min(extent[0], x0);
      extent[1] = Math.min(extent[1], y0);
      extent[2] = Math.max(extent[2], x1);
      extent[3] = Math.max(extent[3], y1);
    };
    for (let at = 0; at < meanings.length; at++) {
      if (meanings[at] !== net) continue;
      const copy = Math.floor(at / PER_COPY) - 1;
      if (copy < 0) return null;
      add(shapes.boxOfCopyAt(copy));
    }
    for (let at = 0; at < rails.length; at += RAIL.numbers) {
      if (rails[at + RAIL.net] !== net) continue;
      const row = rails[at + RAIL.place] >> 1;
      add(shapes.spaceOf(rails[at + RAIL.first], row));
      add(shapes.spaceOf(rails[at + RAIL.end] - 1, row));
    }
    return extent;
  }

  /** What the raytracer needs to highlight these nets together. */
  marksOf(nets: number[]): NetMarks {
    const { meanings, rails } = this;
    const masks = new Uint8Array(meanings.length / PER_COPY);
    meanings.forEach((other, i) => {
      if (nets.includes(other)) masks[Math.floor(i / PER_COPY)] |= 1 << (i % PER_COPY);
    });
    const { rows } = this.shapes.stored;
    const edgeCount = 2 * (rows.length - 1);
    const pairs: number[] = [];
    const starts = [0];
    // The rails are listed edge by edge, from left to right.
    for (let at = 0; at < rails.length; at += RAIL.numbers) {
      if (!nets.includes(rails[at + RAIL.net])) continue;
      while (starts.length <= rails[at + RAIL.place]) starts.push(pairs.length);
      const [first, end] = [rails[at + RAIL.first], rails[at + RAIL.end]];
      const isNext = pairs.length > starts.at(-1)! && pairs.at(-1) === first;
      if (isNext) pairs[pairs.length - 1] = end;
      else pairs.push(first, end);
    }
    while (starts.length <= edgeCount) starts.push(pairs.length);
    const firstPair = rows.length + starts.length;
    return {
      nets,
      masks,
      rows: Uint32Array.from([...rows, ...starts.map((start) => firstPair + start), ...pairs]),
    };
  }

  /** The net of a box from `PlacedShapes.find`, given its number there. It is 0 if it isn't large. */
  netOf(layer: number, box: Box, { cell, copy = -1 }: Owner, number: number): number {
    if (!cell) return this.meanings[(copy + 1) * PER_COPY + number];
    const place = this.shapes
      .rectsOf(cell.index, cell.row, layer)
      .findIndex((own) => own.every((v, i) => v === box[i]));
    const net = this.cells.of(this.shapes.cellAt(cell.index).index).netOf.get(layer)?.[place];
    return net === undefined ? 0 : this.netInCell(cell.index, net);
  }

  /** The net that one of the nets inside a placed cell is a part of, or 0 if it isn't large. */
  netInCell(cell: number, inside: number): number {
    const { index, flipY } = this.shapes.cellAt(cell);
    const { rail } = this.cells.of(index).nets[inside];
    if (rail === NO_RAIL) return 0;
    const isTop = (rail === HIGH_RAIL) !== flipY;
    const { rails } = this;
    for (let at = 0; at < rails.length; at += RAIL.numbers) {
      const isIn = rails[at + RAIL.first] <= cell && cell < rails[at + RAIL.end];
      if (isIn && rails[at + RAIL.place] % 2 === Number(isTop)) return rails[at + RAIL.net];
    }
    return 0;
  }
}

/** Finds large nets and numbers their shapes. It can stop after every step, and go on later. */
export function* findLargeNets(
  shapes: PlacedShapes,
  cells: CellNets,
  names: NameFinder | null,
  onFound: OnShare = () => {},
): Generator<void, LargeNets> {
  const graph = new NetGraph(shapes, cells);
  yield* graph.addRails((share) => onFound(share * RAILS_END));
  for (const point of names?.powerPoints() ?? []) {
    if (point) yield* graph.addPoint(point.layer, point.x, point.y);
    else yield;
  }
  yield* graph.followIslands();
  return yield* graph.number(names);
}

/**
 * Connects the islands of the design, those in every copy of a macro, and the rails of cells. All of
 * them are nodes, and those that are connected have the same root.
 */
class NetGraph {
  private readonly design: Islands;
  private readonly macros: Islands[];
  /** The layers that can touch anything outside of cells. */
  private readonly touching: Set<number>;
  /** As in `LargeNets.rails`, but with the node instead of the net. */
  private readonly rails: number[] = [];
  /** For each node one that is closer to the root. That of the root is itself. */
  private readonly parents: number[] = [];
  /** The nodes of islands, by what `placeOf` takes apart. */
  private readonly nodes = new Map<number, number>();
  /** Which islands of two macros touch, for each way that they lie on each other. */
  private readonly contacts = new Map<string, Contacts>();

  constructor(
    private readonly shapes: PlacedShapes,
    private readonly cells: CellNets,
  ) {
    this.design = new Islands(shapes.design, cells.neighbors);
    this.macros = shapes.macros.map((own) => new Islands(own, cells.neighbors));
    const all = [this.design, ...this.macros];
    this.touching = new Set(
      cells.layers.filter((layer) => all.some((islands) => islands.canTouch(layer))),
    );
  }

  /** Finds the rails of all rows, and what touches them. */
  *addRails(onAdded: OnShare): Generator<void> {
    const { rows } = this.shapes.stored;
    let below: number[] = [];
    for (let row = 0; row + 1 < rows.length; row++) {
      const sides = [false, true].map((isTop) => this.railsIn(row, isTop));
      this.joinRows(below, sides[0]);
      below = sides[1];
      yield;
      for (let cell = rows[row]; cell < rows[row + 1]; cell += CELLS_PER_STEP) {
        const end = Math.min(cell + CELLS_PER_STEP, rows[row + 1]);
        yield* this.joinTouching(this.boxesOfRails(row, cell, end, sides));
        onAdded(end / rows[rows.length - 1]);
        yield;
      }
    }
  }

  /** Adds the islands at a point on a layer. */
  *addPoint(layer: number, x: number, y: number): Generator<void> {
    const around: Box = [x - 1, y - 1, x + 1, y + 1];
    for (const copy of [-1, ...this.shapes.copiesAt(around)]) {
      const islands = this.islandsIn(copy);
      for (const part of islands.partsIn(layer, this.shapes.toCopy(copy, around))) {
        for (const island of yield* islands.islandsOf(part)) this.nodeOf(copy, island);
      }
    }
  }

  /** Joins what touches where macros lie on the design or on each other. */
  *followIslands(): Generator<void> {
    if (this.macros.length === 0) return;
    let steps = 0;
    // This also goes through those that are added in the meantime.
    for (const [place, node] of this.nodes) {
      const [copy, island] = placeOf(place);
      for (const other of this.copiesNear(copy)) {
        const contacts = yield* this.contactsOf(copy, other);
        contacts.get(island)?.forEach((island) => this.join(node, this.nodeOf(other, island)));
        if (++steps % 200 === 0) yield;
      }
    }
  }

  /** Numbers the largest nets, and writes that into the shapes. */
  *number(names: NameFinder | null): Generator<void, LargeNets> {
    const { stored, copies } = this.shapes;
    const { rails } = this;
    const sizes = new Uint32Array(this.parents.length);
    const cellCounts = new Uint32Array(this.parents.length);
    for (let at = 0; at < rails.length; at += RAIL.numbers) {
      cellCounts[this.rootOf(rails[at + RAIL.net])] +=
        rails[at + RAIL.end] - rails[at + RAIL.first];
    }
    for (const [place, node] of this.nodes) {
      sizes[this.rootOf(node)] += this.islandAt(place).shapeCount;
    }
    yield;
    const sizeOf = (root: number) => sizes[root] + cellCounts[root];
    const roots = [...sizes.keys()]
      .filter((node) => sizeOf(node) >= LEAST_SIZE)
      .sort((a, b) => sizeOf(b) - sizeOf(a))
      .slice(0, MOST_FOUND);
    const nets = new Map(roots.map((root, i) => [root, i + 1]));
    const netOf = (node: number) => nets.get(this.rootOf(node)) ?? 0;
    for (let at = 0; at < rails.length; at += RAIL.numbers) {
      rails[at + RAIL.net] = netOf(rails[at + RAIL.net]);
    }
    yield;

    // For each island, its net in each copy that has it in one.
    const inCopies = [this.design, ...this.macros].map(() => new Map<number, NetInCopy[]>());
    const placed = roots.map((): (PlacedIsland & { rank: number })[] => []);
    for (const [place, node] of this.nodes) {
      const net = netOf(node);
      if (net === 0) continue;
      const [copy, number] = placeOf(place);
      const own = inCopies[copy < 0 ? 0 : copies.macroOf[copy] + 1];
      const known = own.get(number);
      if (known) known.push({ copy, net });
      else own.set(number, [{ copy, net }]);
      // The names of the design count more than those in macros.
      const island = this.islandAt(place);
      const rank = island.shapeCount + (copy < 0 ? 2 ** 40 : 0);
      const largest = placed[net - 1];
      if (largest.length < NAMED_ISLANDS || rank > largest.at(-1)!.rank) {
        largest.push({ copy, island, rank });
        largest.sort((a, b) => b.rank - a.rank).splice(NAMED_ISLANDS);
      }
    }
    yield;

    const meanings = new Uint16Array((copies.count + 1) * PER_COPY);
    for (const [i, islands] of [this.design, ...this.macros].entries()) {
      const numbers = numberIslands(inCopies[i], islands, meanings);
      const layers = i === 0 ? stored.loose.map(({ tiles }) => tiles) : stored.macros[i - 1].layers;
      for (const [index, tiles] of layers.entries()) {
        const { layer } = stored.layout.loose[index];
        yield* this.mark(islands, layer, tiles, numbers);
      }
    }
    const all = roots.map((root, i) => ({ cellCount: cellCounts[root], islands: placed[i] }));
    const { cells, shapes } = this;
    return new LargeNets(all, meanings, Uint32Array.from(rails), cells, shapes, names);
  }

  /** Writes the numbers of islands into the shapes on a layer. Tiles with mixed runs get larger. */
  private *mark(
    islands: Islands,
    layer: number,
    tiles: StoredTiles,
    numbers: Uint8Array,
  ): Generator<void> {
    if (!this.cells.neighbors.has(layer)) return;
    for (const [tile, { wires, boxes }] of tiles) {
      if (boxes) islands.mark(boxes.pieces, numbers);
      const mixed = wires ? islands.mark(wires.wires, numbers) : [];
      if (mixed.length > 0) {
        tiles.set(tile, { wires: splitRuns(wires!, mixed, islands.patternOf(layer)!), boxes });
      }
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

  private nodeOf(copy: number, island: number): number {
    const place = (copy + 1) * MOST_ISLANDS + island;
    let node = this.nodes.get(place);
    if (node === undefined) this.nodes.set(place, (node = this.addNode()));
    return node;
  }

  /** Those of a copy, or of the design for -1. */
  private islandsIn(copy: number): Islands {
    return copy < 0 ? this.design : this.macros[this.shapes.copies.macroOf[copy]];
  }

  private islandAt(place: number): Island {
    const [copy, island] = placeOf(place);
    return this.islandsIn(copy).all[island];
  }

  /** Finds the rails at one edge of a row. Returns where they are in the list. */
  private railsIn(row: number, isTop: boolean): number[] {
    const { rails } = this;
    const { rows } = this.shapes.stored;
    const found: number[] = [];
    let before: { end: number; layers: number[] } | null = null;
    for (let cell = rows[row]; cell < rows[row + 1]; cell++) {
      const { index, flipY } = this.shapes.cellAt(cell);
      const own = this.cells.of(index).rails[isTop !== flipY ? 1 : 0];
      if (own.length === 0) {
        before = null;
        continue;
      }
      const [start, , end] = this.shapes.spaceOf(cell, row);
      const layers = own.filter(({ isAcross }) => isAcross).map(({ layer }) => layer);
      if (before?.end === start && before.layers.some((other) => layers.includes(other))) {
        rails[found.at(-1)! + RAIL.end] = cell + 1;
      } else {
        found.push(rails.length);
        rails.push(cell, cell + 1, row * 2 + (isTop ? 1 : 0), this.addNode());
      }
      before = { end, layers };
    }
    return found;
  }

  /** Joins rails that are on the same edge between two rows. Both lists go from left to right. */
  private joinRows(below: number[], above: number[]): void {
    let next = 0;
    for (const lower of below) {
      const [start, end] = this.spanOf(lower);
      for (; next < above.length; next++) {
        const [otherStart, otherEnd] = this.spanOf(above[next]);
        if (otherStart >= end) break;
        if (otherEnd > start) this.join(this.railNode(lower), this.railNode(above[next]));
        // This one can also touch the next rail below.
        if (otherEnd > end) break;
      }
    }
  }

  private railNode(rail: number): number {
    return this.rails[rail + RAIL.net];
  }

  private spanOf(rail: number): [start: number, end: number] {
    const row = this.rails[rail + RAIL.place] >> 1;
    const [first, end] = [this.rails[rail + RAIL.first], this.rails[rail + RAIL.end]];
    return [this.shapes.spaceOf(first, row)[0], this.shapes.spaceOf(end - 1, row)[2]];
  }

  /** Lists the rails in some cells of a row, and all that is connected to them there. */
  private boxesOfRails(row: number, first: number, end: number, sides: number[][]): OuterBox[] {
    const boxes: OuterBox[] = [];
    const canTouch = ({ layer }: { layer: number }) => this.touching.has(layer);
    for (const [side, rails] of sides.entries()) {
      let next = 0;
      // The same rails of cells side by side are one box.
      let open: OuterBox[] = [];
      for (let cell = first; cell < end; cell++) {
        while (next < rails.length && this.rails[rails[next] + RAIL.end] <= cell) next++;
        if (next === rails.length || this.rails[rails[next] + RAIL.first] > cell) continue;
        const node = this.railNode(rails[next]);
        const { index, flipY } = this.shapes.cellAt(cell);
        const own = side === (flipY ? 0 : 1) ? 1 : 0;
        const kind = this.cells.of(index);
        const place = this.shapes.placeIn(cell, row);
        const added = kind.rails[own].filter(canTouch).map(({ layer, box: inCell }): OuterBox => {
          const box = place(inCell);
          const known = open.find(
            (other) =>
              other.node === node &&
              other.layer === layer &&
              other.box[1] === box[1] &&
              other.box[3] === box[3] &&
              other.box[2] >= box[0],
          );
          if (!known) {
            const rail = { layer, box, node };
            boxes.push(rail);
            return rail;
          }
          known.box[2] = Math.max(known.box[2], box[2]);
          return known;
        });
        open = added;
        for (const other of kind.besideRails[own]) {
          if (canTouch(other)) boxes.push({ layer: other.layer, box: place(other.box), node });
        }
      }
    }
    return boxes;
  }

  /** Joins the nodes of boxes with all islands that touch these. */
  private *joinTouching(boxes: OuterBox[]): Generator<void> {
    for (const [island, node] of yield* this.design.touchingAny(boxes)) {
      this.join(node, this.nodeOf(-1, island));
    }
    if (this.macros.length === 0 || boxes.length === 0) return;
    const { copies } = this.shapes;
    for (const copy of this.shapes.copiesAt(grow(extentOf(boxes.map(({ box }) => box))))) {
      const extent = grow([...copies.boxes.subarray(copy * 4, copy * 4 + 4)] as Box);
      const near = boxes
        .filter(({ box }) => overlaps(box, extent))
        .map(({ layer, box, node }) => ({ layer, box: this.shapes.toCopy(copy, box), node }));
      for (const [island, node] of yield* this.islandsIn(copy).touchingAny(near)) {
        this.join(node, this.nodeOf(copy, island));
      }
    }
  }

  /** The copies that something in a copy can touch, or in the design, which is -1. */
  private *copiesNear(copy: number): Generator<number> {
    if (copy < 0) {
      for (let other = 0; other < this.shapes.copies.count; other++) yield other;
      return;
    }
    yield -1;
    for (const other of this.shapes.copiesAt(grow(this.shapes.boxOfCopyAt(copy)))) {
      if (other !== copy) yield other;
    }
  }

  /** Which islands of the second touch those of the first, by the number of those. */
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
    const [x0, y0, x1, y1] = this.shapes.boxOfCopyAt(copy);
    return (x1 - x0) * (y1 - y0);
  }

  /** Goes through everything in the outer one that is where the inner one is. */
  private *findContacts(outer: number, inner: number): Generator<void, Contacts> {
    const { shapes } = this;
    const [own, others] = [this.islandsIn(outer), this.islandsIn(inner)];
    const found: Contacts = [new Map(), new Map()];
    let [x0, y0, x1, y1] = grow(shapes.boxOfCopyAt(inner));
    if (outer >= 0) {
      const box = grow(shapes.boxOfCopyAt(outer));
      [x0, y0] = [Math.max(x0, box[0]), Math.max(y0, box[1])];
      [x1, y1] = [Math.min(x1, box[2]), Math.min(y1, box[3])];
    }
    const layers = this.cells.layers.filter((layer) => own.has(layer) && others.canTouch(layer));
    for (const layer of layers) {
      for (let y = y0; y < y1; y += WINDOW) {
        for (let x = x0; x < x1; x += WINDOW) {
          const window: Box = [x, y, Math.min(x + WINDOW, x1), Math.min(y + WINDOW, y1)];
          for (const part of own.partsIn(layer, shapes.toCopy(outer, window))) {
            const box = shapes.toCopy(inner, shapes.fromCopy(outer, boxOf(part)));
            const touched = yield* others.touching(layer, box);
            if (touched.size === 0) continue;
            for (const a of yield* own.islandsOf(part)) {
              for (const b of touched) {
                addTo(found[0], a, b);
                addTo(found[1], b, a);
              }
            }
          }
          yield;
        }
      }
    }
    return found;
  }
}

/** For each island of one, the islands of the other that touch it, and the other way round. */
type Contacts = [Map<number, Set<number>>, Map<number, Set<number>>];

function addTo(map: Map<number, Set<number>>, key: number, value: number): void {
  const known = map.get(key);
  if (known) known.add(value);
  else map.set(key, new Set([value]));
}

function placeOf(place: number): [copy: number, island: number] {
  return [Math.floor(place / MOST_ISLANDS) - 1, place % MOST_ISLANDS];
}

function extentOf(boxes: Box[]): Box {
  const extent: Box = [Infinity, Infinity, -Infinity, -Infinity];
  for (const box of boxes) {
    extent[0] = Math.min(extent[0], box[0]);
    extent[1] = Math.min(extent[1], box[1]);
    extent[2] = Math.max(extent[2], box[2]);
    extent[3] = Math.max(extent[3], box[3]);
  }
  return extent;
}

function grow([x0, y0, x1, y1]: Box): Box {
  return [x0 - 1, y0 - 1, x1 + 1, y1 + 1];
}

interface NetInCopy {
  copy: number;
  net: number;
}

/**
 * Chooses the numbers for the islands of a macro or of the design. Those that are on the same net in
 * every copy share one. Writes to `meanings` what they are in each copy, as in `LargeNets`.
 */
function numberIslands(
  nets: Map<number, NetInCopy[]>,
  { all }: Islands,
  meanings: Uint16Array,
): Uint8Array {
  const alike = new Map<string, { islands: number[]; size: number }>();
  for (const [island, own] of nets) {
    const key = own
      .sort((a, b) => a.copy - b.copy)
      .map(({ copy, net }) => `${copy}:${net}`)
      .join();
    const known = alike.get(key) ?? { islands: [], size: 0 };
    alike.set(key, known);
    known.islands.push(island);
    known.size += all[island].shapeCount;
  }
  const numbers = new Uint8Array(all.length);
  const largest = [...alike.values()].sort((a, b) => b.size - a.size).slice(0, MOST_NETS);
  for (const [i, { islands }] of largest.entries()) {
    for (const island of islands) numbers[island] = i + 1;
    for (const { copy, net } of nets.get(islands[0])!)
      meanings[(copy + 1) * PER_COPY + i + 1] = net;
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
