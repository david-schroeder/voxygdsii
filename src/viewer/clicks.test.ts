import { expect, test } from "vitest";

import { Clicks } from "./clicks";
import type { Aim } from "./hover";

test("tells clicks from drags, other buttons and pinching", () => {
  const listeners = new Map<string, (event: Partial<PointerEvent>) => void>();
  const canvas = {
    addEventListener: (type: string, listener: () => void) => listeners.set(type, listener),
    removeEventListener: (type: string) => listeners.delete(type),
  };
  const found: (Aim & { isMore: boolean })[] = [];
  const clicks = new Clicks(canvas as unknown as HTMLElement, (aim, isMore) =>
    found.push({ ...aim, isMore }),
  );
  const send = (type: string, clientX: number, clientY: number, options = {}) =>
    listeners.get(type)!({
      clientX,
      clientY,
      button: 0,
      isPrimary: true,
      ctrlKey: true,
      shiftKey: false,
      ...options,
    });

  send("pointerdown", 10, 20);
  send("pointermove", 12, 21);
  send("pointerup", 12, 21);
  // What was highlighted when the button was pressed.
  expect(found.splice(0)).toEqual([{ x: 10, y: 20, target: "net", isMore: false }]);

  send("pointerdown", 10, 20, { ctrlKey: false, altKey: true });
  send("pointerup", 10, 20, { ctrlKey: false });
  expect(found.splice(0)).toEqual([{ x: 10, y: 20, target: "cell", isMore: false }]);
  // Shift keeps what was selected before.
  send("pointerdown", 10, 20, { shiftKey: true });
  send("pointerup", 10, 20);
  expect(found.splice(0)).toEqual([{ x: 10, y: 20, target: "net", isMore: true }]);
  // Without one of the other keys, clicks don't select anything.
  for (const shiftKey of [false, true]) {
    send("pointerdown", 10, 20, { ctrlKey: false, shiftKey });
    send("pointerup", 10, 20);
  }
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
