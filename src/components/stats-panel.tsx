import { memo, useSyncExternalStore, type ReactNode } from "react";

import { totalTimeOf } from "@/viewer/frame-history";
import type { Layout } from "@/viewer/layout";
import { COPY_NUMBERS } from "@/viewer/macros";
import type { LooseMemory } from "@/viewer/memory";
import { isSameGroup, type FoundShape, type Links } from "@/viewer/shape-finder";
import type { Tool } from "@/viewer/tools";
import type { Stats, View, Viewport } from "@/viewer/viewport";

import { formatBytes, formatCount, formatExactLength, formatLength, formatTime } from "./format";
import { FrameChart } from "./frame-chart";
import { nameOfCell, nameOfNet } from "./names";
import { SidePanel } from "./side-panel";
import styles from "./stats-panel.module.css";

interface Props {
  /** Null until the GPU is ready. */
  viewport: Viewport | null;
  /** Null until there is something to show. */
  view: View | null;
}

/** How many missing cells to list by name. */
const LISTED_NAMES = 20;
/** The same for what is selected, and for what is connected to it. */
const LISTED_SHAPES = 50;
/** Tells what is selected, how fast the renderer is, what takes memory, and what is in the layout. */
export function StatsPanel({ viewport, view }: Props) {
  return (
    <SidePanel title="Statistics" side="right" minWidth={240} defaultWidth={288} maxWidth={520}>
      {viewport && view && <Sections viewport={viewport} view={view} />}
    </SidePanel>
  );
}

function Sections({ viewport, view }: { viewport: Viewport; view: View }) {
  const stats = useSyncExternalStore(viewport.onStats, viewport.getStats);
  return (
    <div className={styles.sections}>
      <Selection viewport={viewport} view={view} />
      <Performance view={view} stats={stats} gpuName={viewport.gpuName} />
      <GpuMemory view={view} stats={stats} />
      <PageMemory view={view} stats={stats} />
      <Contents layout={view.layout} content={view.content} pdk={view.pdk} />
      <Layers layout={view.layout} memory={view.memory} />
    </div>
  );
}

/** What is selected, and what is known about the shape or the standard cell that was clicked last. */
function Selection({ viewport, view }: { viewport: Viewport; view: View }) {
  const shapes = useSyncExternalStore(viewport.onSelection, viewport.getSelection);
  const { links, isWaiting } = useSyncExternalStore(viewport.onSelection, viewport.getSurroundings);
  const { showsConnected } = useSyncExternalStore(viewport.onHandling, viewport.getHandling);
  const latest = shapes.at(-1);
  if (!latest) {
    return (
      <section aria-label="Selection">
        <h2>Selection</h2>
        <p>
          Click to select what is highlighted. The tools below the image decide whether that is a
          shape, a net or a standard cell. With <kbd>Shift</kbd>, a click selects more, or deselects
          one.
        </p>
      </section>
    );
  }
  const what = kindOf(latest);
  return (
    <section className={styles.selection} aria-label="Selection">
      <h2>
        {shapes.length > 1 ? `${formatCount(shapes.length)} selected` : `Selected ${what}`}
        <button type="button" onClick={() => viewport.select([])}>
          {shapes.length > 1 ? "Deselect all" : "Deselect"}
        </button>
      </h2>
      {shapes.length > 1 && (
        <>
          <ul className={styles.selected}>
            {shapes
              .slice(-LISTED_SHAPES)
              .toReversed()
              .map((shape, i) => {
                const { name, kind } = titleOf(shape, view.layout);
                const deselect = () => viewport.select(shapes.filter((other) => other !== shape));
                return (
                  <li key={shapes.length - i}>
                    <span>
                      {name} <small>{kind}</small>
                    </span>
                    <button type="button" aria-label={`Deselect ${name}`} onClick={deselect}>
                      ×
                    </button>
                  </li>
                );
              })}
            {shapes.length > LISTED_SHAPES && (
              <li>and {formatCount(shapes.length - LISTED_SHAPES)} more</li>
            )}
          </ul>
          <h3>Latest {what}</h3>
        </>
      )}
      <Details shape={latest} view={view} viewport={viewport} />
      {links && <Connected shape={latest} links={links} viewport={viewport} />}
      {showsConnected && isWaiting && (
        <p>What is connected shows up once the search for supplies has ended.</p>
      )}
    </section>
  );
}

