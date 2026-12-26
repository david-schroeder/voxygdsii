/** A place on the page, from its upper left corner. */
export interface Place {
  x: number;
  y: number;
}

/** Tells where the mouse is on the canvas. */
export class Hover {
  /**
   * Whether a button is pressed. The mouse moves the camera then, or is about to select what it has
   * pointed at so far.
   */
  isPressed = false;
  /** Null if the mouse is somewhere else. */
  place: Place | null = null;
  private readonly stop = new AbortController();

  constructor(
    canvas: HTMLElement,
    private readonly onChange: () => void,
  ) {
    const { signal } = this.stop;
    for (const type of ["pointermove", "pointerdown", "pointerup"] as const) {
      canvas.addEventListener(type, this.point, { signal });
    }
    for (const type of ["pointerleave", "pointercancel"] as const) {
      canvas.addEventListener(type, this.leave, { signal });
    }
  }

  dispose(): void {
    this.stop.abort();
  }

  private readonly point = ({ buttons, clientX, clientY, pointerType }: PointerEvent): void => {
    this.isPressed = buttons !== 0;
    // Fingers don't point at anything before they touch it.
    this.place = pointerType === "touch" ? null : { x: clientX, y: clientY };
    this.onChange();
  };

  private readonly leave = (): void => {
    this.isPressed = false;
    this.place = null;
    this.onChange();
  };
}
