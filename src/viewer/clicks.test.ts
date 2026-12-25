import { expect, test } from "vitest";

import { Clicks } from "./clicks";

test("tells clicks from drags, other buttons and pinching", () => {
  const listeners = new Map<string, (event: Partial<PointerEvent>) => void>();
  const canvas = {
    addEventListener: (type: string, listener: () => void) => listeners.set(type, listener),
    removeEventListener: (type: string) => listeners.delete(type),
  };
  const found: number[][] = [];
  const clicks = new Clicks(canvas as unknown as HTMLElement, (x, y) => found.push([x, y]));
  const send = (type: string, clientX: number, clientY: number, options = {}) =>
    listeners.get(type)!({ clientX, clientY, button: 0, isPrimary: true, ...options });

  send("pointerdown", 10, 20);
  send("pointermove", 12, 21);
  send("pointerup", 12, 21);
  expect(found.splice(0)).toEqual([[12, 21]]);

  // Coming back to the start doesn't make a drag a click.
  send("pointerdown", 10, 20);
  send("pointermove", 40, 20);
  send("pointermove", 10, 20);
  send("pointerup", 10, 20);
  send("pointerdown", 10, 20, { button: 2 });
  send("pointerup", 10, 20, { button: 2 });
  send("pointerdown", 10, 20);
  send("pointerdown", 90, 20, { isPrimary: false });
  send("pointerup", 90, 20, { isPrimary: false });
  send("pointerup", 10, 20);
  send("pointermove", 10, 20);
  expect(found).toEqual([]);

  clicks.dispose();
  expect(listeners.size).toBe(0);
});