/** Lists what a cell's pins are connected to, or the pins that a net goes to. A click selects it instead. */
function Connected(props: { shape: FoundShape; links: Links; viewport: Viewport }) {
  const { shape, links, viewport } = props;
  const isCell = shape.wholeCell !== null;
  // Supplies go nearly everywhere, and other nets of that size aren't followed.
  if (!isCell && shape.net?.size !== "whole") return null;
  const listed = links.links.slice(0, LISTED_SHAPES);
  return (
    <>
      <h3>{isCell ? "Nets at its pins" : "Pins that it goes to"}</h3>
      {listed.length === 0 && (
        <p>
          {isCell ? "It has none, apart from supplies." : "It doesn’t get to any standard cell."}
        </p>
      )}
      <ul className={`${styles.selected} ${styles.links}`} aria-label="Connected">
        {listed.map(({ pin, to }, i) => {
          // Signals go from outputs to inputs.
          const isAway = isCell === (pin.role === "output");
          const name = isCell ? nameOfNet(to) : nameOfCell(to);
          const isLarge = to.net !== null && to.net.size !== "whole";
          return (
            <li key={i}>
              <button
                type="button"
                title={`${isCell ? "Net" : to.cell}. Click to select it instead, or with Shift as well.`}
                onClick={({ shiftKey }) => viewport.pick(to, shiftKey)}
              >
                <small>{isCell ? pin.name : ""}</small>
                <small>{isAway ? "→" : "←"}</small>
                <span>
                  {name} <small>{isCell ? (isLarge ? "large" : "") : pin.name}</small>
                </span>
              </button>
            </li>
          );
        })}
        {links.count > listed.length && (
          <li>and {formatCount(links.count - listed.length)} more</li>
        )}
      </ul>
    </>
  );
}

/** Shapes that don't conduct aren't on a net. */
function kindOf({ tool, net }: FoundShape): Tool {
  return tool === "net" && !net ? "shape" : tool;
}

/** What to call something that is selected in a list. */
function titleOf(shape: FoundShape, { library }: Layout) {
  const { cell, instance, net, layer } = shape;
  const { name } = library.tech.layers[layer];
  switch (kindOf(shape)) {
    case "cell":
      return { name: nameOfCell(shape), kind: instance ? cell : "Cell" };
    case "net":
      return { name: nameOfNet(shape), kind: net!.name ? "Net" : `Net on ${name}` };
    case "shape":
      return { name, kind: "Shape" };
  }
}
function Details(props: { shape: FoundShape; view: View; viewport: Viewport }) {
  const { shape, view, viewport } = props;
  const { tool, cell, blocks, instance, net, wholeCell, isReached, layer: index } = shape;
  const { barred } = useSyncExternalStore(viewport.onHandling, viewport.getHandling);
  const isBarred = barred.some((own) => isSameGroup(own, shape));
  const layer = view.layout.library.tech.layers[index];
  // Nets that were found through a cell have no shape that was clicked.
  const isPlaced = !isReached || wholeCell !== null;
  const { size, position } = placeOf(wholeCell ? [wholeCell.space] : shape.boxes, view.layout);
  return (
    <>
      <dl>
        {!isReached && (
          <Fact name="Layer" hint={tool === "shape" ? undefined : "Of the shape that was clicked"}>
            <span className={styles.swatch} style={{ background: layer.color }} />
            {layer.name}
          </Fact>
        )}
        {isPlaced && (
          <Fact name="Size" hint="Along x and along y">
            {size.map(formatExactLength).join(" × ")}
          </Fact>
        )}
        {isPlaced && !wholeCell && (
          <Fact name="Height" hint="Where the layer is, from the silicon">
            {[layer.bottom, layer.bottom + layer.thickness].map(formatExactLength).join(" to ")}
          </Fact>
        )}
        {isPlaced && (
          <Fact name="Position" hint="Of the lower left corner in the file, along x and along y">
            {position.map(formatExactLength).join(", ")}
          </Fact>
        )}
        {net?.name && <Fact name="Net">{net.name}</Fact>}
        {(net?.size === "whole" || net?.size === "large") && net.cellCount > 0 && (
          <Fact name="Connected cells" hint="Standard cells that the net goes to">
            {formatCount(net.cellCount)}
          </Fact>
        )}
        {isPlaced && cell !== null && <Fact name="Standard cell">{cell}</Fact>}
        {isPlaced && instance !== null && <Fact name="Instance">{instance}</Fact>}
        {isPlaced && blocks.length > 0 && (
          <Fact name="Block" hint="A cell that the design has several times">
            {blocks.join(" › ")}
          </Fact>
        )}
      </dl>
      {net?.size === "whole" && (
        <button
          type="button"
          aria-pressed={isBarred}
          title="“Drivers” and “Loads” end at this net then, like at supplies."
          onClick={() => viewport.bar(shape, !isBarred)}
        >
          {isBarred ? "Follow it again" : "Don’t follow it"}
        </button>
      )}
      {net?.size === "unknown" && (
        <p>This net is large. The search for such nets is still running.</p>
      )}
      {net?.size === "too large" && (
        <p>The net is too large to follow. Only the shape itself is highlighted.</p>
      )}
    </>
  );
}

