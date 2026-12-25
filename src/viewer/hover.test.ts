import { expect, test } from "vitest";

import { Hover, type Aim } from "./hover";

/** Events of the browser don't exist in Node, and these have all that is needed. */
const send = (to: EventTarget, type: string, fields = {}) => {
  const event = Object.assign(new Event(type, { cancelable: true }), {
    ...{ ctrlKey: false, altKey: false, buttons: 0, clientX: 0, clientY: 0 },
    ...fields,
  });
  to.dispatchEvent(event);
  return event;
};

test("tells what the mouse points at while a key is held down", () => {
  const [canvas, page] = [new EventTarget(), new EventTarget()];
  const seen: (Aim | null)[] = [];
  const hover = new Hover(canvas as HTMLElement, () => seen.push(hover.aim), page);
  const next = () => {
    expect(seen).toHaveLength(1);
    return seen.pop();
  };

  // The mouse isn't there yet.
  expect(send(page, "keydown", { key: "Alt", altKey: true }).defaultPrevented).toBe(false);
  expect(next()).toBe(null);
  send(page, "keyup", { key: "Alt" });
  expect(next()).toBe(null);
  send(canvas, "pointermove", { clientX: 10, clientY: 20 });
  expect(next()).toBe(null);

  // Pressing a key is enough. While it is held down, it repeats.
  send(page, "keydown", { key: "Control" });
  expect(next()).toEqual({ x: 10, y: 20, target: "net" });
  send(page, "keydown", { key: "Control", ctrlKey: true });
  send(page, "keydown", { key: "c", ctrlKey: true });
  expect(seen).toEqual([]);
  send(canvas, "pointermove", { clientX: 11, clientY: 20, ctrlKey: true });
  expect(next()).toEqual({ x: 11, y: 20, target: "net" });
  send(page, "keyup", { key: "Control", ctrlKey: true });
  expect(next()).toBe(null);

  // The browser shouldn't open its menu.
  expect(send(page, "keydown", { key: "Alt" }).defaultPrevented).toBe(true);
  expect(next()).toEqual({ x: 11, y: 20, target: "cell" });
  expect(send(page, "keyup", { key: "Alt", altKey: true }).defaultPrevented).toBe(true);
  expect(next()).toBe(null);

  // On Linux, it has another name if Shift is pressed first. The key next to it always has that name.
  send(page, "keydown", { key: "Meta", code: "MetaLeft" });
  expect(seen).toEqual([]);
  expect(send(page, "keydown", { key: "Meta", code: "AltLeft" }).defaultPrevented).toBe(true);
  expect(next()).toEqual({ x: 11, y: 20, target: "cell" });
  send(page, "keyup", { key: "Meta", code: "AltLeft", altKey: true });
  expect(next()).toBe(null);

  send(canvas, "pointermove", { altKey: true });
  expect(next()).toEqual({ x: 0, y: 0, target: "cell" });
  send(page, "blur");
  expect(next()).toBe(null);

  send(canvas, "pointerdown", { ctrlKey: true, buttons: 1 });
  expect(hover.isPressed).toBe(true);
  send(canvas, "pointerup", { ctrlKey: true });
  expect(hover.isPressed).toBe(false);
  expect(hover.aim).not.toBe(null);
  send(canvas, "pointerleave", { ctrlKey: true });
  expect(hover.aim).toBe(null);

  hover.dispose();
  seen.length = 0;
  send(canvas, "pointermove", { ctrlKey: true });
  send(page, "keydown", { key: "Alt" });
  expect(seen).toEqual([]);
});
