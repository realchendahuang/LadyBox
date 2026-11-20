import { describe, expect, it } from "vitest";
import { type GuestKeysTimers, guestKeys } from "./guest-keys";

const SHIFT: [number, string] = [0xffe1, "ShiftLeft"];
const CONTROL: [number, string] = [0xffe3, "ControlLeft"];

// A clock the test advances by hand.
function setup() {
  const sent: Array<[number, string | null, boolean]> = [];
  const pending: Array<{ id: number; at: number; run: () => void }> = [];
  let now = 0;
  let next = 1;
  const timers: GuestKeysTimers = {
    setTimeout(run, delay) {
      const id = next++;
      pending.push({ id, at: now + delay, run });
      return id;
    },
    clearTimeout(id) {
      const index = pending.findIndex((entry) => entry.id === id);
      if (index >= 0) pending.splice(index, 1);
    },
  };
  const advance = (ms: number) => {
    const end = now + ms;
    for (;;) {
      pending.sort((a, b) => a.at - b.at);
      const head = pending[0];
      if (!head || head.at > end) break;
      pending.shift();
      now = head.at;
      head.run();
    }
    now = end;
  };
  const keys = guestKeys((keysym, code, down) => sent.push([keysym, code, down]), timers);
  return { keys, sent, advance, waiting: () => pending.length };
}

describe("guest-keys", () => {
  it("a held key repeats like a guest keyboard, and the host's own repeats are not added", () => {
    const { keys, sent, advance } = setup();
    keys.sendKey(0x61, "KeyA", true);
    keys.sendKey(0x61, "KeyA", true);
    keys.sendKey(0x61, "KeyA", true);
    expect(sent).toEqual([[0x61, "KeyA", true]]);
    advance(659);
    expect(sent.length).toBe(1);
    advance(1);
    expect(sent.length).toBe(2);
    advance(840);
    // 660 ms, then every 40 ms: the same 22 presses the guest display produced in 1.5 s.
    expect(sent.length).toBe(23);
    expect(sent.every(([keysym, code, down]) => keysym === 0x61 && code === "KeyA" && down)).toBe(
      true,
    );
    keys.sendKey(0x61, "KeyA", false);
    advance(5000);
    expect(sent.at(-1)).toEqual([0x61, "KeyA", false]);
    expect(sent.length).toBe(24);
  });

  it("only the key pressed last repeats, and modifiers never do", () => {
    const { keys, sent, advance } = setup();
    keys.sendKey(...SHIFT, true);
    advance(3000);
    expect(sent.length).toBe(1);
    keys.sendKey(0x4a, "KeyJ", true);
    advance(300);
    keys.sendKey(0x4b, "KeyK", true);
    advance(700);
    const repeated = sent.slice(3).map(([keysym]) => keysym);
    expect(repeated.length).toBeGreaterThan(0);
    expect(repeated.every((keysym) => keysym === 0x4b)).toBe(true);
    // Releasing the earlier key leaves the later one repeating.
    keys.sendKey(0x4a, "KeyJ", false);
    const before = sent.length;
    advance(200);
    expect(sent.length).toBe(before + 5);
  });

  it("a press and release sent together does not start a repeat", () => {
    const { keys, sent, advance, waiting } = setup();
    keys.sendKey(0xff0d, "Enter");
    advance(5000);
    expect(sent).toEqual([
      [0xff0d, "Enter", true],
      [0xff0d, "Enter", false],
    ]);
    expect(waiting()).toBe(0);
  });

  it("a shortcut takes its symbol from the held Shift, not from the host's spelling", () => {
    const { keys, sent } = setup();
    // macOS reports Command+Shift+Z with a lowercase letter.
    keys.sendKey(...CONTROL, true);
    keys.sendKey(...SHIFT, true);
    keys.sendKey(0x7a, "KeyZ", true);
    keys.sendKey(...SHIFT, false);
    keys.sendKey(0x7a, "KeyZ", false);
    expect(sent.slice(2)).toEqual([
      [0x5a, "KeyZ", true],
      [0xffe1, "ShiftLeft", false],
      [0x5a, "KeyZ", false],
    ]);
    // Caps Lock on the host turns Control+C into an uppercase letter.
    sent.length = 0;
    keys.sendKey(0x43, "KeyC");
    expect(sent).toEqual([
      [0x63, "KeyC", true],
      [0x63, "KeyC", false],
    ]);
    // A symbol key follows the guest layout only when it is that key.
    sent.length = 0;
    keys.sendKey(...SHIFT, true);
    keys.sendKey(0x5b, "BracketLeft");
    keys.sendKey(0x2f, "Digit7");
    expect(sent.slice(1)).toEqual([
      [0x7b, "BracketLeft", true],
      [0x7b, "BracketLeft", false],
      [0x2f, "Digit7", true],
      [0x2f, "Digit7", false],
    ]);
  });

  it("typing is sent as the host spelled it", () => {
    const { keys, sent } = setup();
    keys.sendKey(...SHIFT, true);
    keys.sendKey(0x61, "KeyA");
    keys.sendKey(...SHIFT, false);
    keys.sendKey(0x41, "KeyA");
    keys.sendKey(0x3f, null);
    keys.sendKey(0x1004e2d, null);
    expect(
      sent.filter(([keysym]) => keysym < 0xff00 || keysym > 0xffff).map(([keysym]) => keysym),
    ).toEqual([0x61, 0x61, 0x41, 0x41, 0x3f, 0x3f, 0x1004e2d, 0x1004e2d]);
  });

  it("stopping ends a repeat and forgets held keys", () => {
    const { keys, sent, advance, waiting } = setup();
    keys.sendKey(0xff08, "Backspace", true);
    advance(1000);
    keys.stop();
    const count = sent.length;
    advance(5000);
    expect(sent.length).toBe(count);
    expect(waiting()).toBe(0);
    // A release that arrives afterwards still reaches the guest.
    keys.sendKey(0xff08, "Backspace", false);
    expect(sent.at(-1)).toEqual([0xff08, "Backspace", false]);
    keys.sendKey(0xff08, "Backspace", true);
    expect(sent.at(-1)).toEqual([0xff08, "Backspace", true]);
  });
});
