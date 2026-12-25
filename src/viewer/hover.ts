/** What can be selected: a shape with its net while Ctrl is held down, or a standard cell with Alt. */
export type Target = "net" | "cell";

/** What the mouse points at, from the upper left corner of the page. */
export interface Aim {
  x: number;
  y: number;
  target: Target;
}

export function targetOf({ ctrlKey, altKey }: Pick<MouseEvent, "ctrlKey" | "altKey">) {
  if (ctrlKey) return "net";
  return altKey ? "cell" : null;
}

/** Tells where the mouse is on the canvas while a key is held down that selects something. */
export class Hover {
  /**
   * Whether a button is pressed. The mouse moves the camera then, or is about to select what it has
   * pointed at so far.
   */
  isPressed = false;
  private place: { x: number; y: number } | null = null;
  private target: Target | null = null;
  private readonly stop = new AbortController();

  constructor(
    canvas: HTMLElement,
    private readonly onChange: () => void,
    page: EventTarget = window,
  ) {
    const { signal } = this.stop;
    for (const type of ["pointermove", "pointerdown", "pointerup"] as const) {
      canvas.addEventListener(type, this.point, { signal });
    }
    for (const type of ["pointerleave", "pointercancel"] as const) {
      canvas.addEventListener(type, this.leave, { signal });
    }
    page.addEventListener("keydown", this.press as EventListener, { signal });
    page.addEventListener("keyup", this.press as EventListener, { signal });
    // Nobody tells when a key is released in another window, like after Alt+Tab.
    page.addEventListener("blur", () => this.take(null), { signal });
  }

  /** Null if there is nothing to highlight. */
  get aim(): Aim | null {
    return this.place && this.target && { ...this.place, target: this.target };
  }

  dispose(): void {
    this.stop.abort();
  }

  private readonly point = (event: PointerEvent): void => {
    this.isPressed = event.buttons !== 0;
    this.place = { x: event.clientX, y: event.clientY };
    this.target = targetOf(event);
    this.onChange();
  };

  private readonly leave = (): void => {
    this.isPressed = false;
    this.place = null;
    this.onChange();
  };

  private readonly press = (event: KeyboardEvent): void => {
    const { key, code, type, ctrlKey, altKey } = event;
    // On Linux, Alt is called Meta if Shift was pressed before.
    const isAlt = key === "Alt" || (key === "Meta" && code.startsWith("Alt"));
    if (key !== "Control" && !isAlt) return;
    // Otherwise, releasing Alt opens the browser's menu.
    if (isAlt && this.place) event.preventDefault();
    // Browsers don't agree on whether the other two include the key itself.
    const isDown = type === "keydown";
    this.take(
      targetOf({
        ctrlKey: key === "Control" ? isDown : ctrlKey,
        altKey: isAlt ? isDown : altKey,
      }),
    );
  };

  private take(target: Target | null): void {
    // Keys that are held down repeat.
    if (target === this.target) return;
    this.target = target;
    this.onChange();
  }
}
