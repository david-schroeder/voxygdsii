/** How far the mouse can move during a click, in CSS pixels. Hands aren't steady. */
const MOST_MOVEMENT = 4;

/** Tells clicks from drags, which move the camera. */
export class Clicks {
  /** Where the button was pressed. Null if this can't be a click any more. */
  private start: { x: number; y: number } | null = null;
  private readonly listeners: ["pointerdown" | "pointermove" | "pointerup", typeof this.press][];

  /** `onClick` gets the position from the upper left corner of the page. */
  constructor(
    private readonly canvas: HTMLElement,
    private readonly onClick: (x: number, y: number) => void,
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

  private readonly press = ({ button, isPrimary, clientX, clientY }: PointerEvent): void => {
    // A second finger zooms.
    this.start = button === 0 && isPrimary ? { x: clientX, y: clientY } : null;
  };

  private readonly move = ({ clientX, clientY }: PointerEvent): void => {
    if (!this.start) return;
    const { x, y } = this.start;
    if (Math.hypot(clientX - x, clientY - y) > MOST_MOVEMENT) this.start = null;
  };

  private readonly release = (event: PointerEvent): void => {
    this.move(event);
    if (this.start) this.onClick(event.clientX, event.clientY);
    this.start = null;
  };
}
