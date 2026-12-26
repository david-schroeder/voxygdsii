import { expect, test } from "vitest";

import { Hover, type Place } from "./hover";

/** Events of the browser don't exist in Node, and these have all that is needed. */
const send = (to: EventTarget, type: string, fields = {}) =>
  to.dispatchEvent(
    Object.assign(new Event(type), {
      ...{ buttons: 0, clientX: 0, clientY: 0, pointerType: "mouse" },
      ...fields,
    }),
  );

test("tells where the mouse is on the canvas", () => {
  const canvas = new EventTarget();
  const seen: (Place | null)[] = [];
  const hover = new Hover(canvas as HTMLElement, () => seen.push(hover.place));
  expect(hover.place).toBe(null);
  send(canvas, "pointermove", { clientX: 10, clientY: 20 });
  expect(hover.isPressed).toBe(false);
  send(canvas, "pointerdown", { clientX: 11, clientY: 20, buttons: 1 });
  expect(hover.isPressed).toBe(true);
  send(canvas, "pointerup", { clientX: 11, clientY: 20 });
  expect(hover.isPressed).toBe(false);
  send(canvas, "pointerleave");
  // A finger is only there while it touches the screen.
  send(canvas, "pointermove", { clientX: 10, clientY: 20, pointerType: "touch", buttons: 1 });
  expect(hover.isPressed).toBe(true);
  expect(seen).toEqual([{ x: 10, y: 20 }, { x: 11, y: 20 }, { x: 11, y: 20 }, null, null]);

  hover.dispose();
  send(canvas, "pointermove");
  expect(seen).toHaveLength(5);
});
