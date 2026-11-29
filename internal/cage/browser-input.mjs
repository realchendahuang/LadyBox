// Direct CDP input & caret controller for the guest Chromium instance.
import { createHash, randomBytes } from "node:crypto";

const utf16Length = (text) => String(text || "").length;
const contextForTarget = (targetId) =>
  createHash("sha256").update(`cage-browser-input:${targetId}`).digest("hex").slice(0, 32);

const CARET_PROBE_EXPR = `(() => {
  let doc = document;
  let win = window;
  let offsetX = 0;
  let offsetY = 0;
  let el = doc.activeElement;
  for (let depth = 0; depth < 8 && el; depth++) {
    if (el.shadowRoot && el.shadowRoot.activeElement) {
      el = el.shadowRoot.activeElement;
      continue;
    }
    if (el.tagName === "IFRAME") {
      try {
        const innerDoc = el.contentDocument;
        if (!innerDoc) break;
        const fr = el.getBoundingClientRect();
        offsetX += fr.left + el.clientLeft;
        offsetY += fr.top + el.clientTop;
        doc = innerDoc;
        win = innerDoc.defaultView || win;
        el = innerDoc.activeElement;
        continue;
      } catch {
        break;
      }
    }
    break;
  }
  const hover = doc.querySelector(":hover");
  let cursor = "default";
  if (hover) {
    try {
      const c = win.getComputedStyle(hover).cursor;
      if (c === "text" || c === "pointer" || c === "default") cursor = c;
    } catch {}
  }
  const editableInputTypes = new Set(["", "text", "search", "url", "tel", "email", "password", "number"]);
  const tag = el ? el.tagName : "";
  const isInput = el && tag === "INPUT" && editableInputTypes.has((el.type || "").toLowerCase()) && !el.disabled && !el.readOnly;
  const isTextArea = el && tag === "TEXTAREA" && !el.disabled && !el.readOnly;
  const isEditable = Boolean(el && (isInput || isTextArea || el.isContentEditable || doc.designMode === "on"));
  if (!isEditable) {
    return { available: false, cursor };
  }
  let rect = null;
  if (el.isContentEditable || doc.designMode === "on") {
    const sel = win.getSelection?.();
    if (sel && sel.rangeCount > 0) {
      const range = sel.getRangeAt(0).cloneRange();
      range.collapse(false);
      const rects = range.getClientRects();
      const r = rects[0] || range.getBoundingClientRect();
      if (r && (r.height > 0 || r.width > 0 || r.left !== 0 || r.top !== 0)) rect = r;
    }
  }
  if (!rect) {
    rect = el.getBoundingClientRect();
  }
  return {
    available: true,
    cursor: "text",
    cssRect: [
      Math.max(0, offsetX + rect.left),
      Math.max(0, offsetY + rect.top),
      Math.max(0, rect.width || 0),
      Math.max(16, rect.height || 0),
    ],
  };
})()`;

const ALLOWED_KEY_EVENTS = new Set(["keyDown", "rawKeyDown", "keyUp", "char"]);

export class BrowserInput {
  constructor({ cdp, getSession, getActiveId, targets }) {
    this.cdp = cdp;
    this.getSession = getSession;
    this.getActiveId = getActiveId;
    this.targets = targets;
    this.imeSession = null;
    this.worldName = `input-${randomBytes(8).toString("hex")}`;
    this.isolatedWorlds = new Map();
  }

  forget(sid) {
    if (sid) this.isolatedWorlds.delete(sid);
  }

  _requireActiveTarget(id) {
    const targetId = id || this.getActiveId();
    if (!targetId || targetId !== this.getActiveId() || !this.targets.has(targetId)) {
      throw new Error("Input target changed");
    }
    return targetId;
  }

  // Evaluate DOM caret probes strictly inside a CDP isolated world rather than
  // the page's main JS world so website prototype overrides, CSPs, and main-world
  // instrumentation never interfere with or observe the probe.
  async _evaluateIsolated(sid, expression) {
    const evalInContext = async (contextId) => {
      if (!Number.isInteger(contextId)) {
        return { result: { value: { available: false, cursor: "default" } } };
      }
      return this.cdp("Runtime.evaluate", { expression, returnByValue: true, contextId }, sid);
    };

    const cached = this.isolatedWorlds.get(sid);
    if (cached !== undefined) {
      try {
        const res = await evalInContext(cached);
        if (!res?.exceptionDetails) return res;
      } catch {
        // Navigation invalidated the cached isolated world; recreate below.
      }
      this.isolatedWorlds.delete(sid);
    }

    try {
      const tree = await this.cdp("Page.getFrameTree", {}, sid);
      const frameId = tree?.frameTree?.frame?.id;
      if (frameId) {
        const created = await this.cdp(
          "Page.createIsolatedWorld",
          { frameId, worldName: this.worldName },
          sid,
        );
        if (Number.isInteger(created?.executionContextId)) {
          this.isolatedWorlds.set(sid, created.executionContextId);
          return evalInContext(created.executionContextId);
        }
      }
    } catch {
      // Transient frame navigation: never fall back to evaluating in the main world.
    }
    return { result: { value: { available: false, cursor: "default" } } };
  }

