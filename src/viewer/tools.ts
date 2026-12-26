/** What a click selects: a shape alone, a shape with its net, or a standard cell. */
export type Tool = "shape" | "net" | "cell";

const KEYS: Partial<Record<string, Tool>> = { s: "shape", n: "net", c: "cell" };
/** Keys that are pressed for longer than this only choose a tool until they are released, in ms. */
const HOLD_TIME = 300;

/**
 * Knows which tool is active. Tapping its key or its button chooses another one, or none if it was active
 * already. Holding the key down uses the tool until it is released.
 */
export class Tools {
  private chosen: Tool | null = "net";
  /** The keys that are held down, with the latest one last. */
  private held: { tool: Tool; since: number; isUsed: boolean }[] = [];
  private readonly stop = new AbortController();

  constructor(
    private readonly onChange: () => void,
    page: EventTarget = window,
    private readonly now = () => performance.now(),
  ) {
    const { signal } = this.stop;
    page.addEventListener("keydown", this.press as EventListener, { signal });
    page.addEventListener("keyup", this.release as EventListener, { signal });
    // Nobody tells when a key is released in another window.
    page.addEventListener("blur", () => this.change(() => (this.held = [])), { signal });
  }

  /** Null if clicks don't select anything. */
  get active(): Tool | null {
    return this.held.at(-1)?.tool ?? this.chosen;
  }

  /** Chooses a tool, or none if it was chosen before. */
  toggle(tool: Tool): void {
    this.change(() => this.choose(tool));
  }
  /** Has to be called when the tool has selected something. A key that is held down goes back then. */
  use(): void {
    for (const key of this.held) key.isUsed = true;
  }

  dispose(): void {
    this.stop.abort();
  }

  private readonly press = (event: KeyboardEvent): void => {
    const tool = isShortcut(event) && KEYS[event.key.toLowerCase()];
    // Keys that are held down repeat.
    if (!tool || this.held.some((key) => key.tool === tool)) return;
    event.preventDefault();
    this.change(() => this.held.push({ tool, since: this.now(), isUsed: false }));
  };

  private readonly release = ({ key }: KeyboardEvent): void => {
    const tool = KEYS[key.toLowerCase()];
    const released = this.held.find((key) => key.tool === tool);
    if (!released) return;
    this.change(() => {
      this.held = this.held.filter((key) => key !== released);
      const isTap = !released.isUsed && this.now() - released.since < HOLD_TIME;
      if (isTap) this.choose(released.tool);
    });
  };

  private choose(tool: Tool): void {
    this.chosen = tool === this.chosen ? null : tool;
  }
  private change(apply: () => void): void {
    const before = this.active;
    apply();
    if (this.active !== before) this.onChange();
  }
}

/** Whether a key is for the viewer, and not for the browser, or for what the user types into. */
export function isShortcut({ ctrlKey, altKey, metaKey, repeat, target }: KeyboardEvent): boolean {
  if (ctrlKey || altKey || metaKey || repeat) return false;
  const { tagName, type, isContentEditable } = (target ?? {}) as Partial<HTMLInputElement>;
  // Letters choose something in a menu. Checkboxes, sliders and buttons don't need them.
  if (isContentEditable || tagName === "SELECT" || tagName === "TEXTAREA") return false;
  return tagName !== "INPUT" || ["checkbox", "range", "file"].includes(type ?? "");
}
