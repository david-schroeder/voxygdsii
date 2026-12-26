import type { Place } from "./hover";
/** How far the mouse can move during a click, in CSS pixels. Hands aren't steady. */
const MOST_MOVEMENT = 4;

/** Tells clicks from drags, which move the camera. */
export class Clicks {
  /** Where the button was pressed, and whether with Shift. Null if this can't be a click any more. */
  private start: { place: Place; isMore: boolean } | null = null;
  private readonly listeners: ["pointerdown" | "pointermove" | "pointerup", typeof this.press][];

  /**
   * `onClick` gets where the mouse was when the button was pressed, because that is what was highlighted.
   * It also gets whether to keep what was selected before.
   */
  constructor(
    private readonly canvas: HTMLElement,
    private readonly onClick: (place: Place, isMore: boolean) => void,
  ) {
    this.listeners = [
      ["pointerdown", this.press],
      ["pointermove", this.move],
      ["pointerup", this.release],
    ];
    for (const [type, listener] of this.listeners) canvas.addEventListener(type, listener);
  }

  dispose(): void {
    for (const [type, listener] of this.listeners) this.canvas.removeEventListener(type, listener);
  }

  private readonly press = (event: PointerEvent): void => {
    const { clientX: x, clientY: y, button, isPrimary, shiftKey } = event;
    // A second finger zooms.
    this.start = button === 0 && isPrimary ? { place: { x, y }, isMore: shiftKey } : null;
  };

  private readonly move = ({ clientX, clientY }: PointerEvent): void => {
    if (!this.start) return;
    const { x, y } = this.start.place;
    if (Math.hypot(clientX - x, clientY - y) > MOST_MOVEMENT) this.start = null;
  };

  private readonly release = (event: PointerEvent): void => {
    this.move(event);
    if (this.start) this.onClick(this.start.place, this.start.isMore);
    this.start = null;
  };
}
