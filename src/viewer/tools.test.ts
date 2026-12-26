import { beforeEach, describe, expect, test } from "vitest";

import { Tools, type Tool } from "./tools";

let page: EventTarget;
let tools: Tools;
let time = 0;
/** What was active after each change. */
let seen: (Tool | null)[];

beforeEach(() => {
  page = new EventTarget();
  seen = [];
  tools = new Tools(
    () => seen.push(tools.active),
    page,
    () => time,
  );
});

/** Sends a key to the page, or to something in it. Returns whether the browser gets it, too. */
function send(type: "keydown" | "keyup", key: string, fields: object = {}, to?: object) {
  const event = Object.assign(new Event(type, { cancelable: true }), {
    ...{ key, ctrlKey: false, altKey: false, metaKey: false, repeat: false },
    ...fields,
  });
  // Elements don't exist in Node.
  if (to) Object.defineProperty(event, "target", { value: to });
  return page.dispatchEvent(event);
}

function press(key: string, duration: number) {
  send("keydown", key);
  time += duration;
  send("keyup", key);
}

describe("tapping a key", () => {
  test("chooses a tool, or none if it was active", () => {
    expect(tools.active).toBe("net");
    press("c", 100);
    press("s", 100);
    press("s", 100);
    press("n", 100);
    expect(seen).toEqual(["cell", "shape", null, "net"]);
  });

  test("does the same as the button", () => {
    tools.toggle("cell");
    tools.toggle("cell");
    tools.toggle("cell");
    expect(seen).toEqual(["cell", null, "cell"]);
  });

  test("works with Shift, which can be released first", () => {
    send("keydown", "C");
    send("keyup", "c");
    expect(tools.active).toBe("cell");
  });
});

describe("holding a key down", () => {
  test("uses a tool until it is released", () => {
    press("c", 500);
    expect(seen).toEqual(["cell", "net"]);
    // That is the one that was active, so nothing changes.
    press("n", 500);
    expect(seen).toHaveLength(2);
  });

  test("also ends after a quick click", () => {
    send("keydown", "c");
    tools.use();
    time += 100;
    send("keyup", "c");
    expect(seen).toEqual(["cell", "net"]);
    // The next one is a tap again.
    press("c", 100);
    expect(tools.active).toBe("cell");
  });

  test("repeats the key, which changes nothing", () => {
    send("keydown", "c");
    for (let i = 0; i < 10; i++) {
      time += 50;
      send("keydown", "c", { repeat: true });
    }
    send("keyup", "c");
    expect(seen).toEqual(["cell", "net"]);
  });

  test("ends if the page loses the focus", () => {
    send("keydown", "c");
    page.dispatchEvent(new Event("blur"));
    expect(tools.active).toBe("net");
    send("keyup", "c");
    expect(tools.active).toBe("net");
  });

  test("goes back to the key before if that is still held down", () => {
    send("keydown", "c");
    time += 500;
    press("s", 500);
    expect(tools.active).toBe("cell");
    send("keyup", "c");
    expect(seen).toEqual(["cell", "shape", "cell", "net"]);
  });
});

test("leaves other keys to the browser and to what the user types into", () => {
  for (const key of ["ctrlKey", "altKey", "metaKey"]) {
    expect(send("keydown", "c", { [key]: true })).toBe(true);
  }
  expect(send("keydown", "x")).toBe(true);
  for (const target of [
    { tagName: "SELECT" },
    { tagName: "INPUT", type: "text" },
    { tagName: "TEXTAREA" },
    { tagName: "DIV", isContentEditable: true },
  ]) {
    expect(send("keydown", "c", {}, target)).toBe(true);
  }
  expect(seen).toEqual([]);
  // The list of layers has checkboxes, and keys work after a click on one.
  expect(send("keydown", "c", {}, { tagName: "INPUT", type: "checkbox" })).toBe(false);
  expect(tools.active).toBe("cell");

  tools.dispose();
  press("n", 100);
  expect(seen).toEqual(["cell"]);
});
