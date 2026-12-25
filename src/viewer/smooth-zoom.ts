/** How long it takes until about two thirds of a step are done, in ms. */
const EASING = 60;
/**
 * Size of the parts, in the wheel's units. A step of a common mouse wheel is 100 to 120. If it depended
 * on the frame rate, so would the place where zooming ends, because that depends on the way there.
 */
const PART = 4;
/** The longest time between two frames that counts, in ms. Zooming shouldn't jump after a break. */
const LONGEST_FRAME = 50;
/** What the first frame counts as, in ms. */
const FIRST_FRAME = 16;
const LINE_HEIGHT = 16;
const PAGE_HEIGHT = 100;

/**
 * Spreads the steps of a mouse wheel over several frames. OrbitControls does each at once, and doesn't
 * move in the frames between them, which looks like a low frame rate.
 *
 * This gets the events first, and passes them on to the controls in small parts.
 */
export class SmoothZoom {
  /** What the controls need to know. Pinching on a touchpad looks like the wheel and a pressed key. */
  private latest = { clientX: 0, clientY: 0, ctrlKey: false };
  /** How much is left to do, in the wheel's units. */
  private left = 0;
  private previous: number | null = null;
  private isPassingOn = false;

  /** `canvas` has the controls, and `container` is around it. */
  constructor(
    private readonly container: HTMLElement,
    private readonly canvas: HTMLElement,
    private readonly requestFrame: () => void,
  ) {
    container.addEventListener("wheel", this.take, { capture: true, passive: false });
  }

  /** Call this for each frame, before updating the controls. `now` is in ms. */
  step(now: number): void {
    if (this.left === 0) return;
    const time = this.previous === null ? FIRST_FRAME : now - this.previous;
    this.previous = now;
    const share = 1 - Math.exp(-Math.min(Math.max(time, 0), LONGEST_FRAME) / EASING);
    this.isPassingOn = true;
    const count = Math.max(Math.round(Math.abs(this.left * share) / PART), 1);
    for (let i = 0; i < count && this.left !== 0; i++) {
      const deltaY = Math.sign(this.left) * Math.min(Math.abs(this.left), PART);
      this.left -= deltaY;
      this.canvas.dispatchEvent(
        new WheelEvent("wheel", { ...this.latest, deltaY, cancelable: true }),
      );
    }
    this.isPassingOn = false;
    if (this.left === 0) this.previous = null;
    else this.requestFrame();
  }

  dispose(): void {
    this.container.removeEventListener("wheel", this.take, { capture: true });
  }

  private readonly take = (event: WheelEvent): void => {
    if (this.isPassingOn || event.target !== this.canvas) return;
    event.preventDefault();
    event.stopPropagation();
    const { clientX, clientY, deltaY, deltaMode, ctrlKey } = event;
    const delta = deltaY * [1, LINE_HEIGHT, PAGE_HEIGHT][deltaMode];
    this.latest = { clientX, clientY, ctrlKey };
    // Turning the wheel back stops at once.
    this.left = Math.sign(delta) === -Math.sign(this.left) ? delta : this.left + delta;
    this.requestFrame();
  };
}