/** How large something is, and where its lower left corner is in the file. Both are in nm. */
function placeOf(boxes: FoundShape["boxes"], { origin, library }: Layout) {
  const low = [0, 1].map((axis) => Math.min(...boxes.map((box) => box[axis])));
  const high = [2, 3].map((axis) => Math.max(...boxes.map((box) => box[axis])));
  return {
    size: low.map((v, axis) => (high[axis] - v) * library.nmPerUnit),
    position: low.map((v, axis) => (v + origin[axis]) * library.nmPerUnit),
  };
}

function Performance({ view, stats, gpuName }: { view: View; stats: Stats; gpuName: string }) {
  const { frameRate, frameTime, frames, samples, width, height } = stats;
  const { readTime, sortTime } = view;
  const total = frameTime && totalTimeOf(frameTime);
  return (
    <section>
      <h2>Performance</h2>
      <dl className={styles.tiles}>
        <Fact name="Frames per second">{frameRate === null ? "–" : Math.round(frameRate)}</Fact>
        <Fact name="GPU time per frame">{total === null ? "–" : formatTime(total)}</Fact>
      </dl>
      {frameTime ? (
        <>
          <FrameChart frames={frames} />
          <Parts
            format={formatTime}
            parts={[
              ["Maps", frameTime.maps, "Draws detailed maps of what comes into view"],
              ["Tracing", frameTime.trace, "Finds out what each ray hits"],
              [
                "Coloring",
                frameTime.shade,
                "Also uses what the rays of the frames before have hit",
              ],
              ["Showing", frameTime.show, "Copies the image to the canvas"],
            ]}
          />
        </>
      ) : (
        <p>This browser can’t measure how long the GPU takes.</p>
      )}
      <dl>
        {frameTime && frameTime.trace > 0 && (
          <Fact name="Rays per second">
            {formatCount(Math.round((width * height) / frameTime.trace / 1e3))} million
          </Fact>
        )}
        <Fact name="Image">
          {width} × {height}
        </Fact>
        <Fact
          name="Rays per pixel"
          hint="Each frame adds one. While the camera moves, images only have the latest ones"
        >
          {samples}
        </Fact>
        {readTime !== null && (
          <Fact name="Opening the file" hint="Reads it, and sorts what is in it at the same time">
            {formatTime(readTime)}
          </Fact>
        )}
        <Fact name="Sorting on the GPU" hint="Also draws the maps for distant views">
          {formatTime(sortTime)}
        </Fact>
        <Fact name="GPU">
          <span data-testid="gpu">{gpuName}</span>
        </Fact>
      </dl>
    </section>
  );
}

