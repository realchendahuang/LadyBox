import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { BrowserInput } from "./browser-input.mjs";

const expectedContext = (id) =>
  createHash("sha256").update(`cage-browser-input:${id}`).digest("hex").slice(0, 32);

function makeHarness({ active = "tab-1", editable = true, cssRect = [20, 40, 2, 18], scale = 2 } = {}) {
  const calls = [];
  const targets = new Map([["tab-1", { targetId: "tab-1", type: "page" }]]);
  let activeId = active;
  const input = new BrowserInput({
    cdp: async (method, params, sessionId) => {
      calls.push({ method, params, sessionId });
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "frame-root" } } };
      }
      if (method === "Page.createIsolatedWorld") {
        return { executionContextId: 42 };
      }
      if (method === "Runtime.evaluate") {
        return {
          result: {
            value: editable
              ? { available: true, cursor: "text", cssRect }
              : { available: false, cursor: "pointer" },
          },
        };
      }
      if (method === "Page.getLayoutMetrics") {
        return {
          layoutViewport: { clientWidth: 1440 * scale, clientHeight: 900 * scale },
          cssLayoutViewport: { clientWidth: 1440, clientHeight: 900 },
        };
      }
      return {};
    },
    getSession: async (id) => `sid-${id}`,
    getActiveId: () => activeId,
    targets,
  });
  return { input, calls, setActive: (id) => { activeId = id; } };
}

test("caretStatus reports scaled framebuffer coordinates for editable targets and pointer for non-editable", async () => {
  const h = makeHarness();
  const status = await h.input.caretStatus("tab-1");
  const evalCall = h.calls.find((c) => c.method === "Runtime.evaluate");
  assert.equal(evalCall?.params?.contextId, 42, "caret probe must run inside a CDP isolated world");
  assert.deepEqual(status, {
    available: true,
    context: expectedContext("tab-1"),
    cursor: "text",
    rect: [40, 80, 4, 36],
    width: 2880,
    height: 1800,
  });

  const nonEditable = makeHarness({ editable: false });
  assert.deepEqual(await nonEditable.input.caretStatus("tab-1"), {
    available: false,
    cursor: "pointer",
    width: 2880,
    height: 1800,
  });
});

test("ime routes composition lifecycle directly through CDP without X11 F24 or IBus", async () => {
  const h = makeHarness();
  const begin = await h.input.ime({ target: "browser", mode: "begin", id: "tab-1", context: expectedContext("tab-1"), session: "s1", sequence: 0 });
  assert.equal(begin.available, true);
  assert.match(begin.context, /^[a-f0-9]{32}$/);
  await assert.rejects(
    () => h.input.ime({ target: "browser", mode: "begin", id: "tab-1", context: "wrong-context", session: "s1", sequence: 0 }),
    /Input target changed/,
  );

  await h.input.ime({ target: "browser", mode: "update", id: "tab-1", session: "s1", sequence: 1, text: "ni", selectionStart: 2, selectionEnd: 2 });
  await h.input.ime({ target: "browser", mode: "commit", id: "tab-1", session: "s1", sequence: 2, text: "你" });

  assert.deepEqual(
    h.calls.filter((c) => c.method.startsWith("Input.")),
    [
      { method: "Input.imeSetComposition", params: { text: "", selectionStart: 0, selectionEnd: 0 }, sessionId: "sid-tab-1" },
      { method: "Input.imeSetComposition", params: { text: "ni", selectionStart: 2, selectionEnd: 2 }, sessionId: "sid-tab-1" },
      { method: "Input.imeSetComposition", params: { text: "", selectionStart: 0, selectionEnd: 0 }, sessionId: "sid-tab-1" },
      { method: "Input.insertText", params: { text: "你" }, sessionId: "sid-tab-1" },
    ],
  );
});

test("ime rejects stale sequence numbers and supports cancel + dispatchKey", async () => {
  const h = makeHarness();
  await h.input.ime({ mode: "begin", id: "tab-1", session: "s2", sequence: 0 });
  await assert.rejects(
    () => h.input.ime({ mode: "update", id: "tab-1", session: "s2", sequence: 0, text: "x" }),
    /Input session expired/,
  );
  await h.input.ime({ mode: "cancel", id: "tab-1", session: "s2" });
  await h.input.dispatchKey("tab-1", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  assert.equal(h.calls.at(-1).method, "Input.dispatchKeyEvent");
  await assert.rejects(
    () => h.input.dispatchKey("tab-1", { type: "bogus" }),
    /Invalid key event type/,
  );
});

test("caretStatus never falls back to evaluating in the page main world when isolated world creation fails", async () => {
  const calls = [];
  const targets = new Map([["tab-1", { targetId: "tab-1", type: "page" }]]);
  const input = new BrowserInput({
    cdp: async (method, params) => {
      calls.push({ method, params });
      if (method === "Page.getFrameTree") {
        throw new Error("Frame navigating");
      }
      if (method === "Page.getLayoutMetrics") {
        return { layoutViewport: { clientWidth: 1440, clientHeight: 900 }, cssLayoutViewport: { clientWidth: 1440, clientHeight: 900 } };
      }
      return {};
    },
    getSession: async () => "sid-tab-1",
    getActiveId: () => "tab-1",
    targets,
  });
  const status = await input.caretStatus("tab-1");
  assert.equal(status.available, false);
  assert.equal(calls.some((c) => c.method === "Runtime.evaluate"), false);
});
