import { expect, test } from "vitest";

import { Clicks } from "./clicks";
import type { Place } from "./hover";

test("tells clicks from drags, other buttons and pinching", () => {
  const listeners = new Map<string, (event: Partial<PointerEvent>) => void>();
  const canvas = {
    addEventListener: (type: string, listener: () => void) => listeners.set(type, listener),
    removeEventListener: (type: string) => listeners.delete(type),
  };
  const found: (Place & { isMore: boolean })[] = [];
  const clicks = new Clicks(canvas as unknown as HTMLElement, (place, isMore) =>
    found.push({ ...place, isMore }),
  );
  const send = (type: string, clientX: number, clientY: number, options = {}) =>
    listeners.get(type)!({
      clientX,
      clientY,
      button: 0,
      isPrimary: true,
      shiftKey: false,
      ...options,
    });

  send("pointerdown", 10, 20);
  send("pointermove", 12, 21);
  send("pointerup", 12, 21);
  // What was highlighted when the button was pressed.
  expect(found.splice(0)).toEqual([{ x: 10, y: 20, isMore: false }]);

  // Shift keeps what was selected before.
  send("pointerdown", 10, 20, { shiftKey: true });
  send("pointerup", 10, 20);
  expect(found.splice(0)).toEqual([{ x: 10, y: 20, isMore: true }]);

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