function GpuMemory({ view: { tileCount }, stats }: { view: View; stats: Stats }) {
  const { tiles, loadedTiles, maps, cells, libraries } = stats.gpuMemory;
  const parts: Part[] = [
    ["Shapes", tiles, "Room for the shapes outside cells that rays need"],
    ["Distant views", maps, "Maps of how much each visible layer covers"],
    ["Placed cells", cells, "Which standard cell is where"],
    ["Cell library", libraries, "Shapes of the standard cells, also of PDKs shown before"],
    ["Image", stats.imageBytes, "The browser’s own copies of it come on top"],
  ];
  return (
    <Memory title="GPU memory" total={totalOf(parts)} parts={parts}>
      {tileCount > 0 && (
        <dl>
          <Fact name="Tiles loaded" hint="Shapes are loaded in square tiles where rays need them">
            {formatCount(loadedTiles)} of {formatCount(tileCount)}
          </Fact>
        </dl>
      )}
    </Memory>
  );
}

/** `bytes` is what the browser says that the page uses, if it does. */
function PageMemory({ view, stats }: { view: View; stats: Stats }) {
  const { loose, cells, library } = view.memory;
  const { pageBytes: bytes, nameBytes: names } = stats;
  const sum = (amountOf: (layer: LooseMemory) => number) => sumOf(loose, amountOf);
  const parts: Part[] = [
    ["Wires and vias", sum(({ wires }) => wires), "Shapes that lie on tracks"],
    ["Boxes", sum(({ boxes }) => boxes), "All other shapes, cut along a grid"],
    ["Search lists", sum(({ search }) => search), "Tell rays where to look for shapes"],
    ["Distant views", sum(({ map }) => map), "Maps of how much each layer covers"],
    ["Placed cells", cells, "Which standard cell is where"],
    ["Cell library", library, "Shapes of the standard cells"],
  ];
  if (names > 0) parts.push(["Names", names, "What the file calls nets and instances"]);
  const known = totalOf(parts);
  if (bytes !== null) {
    parts.push(["Other", Math.max(bytes - known, 0), "The app, and what it has shown before"]);
  }
  return <Memory title="Page memory" total={totalOf(parts)} parts={parts} />;
}

interface MemoryProps {
  title: string;
  total: number;
  parts: Part[];
  children?: ReactNode;
}

function Memory({ title, total, parts, children }: MemoryProps) {
  return (
    <section>
      <h2>
        {title} <span>{formatBytes(total)}</span>
      </h2>
      <Parts parts={parts} format={formatBytes} />
      {children}
    </section>
  );
}

