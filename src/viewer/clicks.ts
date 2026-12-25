import { targetOf, type Aim } from "./hover";

/** How far the mouse can move during a click, in CSS pixels. Hands aren't steady. */
const MOST_MOVEMENT = 4;

/** Finds clicks that select something. Dragging moves the camera, also with the same keys. */
export class Clicks {
  /** Where the button was pressed, and whether with Shift. Null if this can't be a click any more. */
  private start: { aim: Aim; isMore: boolean } | null = null;
  private readonly listeners: ["pointerdown" | "pointermove" | "pointerup", typeof this.press][];

  /**
   * `onClick` gets what was highlighted when the button was pressed, and whether to keep what was selected
   * before.
   */
  constructor(
    private readonly canvas: HTMLElement,
    private readonly onClick: (aim: Aim, isMore: boolean) => void,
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
    const target = targetOf(event);
    // A second finger zooms.
    const isClick = event.button === 0 && event.isPrimary && target;
    this.start = isClick
      ? { aim: { x: event.clientX, y: event.clientY, target }, isMore: event.shiftKey }
      : null;
  };

  private readonly move = ({ clientX, clientY }: PointerEvent): void => {
    if (!this.start) return;
    const { x, y } = this.start.aim;
    if (Math.hypot(clientX - x, clientY - y) > MOST_MOVEMENT) this.start = null;
  };

  private readonly release = (event: PointerEvent): void => {
    this.move(event);
    if (this.start) this.onClick(this.start.aim, this.start.isMore);
    this.start = null;
  };
}
