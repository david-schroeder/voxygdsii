import { BlockNets, findRail, MOST_PARTS, RAIL, type Part } from "./block-nets";
import { BoxMap } from "./box-map";
import { HIGH_RAIL, NO_RAIL, type CellNets } from "./cell-nets";
import type { Box } from "./drawings";
import { boxOf, type Island, type Islands, type Pattern } from "./islands";
import type { OnShare } from "./load-progress";
import { MOST_NETS, NET_SHIFT } from "./loose-layers";
import { boxOfCopy, COPY_NUMBERS } from "./macros";
import type { Owner, PlacedShapes } from "./placed-shapes";
import { PLACED_NUMBERS } from "./rows";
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
/** About how much of the search is done once the rails are, from 0 to 1. */
const RAILS_END = 0.95;
/** Numbers per copy in `meanings`. */
const PER_COPY = MOST_NETS + 1;
/** Where the number of a rail is in `NetMarks.rows`, behind the end of the rail. */
export const RAIL_SHIFT = 29;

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
    /** They are numbered from 1 on. */
    private readonly all: LargeNet[],
    /**
     * PER_COPY numbers for the design, and then for each copy in `CopyMap`. They have the net that
     * each number in the shapes stands for, or 0.
     */
    private readonly meanings: Uint16Array,
    /** As in `BlockNets.rails`, for all groups of rows. The last number is like those in the shapes. */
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
 * Connects the islands and rails of the design with those in every copy of a macro. What is connected within
 * one of them is one node. Nodes that are connected have the same root.
 */