/** What is in the file. */
// This stays the same when statistics come in or layers are hidden.
const Contents = memo(function Contents(props: Pick<View, "layout" | "content" | "pdk">) {
  const { layout, content, pdk } = props;
  const { cellCount, flatCellCount, rowCount, boxCount, looseCount, hiddenCount } = layout;
  const { library, macros, min, max } = layout;
  const [width, height] = [0, 1].map((axis) => formatLength(max[axis] - min[axis]));
  const missing = missingIn(layout);
  const copyCount = macros.reduce((sum, { copies }) => sum + copies.length / COPY_NUMBERS, 0);
  return (
    <section>
      <h2>Layout</h2>
      <dl>
        <Fact name="PDK">{pdk.tech.name}</Fact>
        {content.kind === "file" && <Fact name="File size">{formatBytes(content.file.size)}</Fact>}
        <Fact name="Size">
          {width} × {height}
        </Fact>
        {cellCount + flatCellCount > 0 && (
          <>
            <Fact name="Standard cells">{formatCount(cellCount + flatCellCount)}</Fact>
            <Fact name="Rows">{formatCount(rowCount)}</Fact>
            <Fact name="Cells in the library">{formatCount(library.cells.size)}</Fact>
            <Fact name="Boxes in cells">{formatCount(boxCount)}</Fact>
          </>
        )}
        {flatCellCount > 0 && (
          <Fact
            name="Cells off the rows"
            hint="They don’t line up with the others, so their shapes count as outside cells. The Cell tool finds them, too"
          >
            {formatCount(flatCellCount)}
          </Fact>
        )}
        {looseCount > 0 && <Fact name="Shapes outside cells">{formatCount(looseCount)}</Fact>}
        {macros.length > 0 && (
          <Fact
            name="Repeated blocks"
            hint={`Stored only once: ${macros.map(({ name }) => name).join(", ")}`}
          >
            {formatCount(copyCount)} copies of {formatCount(macros.length)}
          </Fact>
        )}
        {hiddenCount > 0 && (
          <Fact name="Hidden by cells" hint="Left out, because cells have metal all around them">
            {formatCount(hiddenCount)}
          </Fact>
        )}
      </dl>
      {missing.count > 0 && (
        <details>
          <summary>{formatCount(missing.count)} not shown</summary>
          <ul>
            {missing.reasons.map((reason) => (
              <li key={reason}>{reason}</li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
});

/** What each layer has outside the cells, from top to bottom. */
const Layers = memo(function Layers({ layout, memory }: Pick<View, "layout" | "memory">) {
  if (layout.loose.length === 0) return null;
  const { layers } = layout.library.tech;
  const rows = layout.loose
    .map(({ layer, count }, i) => {
      const { wires, boxes, search, map } = memory.loose[i];
      return { ...layers[layer], count, bytes: wires + boxes + search + map };
    })
    .reverse();
  const largest = Math.max(...rows.map(({ bytes }) => bytes));
  return (
    <section>
      <h2>Layers outside cells</h2>
      <table className={styles.layers}>
        <thead>
          <tr>
            <th scope="col">Layer</th>
            <th scope="col">Shapes</th>
            <th scope="col" colSpan={2}>
              Memory
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ name, color, count, bytes }) => (
            <tr key={name}>
              <th scope="row">
                <span className={styles.swatch} style={{ background: color }} />
                {name}
              </th>
              <td>{formatCount(count)}</td>
              <td className={styles.bar}>
                <Bar share={bytes / largest} />
              </td>
              <td>{formatBytes(bytes)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
});

function Fact({ name, hint, children }: { name: string; hint?: string; children: ReactNode }) {
  return (
    <div title={hint}>
      <dt>{name}</dt>
      <dd>{children}</dd>
    </div>
  );
}

type Part = [name: string, amount: number, hint: string];

/** Parts of a whole, with bars that compare them. */
function Parts({ parts, format }: { parts: Part[]; format: (amount: number) => string }) {
  const largest = Math.max(...parts.map(([, amount]) => amount));
  return (
    <table>
      <tbody>
        {parts.map(([name, amount, hint]) => (
          <tr key={name} title={hint}>
            <th scope="row">{name}</th>
            <td className={styles.bar}>
              <Bar share={amount / largest} />
            </td>
            <td>{format(amount)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Bar({ share }: { share: number }) {
  return <div style={{ width: `${(share || 0) * 100}%` }} />;
}

function sumOf<T>(items: T[], amountOf: (item: T) => number): number {
  return items.reduce((sum, item) => sum + amountOf(item), 0);
}

function totalOf(parts: Part[]): number {
  return sumOf(parts, ([, amount]) => amount);
}

/** Counts what is missing from the picture, and says why. */
function missingIn({ skipped, library }: Layout): { count: number; reasons: string[] } {
  const { cells, shapes, other, missing, tops } = skipped;
  const { layers } = library.tech;
  const reasons = [...shapes]
    .sort(([a], [b]) => layers[a].bottom - layers[b].bottom)
    .map(
      ([layer, count]) =>
        `${layers[layer].name}: ${formatCount(count)} shapes with slanted edges or cut by other layers`,
    );
  if (cells > 0) reasons.push(`${formatCount(cells)} cells off the rows`);
  if (other > 0) reasons.push(`${formatCount(other)} paths or cells at odd angles`);
  if (tops > 0) reasons.push(`${formatCount(tops)} cells outside the largest one`);
  const names = [...missing].map(
    ([name, count]) => `Not in the file: ${name} × ${formatCount(count)}`,
  );
  reasons.push(...names.slice(0, LISTED_NAMES));
  const unlisted = names.length - LISTED_NAMES;
  if (unlisted > 0) reasons.push(`${formatCount(unlisted)} other cells that aren’t in the file`);
  const counts = [cells, other, tops, ...shapes.values(), ...missing.values()];
  return { count: sumOf(counts, (count) => count), reasons };
}
