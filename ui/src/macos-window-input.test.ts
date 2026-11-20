import { describe, expect, it } from "vitest";
import {
  createMacWindowInput,
  type MacWindowFrame,
  type MacWindowInputElement,
} from "./macos-window-input";

interface RecordedCall extends Record<string, unknown> {
  action: string;
}

function createFixture() {
  let current: MacWindowFrame = { pid: 23, window: 70, geometry: "geometry-1" };
  let visible = true;
  const calls: RecordedCall[] = [];
  const errors: string[] = [];
  const captured = new Set<number>();
  const eventWindow = new EventTarget();
  const element: MacWindowInputElement = Object.assign(new EventTarget(), {
    getBoundingClientRect: () => ({ left: 20, top: 30, width: 400, height: 300 }),
    setPointerCapture: (id: number) => {
      captured.add(id);
    },
    hasPointerCapture: (id: number) => captured.has(id),
    releasePointerCapture: (id: number) => {
      captured.delete(id);
      element.dispatchEvent(new Event("lostpointercapture"));
    },
  });
  const input = createMacWindowInput({
    element,
    frame: () => current,
    active: () => visible,
    request: async (action, fields) => {
      calls.push({ action, ...fields });
      return { ok: true };
    },
    onError: (error) => errors.push(error),
    eventWindow,
  });
  input.setKeyboardTarget({ focus() {}, classList: { add() {} } });
  const pointer = (type: string, fields: Record<string, unknown> = {}) => {
    const event = new Event(type, { cancelable: true });
    Object.assign(event, {
      pointerId: 1,
      button: 0,
      buttons: type === "pointerup" ? 0 : 1,
      clientX: 120,
      clientY: 105,
      detail: 1,
      shiftKey: false,
      ctrlKey: false,
      altKey: false,
      metaKey: false,
      ...fields,
    });
    element.dispatchEvent(event);
    return event;
  };
  return {
    input,
    calls,
    errors,
    captured,
    eventWindow,
    element,
    pointer,
    changeTarget: () => {
      current = { ...current, geometry: "geometry-2" };
    },
    hide: () => {
      visible = false;
    },
  };
}