  async caretStatus(id) {
    const targetId = this._requireActiveTarget(id);
    const sid = await this.getSession(targetId);
    const [probe, metrics] = await Promise.all([
      this._evaluateIsolated(sid, CARET_PROBE_EXPR),
      this.cdp("Page.getLayoutMetrics", {}, sid),
    ]);
    const layoutW = metrics?.layoutViewport?.clientWidth || metrics?.cssLayoutViewport?.clientWidth || 1;
    const layoutH = metrics?.layoutViewport?.clientHeight || metrics?.cssLayoutViewport?.clientHeight || 1;
    const cssW = metrics?.cssLayoutViewport?.clientWidth || layoutW;
    const scale = cssW > 0 ? layoutW / cssW : 1;
    const value = probe?.result?.value || {};
    if (!value.available) {
      return {
        available: false,
        cursor: value.cursor || "default",
        width: layoutW,
        height: layoutH,
      };
    }
    const [cx, cy, cw, ch] = value.cssRect || [0, 0, 0, 20];
    return {
      available: true,
      context: contextForTarget(targetId),
      cursor: value.cursor || "text",
      rect: [
        Math.round(cx * scale),
        Math.round(cy * scale),
        Math.max(1, Math.round(cw * scale)),
        Math.max(16, Math.round(ch * scale)),
      ],
      width: layoutW,
      height: layoutH,
    };
  }

  async ime(input) {
    const { mode, id, context, session, sequence = 0, text = "", selectionStart = 0, selectionEnd = 0 } = input || {};
    if (mode === "status") {
      try {
        return await this.caretStatus(id);
      } catch {
        return { available: false };
      }
    }
    if (mode === "cancel") {
      if (this.imeSession && (!session || this.imeSession.session === session)) {
        const activeTarget = this.imeSession.id;
        this.imeSession = null;
        if (this.targets.has(activeTarget)) {
          await this.cdp(
            "Input.imeSetComposition",
            { text: "", selectionStart: 0, selectionEnd: 0 },
            await this.getSession(activeTarget),
          ).catch(() => {});
        }
      }
      return { available: false };
    }
    const targetId = this._requireActiveTarget(id);
    const sid = await this.getSession(targetId);
    if (mode === "begin") {
      if (context && context !== contextForTarget(targetId)) {
        throw new Error("Input target changed");
      }
      this.imeSession = { id: targetId, session, sequence };
      await this.cdp("Input.imeSetComposition", { text: "", selectionStart: 0, selectionEnd: 0 }, sid).catch(() => {});
      return this.caretStatus(targetId);
    }
    if (!this.imeSession || this.imeSession.id !== targetId || this.imeSession.session !== session || sequence <= this.imeSession.sequence) {
      throw new Error("Input session expired");
    }
    if (typeof text !== "string" || Buffer.byteLength(text, "utf8") > 8192) {
      throw new Error("Input text too large");
    }
    this.imeSession.sequence = sequence;
    const maxLen = utf16Length(text);
    const start = Math.max(0, Math.min(Number(selectionStart) || 0, maxLen));
    const end = Math.max(start, Math.min(Number(selectionEnd) || 0, maxLen));
    if (mode === "update") {
      await this.cdp("Input.imeSetComposition", { text, selectionStart: start, selectionEnd: end }, sid);
      return { available: true, context: targetId };
    }
    if (mode === "commit") {
      this.imeSession = null;
      if (text) {
        // Input.insertText commits/replaces the active IME composition cleanly in a
        // single browser event sequence without emitting a spurious empty-string commit first.
        await this.cdp("Input.insertText", { text }, sid);
      } else {
        await this.cdp("Input.imeSetComposition", { text: "", selectionStart: 0, selectionEnd: 0 }, sid).catch(() => {});
      }
      return { available: true, context: targetId };
    }
    throw new Error("Invalid input mode");
  }

  async insertText(id, text) {
    const targetId = this._requireActiveTarget(id);
    const sid = await this.getSession(targetId);
    await this.cdp("Input.insertText", { text }, sid);
  }

  async dispatchKey(id, input) {
    const targetId = this._requireActiveTarget(id);
    const { type, key, code, windowsVirtualKeyCode, modifiers = 0, text, unmodifiedText } = input || {};
    if (!ALLOWED_KEY_EVENTS.has(type)) {
      throw new Error("Invalid key event type");
    }
    const sid = await this.getSession(targetId);
    const params = {
      type,
      modifiers: Number.isInteger(modifiers) ? modifiers : 0,
      ...(typeof key === "string" ? { key } : {}),
      ...(typeof code === "string" ? { code } : {}),
      ...(Number.isInteger(windowsVirtualKeyCode) ? { windowsVirtualKeyCode } : {}),
      ...(typeof text === "string" ? { text } : {}),
      ...(typeof unmodifiedText === "string" ? { unmodifiedText } : {}),
    };
    await this.cdp("Input.dispatchKeyEvent", params, sid);
  }
}
