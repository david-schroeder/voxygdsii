import { useSyncExternalStore, type ReactNode } from "react";

import type { Layout } from "@/viewer/layout";
import { COPY_NUMBERS } from "@/viewer/macros";
import type { LooseMemory } from "@/viewer/memory";
import type { Stats, View, Viewport } from "@/viewer/viewport";
import { MOST_EDGE_RAYS } from "@/viewer/smoothing";

import { formatBytes, formatCount, formatLength, formatTime } from "./format";
import { FrameChart } from "./frame-chart";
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

/** Tells how fast the renderer is, what takes memory, and what is in the layout. */
export function StatsPanel({ viewport, view }: Props) {
  return (
    <SidePanel title="Statistics" minWidth={240} defaultWidth={288} maxWidth={520}>
      {viewport && view && <Sections viewport={viewport} view={view} />}
    </SidePanel>
  );
}

function Sections({ viewport, view }: { viewport: Viewport; view: View }) {
  const stats = useSyncExternalStore(viewport.onStats, viewport.getStats);
  return (
    <div className={styles.sections}>
      <Performance view={view} stats={stats} gpuName={viewport.gpuName} />
      <GpuMemory view={view} stats={stats} />
      <PageMemory view={view} bytes={stats.pageBytes} />
      <Contents view={view} />
      <Layers view={view} />
    </div>
  );
}

function Performance({ view, stats, gpuName }: { view: View; stats: Stats; gpuName: string }) {
  const { frameRate, frameTime, frames, edgeRays, samples, width, height } = stats;
  const { readTime, sortTime } = view;
  const total = frameTime && frameTime.trace + frameTime.shade + frameTime.show;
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
              ["Tracing", frameTime.trace, "Finds out what each ray hits"],
              [
                "Coloring",
                frameTime.shade,
                "While the camera moves, this traces more rays at edges",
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
        <Fact name="Rays per pixel" hint="Each frame adds one while the camera rests">
          {samples}
        </Fact>
        <Fact
          name="Rays at edges"
          hint="While the camera moves, as many as there is time for at 60 frames per second"
        >
          {1 + edgeRays} of {1 + MOST_EDGE_RAYS}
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
function PageMemory({ view, bytes }: { view: View; bytes: number | null }) {
  const { loose, cells, library } = view.memory;
  const sum = (amountOf: (layer: LooseMemory) => number) => sumOf(loose, amountOf);
  const parts: Part[] = [
    ["Wires and vias", sum(({ wires }) => wires), "Shapes that lie on tracks"],
    ["Boxes", sum(({ boxes }) => boxes), "All other shapes, cut along a grid"],
    ["Search lists", sum(({ search }) => search), "Tell rays where to look for shapes"],
    ["Distant views", sum(({ map }) => map), "Maps of how much each layer covers"],
    ["Placed cells", cells, "Which standard cell is where"],
    ["Cell library", library, "Shapes of the standard cells"],
  ];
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
function Contents({ view: { layout, content, pdk } }: { view: View }) {
  const { cellCount, rowCount, boxCount, looseCount, hiddenCount, library, macros, min, max } =
    layout;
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
        {cellCount > 0 && (
          <>
            <Fact name="Standard cells">{formatCount(cellCount)}</Fact>
            <Fact name="Rows">{formatCount(rowCount)}</Fact>
            <Fact name="Cells in the library">{formatCount(library.cells.size)}</Fact>
            <Fact name="Boxes in cells">{formatCount(boxCount)}</Fact>
          </>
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
}

/** What each layer has outside the cells, from top to bottom. */
function Layers({ view: { layout, memory } }: { view: View }) {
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
}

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