describe("macos-window-input", () => {
  it("native window drag preserves down/move/up and coalesces only adjacent moves", async () => {
    const f = createFixture();
    let release!: () => void;
    const gate = f.input.run(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    await Promise.resolve();
    try {
      expect(f.pointer("pointerdown").defaultPrevented).toBe(true);
      f.pointer("pointermove", { clientX: 180 });
      f.pointer("pointermove", { clientX: 300 });
      f.pointer("pointerdown", { pointerId: 2 });
      f.pointer("pointerup", { clientX: 900, clientY: -40 });
      release();
      await gate;
      await f.input.run(() => {});
      expect(f.calls.map((call) => call.phase)).toEqual(["down", "move", "up"]);
      expect(f.calls.map((call) => call.x)).toEqual([0.25, 0.7, 1 - Number.EPSILON]);
      expect(f.calls[2]?.y).toBe(0);
      expect(
        f.calls.every(
          (call) => call.pid === 23 && call.window === 70 && call.geometry === "geometry-1",
        ),
      ).toBe(true);
      expect(f.captured.size).toBe(0);
      expect(f.errors).toEqual([]);
    } finally {
      f.input.dispose();
    }
  });

  it("native window forwards right button, double click and horizontal scroll", async () => {
    const f = createFixture();
    try {
      f.pointer("pointerdown", { button: 2, buttons: 2 });
      f.pointer("pointerup", { button: 2 });
      f.pointer("pointerdown", { detail: 2 });
      f.pointer("pointerup", { detail: 2 });
      f.pointer("wheel", { deltaX: 54, deltaY: -2000 });
      await f.input.run(() => {});
      expect(f.calls.slice(0, 4).map((call) => [call.phase, call.button, call.clicks])).toEqual([
        ["down", 2, 1],
        ["up", 2, 1],
        ["down", 0, 2],
        ["up", 0, 2],
      ]);
      expect(f.calls[4]?.deltaX).toBe(54);
      expect(f.calls[4]?.delta).toBe(-1200);
      expect(f.pointer("contextmenu").defaultPrevented).toBe(true);
    } finally {
      f.input.dispose();
    }
  });

  it("cancelled pointer capture resets held input before new keys", async () => {
    const f = createFixture();
    try {
      f.input.sendKey(0xffeb, "MetaLeft", true);
      f.pointer("pointerdown");
      f.pointer("pointercancel");
      f.input.sendKey(97, "KeyA", true);
      await f.input.run(() => {});
      expect(f.captured.size).toBe(0);
      expect(f.calls.map((call) => call.action)).toEqual(["key", "pointer", "input-reset", "key"]);
      expect(f.calls.at(-1)?.command).toBe(false);
    } finally {
      f.input.dispose();
    }
  });

  it("queued native paste sends its chord before a following Enter", async () => {
    const f = createFixture();
    let release!: () => void;
    const clipboard = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      const paste = f.input.runKeyAction(async (sendKey) => {
        await clipboard;
        const chord: Array<[number, string, boolean]> = [
          [0xffeb, "MetaLeft", true],
          [118, "KeyV", true],
          [118, "KeyV", false],
          [0xffeb, "MetaLeft", false],
        ];
        for (const key of chord) await sendKey(...key);
      });
      f.input.sendKey(0xff0d, "Enter", true);
      f.input.sendKey(0xff0d, "Enter", false);
      await Promise.resolve();
      expect(f.calls).toEqual([]);
      release();
      await paste;
      await f.input.run(() => {});
      expect(f.calls.map((call) => [call.code, call.down])).toEqual([
        ["MetaLeft", true],
        ["KeyV", true],
        ["KeyV", false],
        ["MetaLeft", false],
        ["Enter", true],
        ["Enter", false],
      ]);
    } finally {
      f.input.dispose();
    }
  });

  it("a failed paste cancels already queued Enter and recovers for new input", async () => {
    const f = createFixture();
    let fail!: (reason: Error) => void;
    const clipboard = new Promise<void>((_, reject) => {
      fail = reject;
    });
    try {
      const paste = f.input.runKeyAction(async () => {
        await clipboard;
      });
      f.input.sendKey(0xff0d, "Enter", true);
      const drained = f.input.run(() => {});
      fail(new Error("fixture clipboard failed"));
      await expect(paste).rejects.toThrow(/fixture clipboard failed/);
      await expect(drained).rejects.toThrow(/fixture clipboard failed/);
      expect(f.calls.map((call) => call.action)).toEqual(["input-reset"]);
      f.input.sendKey(97, "KeyA", true);
      await f.input.run(() => {});
      expect(f.calls.at(-1)?.code).toBe("KeyA");
    } finally {
      f.input.dispose();
    }
  });

  it("a frame change rejects queued input and disposal releases only its connection", async () => {
    const f = createFixture();
    let release!: () => void;
    const gate = f.input.run(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    await Promise.resolve();
    f.input.sendKey(97, "KeyA", true);
    const drained = f.input.run(() => {});
    f.changeTarget();
    release();
    await gate;
    await expect(drained).rejects.toThrow(/输入窗口已变化/);
    expect(f.calls.map((call) => call.action)).toEqual(["input-reset"]);
    f.input.dispose();
    const count = f.calls.length;
    f.pointer("pointerdown");
    f.eventWindow.dispatchEvent(new Event("blur"));
    await expect(f.input.run(() => {})).rejects.toThrow(/连接已关闭/);
    expect(f.calls.length).toBe(count);
  });

  it("native window merges wheel events queued behind a slow scroll and keeps the excess", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls: RecordedCall[] = [];
    const errors: string[] = [];
    const element: MacWindowInputElement = Object.assign(new EventTarget(), {
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
      setPointerCapture: () => {},
      hasPointerCapture: () => false,
      releasePointerCapture: () => {},
    });
    const input = createMacWindowInput({
      element,
      frame: () => ({ pid: 23, window: 70, geometry: "geometry-1" }),
      active: () => true,
      request: async (action, fields) => {
        calls.push({ action, ...fields });
        if (calls.length === 1) await gate;
        return { ok: true };
      },
      onError: (error) => errors.push(error),
      eventWindow: new EventTarget(),
    });
    const wheel = (deltaY: number, clientY = 50) =>
      element.dispatchEvent(
        Object.assign(new Event("wheel", { cancelable: true }), {
          deltaY,
          deltaX: 0,
          clientX: 50,
          clientY,
        }),
      );
    try {
      wheel(100);
      await new Promise((resolve) => setTimeout(resolve));
      for (const delta of [300, 400, 500, 600]) wheel(delta, 60);
      release();
      await input.run(() => {});
      await input.run(() => {});
      expect(calls.map((call) => [call.action, call.delta])).toEqual([
        ["scroll", 100],
        ["scroll", 1200],
        ["scroll", 600],
      ]);
      expect(calls[1]?.y).toBe(0.6);
      expect(errors).toEqual([]);
    } finally {
      input.dispose();
    }
  });
});
