import { describe, expect, it } from "vitest";
import { installLocalCursorFallback, type RemoteCursorLike } from "./remote-cursor";

interface StubCursor extends RemoteCursorLike {
  changes: Array<[ArrayLike<number>, number, number, number, number]>;
}

function cursorStub(): StubCursor {
  return {
    _target: { style: { cursor: "none" } },
    changes: [],
    change(...args) {
      this.changes.push(args);
      if (this._target) this._target.style.cursor = "remote";
    },
    clear() {
      if (this._target) this._target.style.cursor = "none";
    },
  };
}

const visibleShape = [0, 0, 0, 255];

describe("remote-cursor", () => {
  it("macOS browser fallback remains visible before a remote cursor arrives", () => {
    const cursor = cursorStub();
    cursor._target = null; // RFB attaches its cursor asynchronously after construction.
    installLocalCursorFallback(cursor, true);
    cursor._target = { style: { cursor: "none" } };
    cursor.clear();
    expect(cursor._target.style.cursor).toBe("default");
    expect(cursor.changes).toEqual([]);
  });

  it("macOS browser fallback replaces an empty or transparent remote cursor", () => {
    const cursor = cursorStub();
    installLocalCursorFallback(cursor, true);
    for (const rgba of [[], [0, 0, 0, 0], [255, 255, 255, 0, 0, 0, 0, 0]]) {
      cursor.change(rgba, 0, 0, rgba.length / 4, 1);
      expect(cursor._target?.style.cursor).toBe("default");
    }
    expect(cursor.changes).toEqual([]);
  });

  it("a real remote cursor shape is preserved without fallback pixels", () => {
    const cursor = cursorStub();
    installLocalCursorFallback(cursor, true);
    cursor.change(visibleShape, 2, 3, 1, 1);
    expect(cursor._target?.style.cursor).toBe("remote");
    expect(cursor.changes).toEqual([[visibleShape, 2, 3, 1, 1]]);
  });

  it("non-target displays retain noVNC cursor behavior", () => {
    const cursor = cursorStub();
    const change = cursor.change;
    const clear = cursor.clear;
    installLocalCursorFallback(cursor, false);
    expect(cursor.change).toBe(change);
    expect(cursor.clear).toBe(clear);
    cursor.clear();
    expect(cursor._target?.style.cursor).toBe("none");
    cursor.change([], 0, 0, 0, 0);
    expect(cursor._target?.style.cursor).toBe("remote");
  });
});