class NetGraph {
  /** The design, and then the macros. */
  private readonly blocks: BlockNets[];
  /** For each node one that is closer to the root. That of the root is itself. */
  private readonly parents: number[] = [];
  /** The nodes, by what `placeOf` takes apart. */
  private readonly nodes = new Map<number, number>();
  /** Which islands and rails of two macros touch, for each way that they lie on each other. */
  private readonly contacts = new Map<string, Contacts>();
  /** The boxes around the copies of macros, with their rows. */
  private readonly boxes: Int32Array;
  private readonly map: BoxMap;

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
  }

  /** Finds the rails of all rows, and what touches them. Those of macros are only searched once. */
  *addRails(onAdded: OnShare): Generator<void> {
    const total = this.blocks.reduce((sum, { cellCount }) => sum + cellCount, 0);
    let done = 0;
    const onCells = (count: number) => {
      done += count;
      onAdded(done / total);
    };
    const roots: number[][] = [];
    for (const block of this.blocks) {
      yield* block.addRails(onCells);
      roots.push([...block.rootsOfRails()]);
    }
    for (let copy = -1; copy < this.shapes.copies.count; copy++) {
      for (const root of roots[this.blockOf(copy)]) this.nodeOf(copy, root);
      yield;
    }
  }

  /** Adds the islands at a point on a layer. */
  *addPoint(layer: number, x: number, y: number): Generator<void> {
    const around: Box = [x - 1, y - 1, x + 1, y + 1];
    for (const copy of [-1, ...this.shapes.copiesAt(around)]) {
      const { islands } = this.blocks[this.blockOf(copy)];
      for (const part of islands.partsIn(layer, this.shapes.toCopy(copy, around))) {
        for (const island of yield* islands.islandsOf(part)) this.nodeOf(copy, island);
      }
    }
  }

  /** Joins what touches where macros lie on the design or on each other. */
  *followIslands(): Generator<void> {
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
      }
      for (const { other, contacts } of others) {
        contacts.get(number)?.forEach((touched) => this.join(node, this.nodeOf(other, touched)));
      }
      if (++steps % 500 === 0) yield;
    }
  }

  /** Numbers the largest nets, and writes that into the shapes. */
  *number(names: NameFinder | null): Generator<void, LargeNets> {
    const { stored, copies } = this.shapes;
    const parts = this.blocks.map((block) => block.parts());
    for (const own of parts) {
      for (const { islands } of own.values()) {
        islands.sort((a, b) => b.shapeCount - a.shapeCount).splice(NAMED_ISLANDS);
      }
    }
    yield;
    const partAt = (copy: number, number: number) => parts[this.blockOf(copy)].get(number)!;
    const sizes = new Float64Array(this.parents.length);
    const cellCounts = new Float64Array(this.parents.length);
    for (const [place, node] of this.nodes) {
      const { shapeCount, cellCount } = partAt(...placeOf(place));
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
    const placed = roots.map((): (PlacedIsland & { rank: number })[] => []);
    for (const [place, node] of this.nodes) {
      const net = nets.get(this.rootOf(node)) ?? 0;
      if (net === 0) continue;
      const [copy, number] = placeOf(place);
      const own = inCopies[this.blockOf(copy)];
      const known = own.get(number);
      if (known) known.push({ copy, net });
      else own.set(number, [{ copy, net }]);
      const largest = placed[net - 1];
      for (const island of partAt(copy, number).islands) {
        // The names of the design count more than those in macros.
        const rank = island.shapeCount + (copy < 0 ? 2 ** 40 : 0);
        if (largest.length === NAMED_ISLANDS && rank <= largest.at(-1)!.rank) break;
        largest.push({ copy, island, rank });
        largest.sort((a, b) => b.rank - a.rank).splice(NAMED_ISLANDS);
      }
    }
    yield;

    const meanings = new Uint16Array((copies.count + 1) * PER_COPY);
    const rails = this.shapes.rows.map((): number[] => []);
    for (const [i, block] of this.blocks.entries()) {
      const byRoot = numberParts(inCopies[i], parts[i], meanings);
      const numberOf = (number: number) => byRoot.get(block.rootOf(number)) ?? 0;
      const numbers = Uint8Array.from(block.islands.all, (_, island) => numberOf(island));
      for (const [k, own] of block.rails.entries()) {
        for (let at = 0; at < own.length; at += RAIL.numbers) {
          own[at + RAIL.number] = numberOf(own[at + RAIL.number]);
        }
        rails[this.shapes.rows.indexOf(block.groups[k])] = own;
      }
      yield;
      const layers = i === 0 ? stored.loose.map(({ tiles }) => tiles) : stored.macros[i - 1].layers;
      for (const [index, tiles] of layers.entries()) {
        const { layer } = stored.layout.loose[index];
        yield* this.mark(block.islands, layer, tiles, numbers);
      }
    }
    const all = roots.map((root, i) => ({ cellCount: cellCounts[root], islands: placed[i] }));
    const { cells, shapes } = this;
    return new LargeNets(all, meanings, joinLists(rails), cells, shapes, names);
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
        const split = splitRuns(wires!, mixed, islands.patternOf(layer)!);
        tiles.set(tile, { wires: { ...split, origin: wires!.origin }, boxes });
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

  /** The node of an island or a rail in a copy, or in the design for -1. */
  private nodeOf(copy: number, number: number): number {
    const place = (copy + 1) * MOST_PARTS + this.blocks[this.blockOf(copy)].rootOf(number);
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

  /** What of the second touches islands and rails of the first, by the roots of those. */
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
    const layers = this.cells.layers.filter(
      (layer) =>
        own.islands.has(layer) && (others.islands.canTouch(layer) || others.canTouchRails(layer)),
    );
    const eachWindow = function* (): Generator<Box> {
      for (let y = y0; y < y1; y += WINDOW) {
        for (let x = x0; x < x1; x += WINDOW) {
          yield [x, y, Math.min(x + WINDOW, x1), Math.min(y + WINDOW, y1)];
        }
      }
    };
    for (const layer of layers) {
      for (const window of eachWindow()) {
        for (const part of own.islands.partsIn(layer, shapes.toCopy(outer, window))) {
          const box = shapes.toCopy(inner, shapes.fromCopy(outer, boxOf(part)));
          const touched = yield* others.islands.touching(layer, box);
          for (const rail of others.railsTouching(layer, box)) touched.add(rail);
          if (touched.size === 0) continue;
          for (const a of yield* own.islands.islandsOf(part)) for (const b of touched) add(a, b);
        }
        yield;
      }
    }
    if (own.groups.length === 0) return found;
    for (const window of eachWindow()) {
      const rails = own.railsNear(shapes.toCopy(outer, window)).map(({ layer, box, node }) => ({
        ...{ layer, node, box: shapes.toCopy(inner, shapes.fromCopy(outer, box)) },
      }));
      for (const [island, rail] of yield* others.islands.touchingAny(rails)) add(rail, island);
      for (const { layer, box, node } of rails) {
        for (const rail of others.railsTouching(layer, box)) add(node, rail);
      }
      yield;
    }
    return found;
  }
}

/** For each part of one, by its root, the parts of the other that touch it, and the other way round. */
type Contacts = [Map<number, Set<number>>, Map<number, Set<number>>];

function addTo(map: Map<number, Set<number>>, key: number, value: number): void {
  const known = map.get(key);
  if (known) known.add(value);
  else map.set(key, new Set([value]));
}

function placeOf(place: number): [copy: number, number: number] {
  return [Math.floor(place / MOST_PARTS) - 1, place % MOST_PARTS];
}

function joinLists(lists: number[][]): Uint32Array {
  const joined = new Uint32Array(lists.reduce((sum, { length }) => sum + length, 0));
  let next = 0;
  for (const list of lists) {
    joined.set(list, next);
    next += list.length;
  }
  return joined;
}

function grow([x0, y0, x1, y1]: Box): Box {
  return [x0 - 1, y0 - 1, x1 + 1, y1 + 1];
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
  parts: Map<number, Part>,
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
    const { shapeCount, cellCount } = parts.get(root)!;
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
