import { useMemo, useRef } from "react";

import { PDKS, type Pdk } from "@/pdk";
import type { NetSettings } from "@/viewer/net-settings";
import type { Content, View, Viewport } from "@/viewer/viewport";
import { LayerList } from "./layer-list";
import { NetSection } from "./net-section";
import styles from "./settings-panel.module.css";
import { SidePanel } from "./side-panel";

interface Props {
  /** Null until there is something to show. */
  view: View | null;
  /** All cells of the PDK. Empty until they are known. */
  cellNames: string[];
  /** URLs of the designs whose files are there. */
  designs: string[];
  /** The user's own file, if it is made with this PDK. */
  file: File | null;
  onOpenFile: (file: File) => void;
  onSelectPdk: (pdk: Pdk) => void;
  onSelectContent: (content: Content) => void;
  /** Gets the layers to hide, as indices into `Tech.layers`. All others are shown. */
  onHideLayers: (hidden: ReadonlySet<number>) => void;
  /** How much shows of what isn't selected, in percent. */
  restOpacity: number;
  onRestOpacity: (percent: number) => void;
  /** Null until the GPU is ready. */
  viewport: Viewport | null;
  onNetSettings: (settings: NetSettings) => void;
}
/** With more, the selection is hard to tell from the rest. */
const MOST_OPACITY = 90;
/** Lets the user choose what to show, and how. */
export function SettingsPanel(props: Props) {
  const { view, onHideLayers, restOpacity, onRestOpacity, viewport, onNetSettings, ...file } =
    props;
  return (
    <SidePanel title="Settings" side="left" minWidth={220} defaultWidth={272} maxWidth={420}>
      {view && (
        <div className={styles.sections}>
          <FileSection view={view} {...file} />
          <section aria-label="Highlighting">
            <h2>Highlighting</h2>
            <label title="How much shows of what isn’t selected, while “Darken rest” is on. With 0%, there is only the selection.">
              <span>
                Opacity of the rest <span>{restOpacity}%</span>
              </span>
              <input
                type="range"
                aria-label="Opacity of the rest"
                aria-valuetext={`${restOpacity}%`}
                max={MOST_OPACITY}
                step={5}
                value={restOpacity}
                onChange={(event) => onRestOpacity(event.target.valueAsNumber)}
              />
            </label>
          </section>
          <LayerList view={view} onHide={onHideLayers} />
          {viewport && <NetSection viewport={viewport} onChange={onNetSettings} />}
        </div>
      )}
    </SidePanel>
  );
}

type FileProps = Pick<Props, "cellNames" | "designs" | "file"> &
  Pick<Props, "onOpenFile" | "onSelectPdk" | "onSelectContent"> & { view: View };
/** The PDK, and which of its layouts or the user's files to show. */
function FileSection(props: FileProps) {
  const { view, cellNames, designs, file } = props;
  const { onOpenFile, onSelectPdk, onSelectContent } = props;
  const fileInput = useRef<HTMLInputElement>(null);
  const { pdk } = view;
  // There are hundreds of them, so don't create them again whenever a layer is hidden.
  const cellOptions = useMemo(() => {
    const sorted = cellNames.toSorted((a, b) => a.localeCompare(b, "en", { numeric: true }));
    return sorted.map((name) => (
      <option key={name} value={valueOf({ kind: "cell", name })}>
        {name}
      </option>
    ));
  }, [cellNames]);
  return (
    <section aria-label="File">
      <h2>File</h2>
      <label>
        PDK
        <select
          value={pdk.id}
          onChange={(event) => {
            const chosen = PDKS.find(({ id }) => id === event.target.value);
            if (chosen) onSelectPdk(chosen);
          }}
        >
          {PDKS.map(({ id, tech }) => (
            <option key={id} value={id}>
              {tech.name}
            </option>
          ))}
        </select>
      </label>
      <label>
        Layout
        <select
          value={valueOf(view.content)}
          onChange={(event) => onSelectContent(contentOf(event.target.value, file))}
        >
          {file && <option value="file">{file.name}</option>}
          {pdk.designs
            .filter(({ url }) => designs.includes(url))
            .map(({ name }) => (
              <option key={name} value={valueOf({ kind: "design", name })}>
                {name}
              </option>
            ))}
          <option value={valueOf({ kind: "random" })}>Random rows</option>
          <optgroup label="Single cells">{cellOptions}</optgroup>
        </select>
      </label>
      <button type="button" onClick={() => fileInput.current?.click()}>
        Open GDSII file…
      </button>
      <input
        ref={fileInput}
        type="file"
        accept=".gds,.gds2,.gdsii,.gz"
        aria-label="GDSII file"
        hidden
        onChange={({ target }) => {
          if (target.files?.[0]) onOpenFile(target.files[0]);
          // Otherwise, choosing the same file again would do nothing.
          target.value = "";
        }}
      />
    </section>
  );
}

/** Content as the value of an option, like `cell/INVx1_ASAP7_75t_R`. */
function valueOf(content: Content): string {
  if (content.kind === "random" || content.kind === "file") return content.kind;
  return `${content.kind}/${content.name}`;
}

function contentOf(value: string, file: File | null): Content {
  if (value === "file" && file) return { kind: "file", file };
  const [kind, ...name] = value.split("/");
  if (kind !== "design" && kind !== "cell") return { kind: "random" };
  return { kind, name: name.join("/") };
}
