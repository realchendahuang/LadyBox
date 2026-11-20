import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, native, nativeAvailable, writeClipboard } from "./api";
import { caretPollFast } from "./caret-poll";
import {
  type ClipboardContentPayload,
  hasFiles,
  imagePayload,
  type PreparedClipboardPaste,
  readClipboardContent,
  transferFiles,
} from "./image-transfer";
import {
  type CaretRectState,
  installRemoteInput,
  type RemoteInputController,
  type RemoteInputOptions,
  type RemoteInputTransport,
} from "./remote-input";

vi.mock("./api", () => ({
  api: vi.fn(),
  native: vi.fn(),
  nativeAvailable: vi.fn(),
  writeClipboard: vi.fn(),
}));

vi.mock("./image-transfer", () => ({
  readClipboardContent: vi.fn(),
  transferFiles: vi.fn(),
  hasFiles: vi.fn(),
  imagePayload: vi.fn(),
}));

vi.mock("../.generated/novnc/core/input/util", () => ({
  getKeycode: (e: KeyboardEvent) => e.code,
  getKeysym: (e: KeyboardEvent) =>
    (
      ({
        Shift: e.code === "ShiftRight" ? 0xffe2 : 0xffe1,
        Control: 0xffe3,
        Alt: 0xffe9,
        Meta: 0xffeb,
        Enter: 0xff0d,
      }) as Record<string, number | undefined>
    )[e.key] ?? (e.key.length === 1 ? (e.key.codePointAt(0) ?? null) : null),
}));

const flushMicrotasks = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
};

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

interface FixtureOptions {
  apiImpl?: (path: string, body?: unknown) => Promise<unknown>;
  nativeImpl?: (operation: string, value?: Record<string, unknown>) => Promise<unknown>;
  onRead?: () => void;
  surface?: HTMLElement;
  preparePaste?: () => PreparedClipboardPaste;
  copyText?: RemoteInputOptions["copyText"];
  caretRect?: RemoteInputOptions["caretRect"];
}

function createFixture(isNative = false, browserComposition = false, options: FixtureOptions = {}) {
  const container = document.createElement("div");
  const canvas = document.createElement("canvas");
  canvas.tabIndex = 0;
  container.append(canvas);
  const local = document.createElement("input");
  document.body.append(container, local);

  let pointerDownListener: ((event: Event) => void) | undefined;
  const origAddListener = container.addEventListener.bind(container);
  vi.spyOn(container, "addEventListener").mockImplementation(
    (
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | AddEventListenerOptions,
    ) => {
      if (type === "pointerdown" && typeof listener === "function") {
        pointerDownListener = listener;
      }
      origAddListener(type, listener, options);
    },
  );

  const keys: Array<[number, string, boolean?]> = [];
  const pastes: Array<string | undefined> = [];
  const texts: string[] = [];
  const compositions: Array<Record<string, unknown>> = [];
  const copyContexts: string[] = [];
  const writes: unknown[] = [];
  const statuses: string[] = [];

  let reads = 0;
  let mode: "mac" | "native" = "mac";
  let currentTabId = "tab-1";
  let guestPlatform = "linux";
  let systemClipboard = true;
  let visibilityState: DocumentVisibilityState = "visible";
  let hasDocFocus = true;

  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => visibilityState,
  });
  vi.spyOn(document, "hasFocus").mockImplementation(() => hasDocFocus);

  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      write: async (values: unknown) => {
        writes.push(values);
      },
    },
  });

  vi.mocked(nativeAvailable).mockImplementation(() => isNative);
  vi.mocked(api).mockImplementation(async (path, body) => {
    if (options.apiImpl) return options.apiImpl(path, body);
    throw new Error("unexpected API request");
  });
  vi.mocked(native).mockImplementation(async (operation, value) => {
    if (options.nativeImpl) return options.nativeImpl(operation, value);
    if (operation === "clipboardRevision") return 1;
    if (operation === "clipboardSyncWrite") {
      writes.push(value?.text || value?.png);
      return { revision: 2 };
    }
    return true;
  });
  vi.mocked(writeClipboard).mockImplementation(async (text) => {
    writes.push(text);
  });
  vi.mocked(readClipboardContent).mockImplementation(async () => {
    reads++;
    options.onRead?.();
    return { text: "中文🙂" };
  });
  vi.mocked(transferFiles).mockImplementation((data) => Array.from(data?.files || []));
  vi.mocked(hasFiles).mockImplementation((data) => Array.from(data?.types || []).includes("Files"));
  vi.mocked(imagePayload).mockImplementation(async () => ({ png: "fixture-image" }));

  const rfbEvents = new EventTarget();
  let currentTarget: HTMLTextAreaElement | null = null;
  const rfb: RemoteInputTransport & { target: HTMLTextAreaElement | null } = {
    events: rfbEvents,
    get target() {
      return currentTarget;
    },
    setKeyboardTarget(el) {
      currentTarget = el;
    },
    sendKey(...args) {
      keys.push(args);
    },
    runKeyAction(action) {
      return Promise.resolve().then(() => action((...args) => rfb.sendKey(...args)));
    },
    focus() {
      (currentTarget || canvas).focus();
    },
    pasteText(text) {
      pastes.push(text);
      return Promise.resolve();
    },
  };

  canvas.focus();

  const controller: RemoteInputController = installRemoteInput(rfb, container, {
    mode: () => mode,
    guestPlatform: () => guestPlatform,
    systemClipboard: () => systemClipboard,
    surface: options.surface ? () => options.surface ?? null : undefined,
    preparePaste: options.preparePaste,
    copyText: options.copyText,
    onStatus: (t) => statuses.push(t),
    onFallback() {},
    isActive: () => true,
    setCopyContext: async (context, valid) => {
      if (valid()) copyContexts.push(context);
    },
    insertText: async (text) => {
      texts.push(text);
    },
    insertComposition: browserComposition
      ? async (id, value) => {
          if (id !== currentTabId) throw new Error("Input target changed");
          compositions.push({ id, ...value });
        }
      : null,
    tabId: () => currentTabId,
    caretRect:
      options.caretRect ||
      (browserComposition
        ? async (): Promise<CaretRectState> => ({
            available: true,
            context: "a".repeat(32),
            rect: [240, 120, 0, 24],
          })
        : null),
    pasteContent: async (content) => {
      const value = (await content) as ClipboardContentPayload;
      if (rfb.target) pastes.push(value.png || value.text);
    },
  });

  const target = container.querySelector("textarea");
  if (!target) throw new Error("expected textarea target");

  const key = (
    type: string,
    keyValue: string,
    code: string,
    extra: Record<string, unknown> = {},
  ) => {
    const event = new Event(type, { cancelable: true });
    Object.assign(event, {
      key: keyValue,
      code,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      ...extra,
    });
    document.dispatchEvent(event);
    return event;
  };

  const cleanup = () => {
    controller.dispose();
    container.remove();
    local.remove();
  };

  return {
    container,
    canvas,
    rfb,
    rfbEvents,
    keys,
    pastes,
    texts,
    compositions,
    copyContexts,
    writes,
    statuses,
    armCopy: () => {
      const event = { isTrusted: true, button: 0, clientX: 20, clientY: 20 } as unknown as Event;
      pointerDownListener?.(event);
      return copyContexts.at(-1) ?? "";
    },
    controller,
    key,
    local,
    target,
    cleanup,
    setMode: (value: "mac" | "native") => {
      mode = value;
    },
    setGuestPlatform: (value: string) => {
      guestPlatform = value;
    },
    setSystemClipboard: (value: boolean) => {
      systemClipboard = value;
    },
    setTabId: (value: string) => {
      currentTabId = value;
    },
    setVisibilityState: (value: DocumentVisibilityState) => {
      visibilityState = value;
    },
    setDocFocus: (value: boolean) => {
      hasDocFocus = value;
    },
    reads: () => reads,
  };
}

function inputEvent(
  target: HTMLTextAreaElement,
  type: string,
  properties: Record<string, unknown> = {},
) {
  const event = new Event(type, { cancelable: true });
  Object.assign(event, properties);
  target.dispatchEvent(event);
  return event;
}

describe("remote-input", () => {
  const originalVisibility = Object.getOwnPropertyDescriptor(Document.prototype, "visibilityState");
  const originalClipboard = Object.getOwnPropertyDescriptor(Navigator.prototype, "clipboard");

  beforeEach(() => {
    window.innerWidth = 1280;
    window.innerHeight = 800;
    delete window.cageSharedClipboardActive;
    delete window.cageNativeIMEAvailable;
    delete window.chrome;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    if (originalVisibility) {
      Object.defineProperty(document, "visibilityState", originalVisibility);
    } else {
      delete (document as unknown as Record<string, unknown>).visibilityState;
    }
    if (originalClipboard) {
      Object.defineProperty(navigator, "clipboard", originalClipboard);
    }
    delete window.cageSharedClipboardActive;
    delete window.cageNativeIMEAvailable;
    delete window.chrome;
    document.body.innerHTML = "";
  });

  for (const guest of ["linux", "windows", "darwin"]) {
    it(`${guest}: Shift+Enter restores a modifier missed during focus changes`, () => {
      const f = createFixture();
      f.setGuestPlatform(guest);
      try {
        expect(f.key("keydown", "Enter", "Enter", { shiftKey: true }).defaultPrevented).toBe(true);
        f.key("keyup", "Enter", "Enter", { shiftKey: true });
        expect(f.keys).toEqual([
          [0xffe1, "ShiftLeft", true],
          [0xff0d, "Enter", true],
          [0xff0d, "Enter", false],
          [0xffe1, "ShiftLeft", false],
        ]);
        f.keys.length = 0;
        f.key("keydown", "Enter", "Enter", { shiftKey: true, isComposing: true });
        expect(f.keys).toEqual([]);
      } finally {
        f.cleanup();
      }
    });

    for (const code of ["ShiftLeft", "ShiftRight"]) {
      it(`${guest}: Shift+Enter keeps held ${code} until its release`, () => {
        const f = createFixture();
        f.setGuestPlatform(guest);
        try {
          const sym = code === "ShiftRight" ? 0xffe2 : 0xffe1;
          f.key("keydown", "Shift", code, { shiftKey: true });
          f.key("keydown", "Enter", "Enter", { shiftKey: true });
          f.key("keyup", "Enter", "Enter", { shiftKey: true });
          expect(f.keys.some(([key, , down]) => key === sym && !down)).toBe(false);
          f.key("keyup", "Shift", code);
          expect(f.keys.at(-1)).toEqual([sym, code, false]);
          f.keys.length = 0;
          window.dispatchEvent(new Event("blur"));
          expect(f.keys).toEqual([]);
        } finally {
          f.cleanup();
        }
      });
    }
  }

  it("Mac find and redo preserve the Linux Ctrl/Shift chord", () => {
    const f = createFixture();
    try {
      expect(f.key("keydown", "f", "KeyF", { metaKey: true }).defaultPrevented).toBe(true);
      expect(f.keys.map((k) => [k[0], k[2]])).toEqual([
        [0xffe3, true],
        [102, true],
        [102, false],
        [0xffe3, false],
      ]);
      f.keys.length = 0;
      f.key("keydown", "\0", "KeyZ", { metaKey: true, shiftKey: true });
      expect(f.keys.map((k) => [k[0], k[2]])).toEqual([
        [0xffe3, true],
        [0xffe1, true],
        [90, true],
        [90, false],
        [0xffe1, false],
        [0xffe3, false],
      ]);
    } finally {
      f.cleanup();
    }
  });

  it("Mac guests use Command for edit actions and preserve physical Control", () => {
    const f = createFixture();
    f.setGuestPlatform("darwin");
    try {
      f.key("keydown", "f", "KeyF", { metaKey: true });
      expect(f.keys.map(([symbol, , down]) => [symbol, down])).toEqual([
        [0xffeb, true],
        [102, true],
        [102, false],
        [0xffeb, false],
      ]);
      f.keys.length = 0;
      f.controller.edit("selectAll");
      expect(f.keys.map(([symbol, , down]) => [symbol, down])).toEqual([
        [0xffeb, true],
        [97, true],
        [97, false],
        [0xffeb, false],
      ]);
      f.keys.length = 0;
      f.key("keydown", "Control", "ControlLeft", { ctrlKey: true });
      f.key("keydown", "a", "KeyA", { ctrlKey: true });
      f.key("keyup", "a", "KeyA", { ctrlKey: true });
      f.key("keyup", "Control", "ControlLeft");
      expect(f.keys.map(([symbol, , down]) => [symbol, down])).toEqual([
        [0xffe3, true],
        [97, true],
        [97, false],
        [0xffe3, false],
      ]);
      f.keys.length = 0;
      f.key("keydown", "c", "KeyC", { ctrlKey: true });
      expect(f.keys.map(([symbol, , down]) => [symbol, down])).toEqual([[99, true]]);
    } finally {
      f.cleanup();
    }
  });

  it("a private browser clipboard uses its surface path while OS sharing is active", async () => {
    const order: string[] = [];
    const f = createFixture(true, false, {
      preparePaste: () => {
        order.push("prepare");
        return {
          send: async () => undefined,
          dispose() {
            order.push("dispose");
          },
        };
      },
      onRead: () => order.push("read"),
    });
    f.setGuestPlatform("darwin");
    f.setSystemClipboard(false);
    window.cageSharedClipboardActive = true;
    try {
      await f.controller.readAndPaste();
      expect(f.reads()).toBe(1);
      expect(order).toEqual(["prepare", "read", "dispose"]);
      f.setVisibilityState("visible");
      const context = f.armCopy();
      await f.controller.receiveCopy({ id: "tab-1", text: "private browser copy", context });
      expect(f.writes).toEqual(["private browser copy"]);
    } finally {
      f.cleanup();
    }
  });

  it("shared clipboard input skips fallback copy setup and resumes it after disconnect", async () => {
    const nativeCalls: string[] = [];
    const f = createFixture(true, false, {
      nativeImpl: async (operation) => {
        nativeCalls.push(operation);
        return 1;
      },
    });
    try {
      const beforeSharing = f.armCopy();
      expect(beforeSharing).toBeTruthy();
      window.cageSharedClipboardActive = true;
      nativeCalls.length = 0;
      f.armCopy();
      for (const [key, code] of [
        [" ", "Space"],
        ["Enter", "Enter"],
        ["Tab", "Tab"],
      ]) {
        f.key("keydown", key ?? "", code ?? "", { cageNativeInput: true });
      }
      expect(nativeCalls).toEqual([]);
      expect(f.copyContexts).toEqual([beforeSharing]);
      window.cageSharedClipboardActive = false;
      await f.controller.receiveCopy({ id: "tab-1", text: "obsolete", context: beforeSharing });
      expect(nativeCalls).toEqual([]);
      expect(f.armCopy()).not.toBe(beforeSharing);
      expect(nativeCalls).toEqual(["clipboardRevision"]);
    } finally {
      f.cleanup();
    }
  });

  it("a right Command shortcut never leaves an extra left Command pressed", () => {
    const f = createFixture();
    f.setGuestPlatform("macos");
    try {
      f.key("keydown", "Meta", "MetaRight", { metaKey: true });
      f.key("keydown", "f", "KeyF", { metaKey: true });
      f.key("keyup", "f", "KeyF", { metaKey: true });
      f.key("keyup", "Meta", "MetaRight");
      expect(f.keys.some(([, code]) => code === "MetaLeft")).toBe(false);
      expect(f.keys.at(-1)?.slice(1)).toEqual(["MetaRight", false]);
    } finally {
      f.cleanup();
    }
  });

  it("host IME receives composition keys and sends only committed Unicode in order", () => {
    const f = createFixture();
    try {
      f.rfb.focus();
      expect(document.activeElement).toBe(f.target);
      expect(f.key("keydown", "Process", "KeyN", { keyCode: 229 }).defaultPrevented).toBe(false);
      inputEvent(f.target, "compositionstart");
      f.target.value = "nihao";
      inputEvent(f.target, "input", {
        data: "nihao",
        isComposing: true,
        inputType: "insertCompositionText",
      });
      expect(f.key("keydown", " ", "Space", { isComposing: true }).defaultPrevented).toBe(false);
      expect(f.keys).toEqual([]);
      inputEvent(f.target, "compositionend", { data: "你好🙂" });
      // Safari sends a final input after compositionend; Chromium sends it before.
      f.target.value = "你好🙂";
      inputEvent(f.target, "input", {
        data: "你好🙂",
        inputType: "insertFromComposition",
      });
      expect(f.keys).toEqual([]);
      expect(f.target.value).toBe("");
      expect(f.texts).toEqual(["你好🙂"]);
      expect(f.reads()).toBe(0);
      inputEvent(f.target, "compositionstart");
      inputEvent(f.target, "compositionend", { data: "你好" });
      expect(f.texts.length).toBe(2);
    } finally {
      f.cleanup();
    }
    expect(f.rfb.target).toBeNull();
  });

  it("browser composition is forwarded as preedit, then committed separately", async () => {
    const f = createFixture(false, true);
    await new Promise((resolve) => setTimeout(resolve, 5));
    try {
      f.rfb.focus();
      inputEvent(f.target, "compositionstart");
      f.target.value = "nihao";
      inputEvent(f.target, "compositionupdate", { data: "nihao" });
      inputEvent(f.target, "input", {
        data: "nihao",
        inputType: "insertCompositionText",
        isComposing: true,
      });
      await Promise.resolve();
      inputEvent(f.target, "compositionend", { data: "你好" });
      await settle();
      expect(f.texts).toEqual([]);
      expect(f.compositions[0]?.mode).toBe("begin");
      expect(new Set(f.compositions.map((value) => value.session)).size).toBe(1);
      expect(f.compositions.map((value) => value.sequence)).toEqual([0, 1, 2]);
      expect(
        JSON.parse(
          JSON.stringify(
            f.compositions.slice(1).map(({ session: _s, sequence: _seq, ...value }) => value),
          ),
        ),
      ).toEqual([
        { id: "tab-1", mode: "update", text: "nihao", selectionStart: 5, selectionEnd: 5 },
        { id: "tab-1", mode: "commit", text: "你好", selectionStart: 0, selectionEnd: 0 },
      ]);
    } finally {
      f.cleanup();
    }
  });

  it("releasing native input cancels the active composition before its late end event", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const calls: Array<Record<string, unknown>> = [];
    let available = true;
    const surface = document.createElement("canvas");
    surface.width = 800;
    surface.height = 600;
    surface.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 600 }) as DOMRect;
    const f = createFixture(true, true, {
      surface,
      caretRect: async () =>
        available ? { available, context: "a".repeat(32), rect: [240, 120, 0, 24] } : { available },
      nativeImpl: async (name, value) => {
        if (name === "remoteInput" && value) calls.push(value);
        return true;
      },
    });
    const nativeEvent = (kind: string, owner: string) => {
      window.dispatchEvent(
        new CustomEvent("cage-native-input", {
          detail: { kind, owner, text: "late text" },
        }),
      );
    };
    try {
      window.cageNativeIMEAvailable = true;
      f.rfb.focus();
      await vi.advanceTimersByTimeAsync(0);
      const owner = String(calls[0]?.owner ?? "");
      expect(calls[0]?.operation).toBe("activate");
      nativeEvent("compositionstart", owner);
      await flushMicrotasks();

      available = false;
      await vi.advanceTimersByTimeAsync(caretPollFast);
      expect(calls.at(-1)?.operation).toBe("deactivate");
      nativeEvent("compositionend", owner);
      expect(f.compositions.map((value) => value.mode)).toEqual(["begin", "cancel"]);
      expect(f.compositions[1]?.session).toBe(f.compositions[0]?.session);
      expect(f.texts).toEqual([]);

      const backspace = f.key("keydown", "Backspace", "Backspace");
      expect(backspace.cancelBubble).toBe(false);
      available = true;
      await vi.advanceTimersByTimeAsync(caretPollFast);
      expect(calls.at(-1)?.operation).toBe("activate");
      expect(calls.at(-1)?.owner).not.toBe(owner);
    } finally {
      f.cleanup();
    }
  });

  it("caret readings back off while the viewer is quiet and resume with input", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    let readings = 0;
    const f = createFixture(false, true, {
      caretRect: async () => {
        readings++;
        return { available: true, context: "a".repeat(32), rect: [240, 120, 0, 24] };
      },
    });
    try {
      f.rfb.focus();
      await vi.advanceTimersByTimeAsync(2900);
      expect(readings).toBe(12);
      readings = 0;
      // The earlier fixed interval read the caret 240 times in this minute.
      await vi.advanceTimersByTimeAsync(60000);
      expect(readings).toBeGreaterThanOrEqual(30);
      expect(readings).toBeLessThanOrEqual(50);
      readings = 0;
      await vi.advanceTimersByTimeAsync(1900);
      expect(readings).toBe(1);
      // Input reschedules a slow wait instead of waiting it out.
      f.key("keydown", "a", "KeyA");
      readings = 0;
      await vi.advanceTimersByTimeAsync(250);
      expect(readings).toBe(1);
      await vi.advanceTimersByTimeAsync(1000);
      expect(readings).toBe(5);
    } finally {
      f.cleanup();
    }
  });

  for (const interruption of [
    "none",
    "pointer",
    "keyboard",
    "workbench",
    "window",
    "tab",
    "hidden",
    "native",
  ] as const) {
    it(`Windows caret handoff after a temporary guest blur (${interruption})`, async () => {
      vi.useFakeTimers();
      vi.setSystemTime(1_000_000);
      let available = true;
      let finishHandoff!: (value: { returnedFocus: boolean }) => void;
      let activationCount = 0;
      const surface = document.createElement("canvas");
      surface.width = 640;
      surface.height = 480;
      surface.getBoundingClientRect = () =>
        ({ left: 0, top: 0, width: 640, height: 480 }) as DOMRect;
      const f = createFixture(true, true, {
        surface,
        caretRect: async () => (available ? { available, rect: [16, 20, 1, 24] } : { available }),
        nativeImpl: async (_action, request) => {
          if (request?.operation === "activate") activationCount++;
          if (request?.operation === "deactivate") {
            expect(request.returnFocus).toBe(true);
            return new Promise((resolve) => {
              finishHandoff = resolve;
            });
          }
          return true;
        },
      });
      window.chrome = { webview: {} };
      window.cageNativeIMEAvailable = true;
      f.rfb.focus();
      try {
        await vi.advanceTimersByTimeAsync(0);
        expect(activationCount).toBe(1);
        available = false;
        await vi.advanceTimersByTimeAsync(250);
        // WebView2 selected a workbench button while returning from the native edit control.
        f.local.focus();
        if (interruption === "pointer") document.dispatchEvent(new Event("pointerdown"));
        if (interruption === "keyboard") f.key("keydown", "Tab", "Tab");
        if (interruption === "workbench") window.dispatchEvent(new Event("cage-input-interrupted"));
        if (interruption === "hidden") {
          f.setVisibilityState("hidden");
          document.dispatchEvent(new Event("visibilitychange"));
          f.setVisibilityState("visible");
        }
        window.dispatchEvent(new Event("blur"));
        if (interruption === "window") window.dispatchEvent(new Event("cage-window-deactivated"));
        if (interruption === "tab") f.setTabId("tab-2");
        finishHandoff({ returnedFocus: interruption !== "native" });
        await flushMicrotasks();
        expect(document.activeElement).toBe(interruption === "none" ? f.target : f.local);
        available = true;
        await vi.advanceTimersByTimeAsync(250);
        expect(activationCount).toBe(interruption === "none" ? 2 : 1);
      } finally {
        f.cleanup();
      }
    });
  }

  it("a composition begins from the last reading of a quiet viewer", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const f = createFixture(false, true);
    try {
      f.rfb.focus();
      await vi.advanceTimersByTimeAsync(60000);
      // Just before the next slow reading, the latest one is two seconds old.
      await vi.advanceTimersByTimeAsync(1900);
      inputEvent(f.target, "compositionstart");
      expect(f.compositions[0]?.mode).toBe("begin");
      expect(f.compositions[0]?.context).toBe("a".repeat(32));
    } finally {
      f.cleanup();
    }
  });

  it("queued composition stays bound to its original browser tab", async () => {
    const f = createFixture(false, true);
    await new Promise((resolve) => setTimeout(resolve, 5));
    try {
      f.rfb.focus();
      inputEvent(f.target, "compositionstart");
      f.target.value = "nihao";
      inputEvent(f.target, "input", {
        data: "nihao",
        inputType: "insertCompositionText",
        isComposing: true,
      });
      f.setTabId("tab-2");
      inputEvent(f.target, "compositionend", { data: "你好" });
      await settle();
      expect(f.compositions.map((value) => value.mode)).toEqual(["begin", "update"]);
      expect(f.statuses).toContain("Input target changed");
    } finally {
      f.cleanup();
    }
  });

  it("cancelled and disconnected compositions do not insert text", () => {
    const f = createFixture();
    f.rfb.focus();
    inputEvent(f.target, "compositionstart");
    inputEvent(f.target, "compositionend", { data: "" });
    expect(f.keys).toEqual([]);
    inputEvent(f.target, "compositionstart");
    f.cleanup();
    inputEvent(f.target, "compositionend", { data: "迟到的文本" });
    expect(f.keys).toEqual([]);
    expect(f.texts).toEqual([]);
  });

  it("text input without a composition supports emoji and clears the host buffer", () => {
    const f = createFixture();
    try {
      f.rfb.focus();
      f.target.value = "🙂";
      inputEvent(f.target, "input", { data: "🙂", inputType: "insertText" });
      expect(f.keys).toEqual([]);
      expect(f.texts).toEqual(["🙂"]);
      expect(f.target.value).toBe("");
    } finally {
      f.cleanup();
    }
  });

  it("fullwidth punctuation without composition uses text, while host punctuation keeps its default action", () => {
    const f = createFixture();
    try {
      f.rfb.focus();
      for (const character of ["？", "？", "，", "。", "！", "🙂"]) {
        expect(f.key("keydown", character, "Slash", { shiftKey: true }).defaultPrevented).toBe(
          true,
        );
        f.key("keyup", character, "Slash");
      }
      expect(f.texts).toEqual(["？", "？", "，", "。", "！", "🙂"]);
      expect(f.keys).toEqual([]);
      expect(f.key("keydown", "?", "Slash", { shiftKey: true }).defaultPrevented).toBe(false);
      f.target.value = "？";
      inputEvent(f.target, "input", { data: "？", inputType: "insertText" });
      expect(f.texts.at(-1)).toBe("？");
      expect(f.key("keydown", "?", "Slash", { ctrlKey: true }).defaultPrevented).toBe(false);
    } finally {
      f.cleanup();
    }
  });

  it("local fields and native keyboard mode do not acquire mapped shortcuts", () => {
    const f = createFixture();
    try {
      f.local.focus();
      expect(f.key("keydown", "f", "KeyF", { metaKey: true }).defaultPrevented).toBe(false);
      expect(f.keys.length).toBe(0);
      f.rfb.focus();
      f.setMode("native");
      f.key("keydown", "f", "KeyF", { metaKey: true });
      expect(f.keys.length).toBe(0);
    } finally {
      f.cleanup();
    }
  });

  it("background clipboard notifications never write to the host", async () => {
    const f = createFixture();
    try {
      const clipboard = new CustomEvent("clipboard", { detail: { text: "guest text" } });
      f.rfbEvents.dispatchEvent(clipboard);
      await Promise.resolve();
      expect(f.reads()).toBe(0);
      expect(f.writes).toEqual([]);
      f.key("keydown", "c", "KeyC", { metaKey: true });
      f.rfbEvents.dispatchEvent(clipboard);
      await settle();
      expect(f.writes).toEqual(["guest text"]);
    } finally {
      f.cleanup();
    }
  });

  it("native menu paste accepts every rapid gesture, without debouncing", async () => {
    const f = createFixture(true);
    try {
      for (let i = 0; i < 10; i++) f.key("keydown", "v", "KeyV", { metaKey: true });
      await settle();
      expect(f.reads()).toBe(10);
      expect(f.pastes.length).toBe(10);
      expect(f.pastes.every((t) => t === "中文🙂")).toBe(true);
    } finally {
      f.cleanup();
    }
  });

  it("mapped modifier is released even after focus is lost", () => {
    const f = createFixture();
    try {
      f.key("keydown", "Shift", "ShiftLeft", { metaKey: true, shiftKey: true });
      f.local.focus();
      window.dispatchEvent(new Event("blur"));
      expect(f.keys).toEqual([
        [0xffe1, "ShiftLeft", true],
        [0xffe1, "ShiftLeft", false],
      ]);
    } finally {
      f.cleanup();
    }
  });

  it("a clipboard read finishing after disconnect is not pasted into a stale connection", async () => {
    const f = createFixture(true);
    try {
      void f.controller.readAndPaste();
      f.controller.dispose();
      await settle();
      expect(f.pastes.length).toBe(0);
    } finally {
      f.cleanup();
    }
  });

  it("verified page copies only write to the host from the focused live tab", async () => {
    const f = createFixture();
    const context = f.armCopy();
    const copy = (id = "tab-1", text = "实际复制的文字🙂") =>
      f.controller.receiveCopy({ id, text, context });
    try {
      await copy();
      expect(f.writes).toEqual(["实际复制的文字🙂"]);
      await copy("other-tab");
      f.setDocFocus(false);
      await copy();
      f.setDocFocus(true);
      f.setVisibilityState("hidden");
      await copy();
      f.setVisibilityState("visible");
      f.local.focus();
      await copy();
      f.target.focus();
      await copy("tab-1", "x".repeat(2 * 1024 * 1024 + 1));
      expect(f.writes.length).toBe(1);
      f.controller.dispose();
      await copy();
      expect(f.writes.length).toBe(1);
    } finally {
      f.cleanup();
    }
  });

  it("copy results from before a focus or tab round-trip cannot write after returning", async () => {
    const f = createFixture();
    try {
      const context = f.armCopy();
      const oldCopy = { id: "tab-1", text: "old pending copy", context };
      window.dispatchEvent(new Event("blur"));
      const next = f.armCopy();
      expect(context).not.toBe(next);
      await f.controller.receiveCopy(oldCopy);
      f.setTabId("tab-2");
      f.controller.cancelCopy();
      f.setTabId("tab-1");
      const latest = f.armCopy();
      await f.controller.receiveCopy({ ...oldCopy, context: next });
      expect(f.writes.length).toBe(0);
      await f.controller.receiveCopy({ ...oldCopy, text: "new copy", context: latest });
      expect(f.writes).toEqual(["new copy"]);
    } finally {
      f.cleanup();
    }
  });

  it("native copied PNG uses the host revision captured by its user gesture", async () => {
    const calls: unknown[] = [];
    let revision = 7;
    const f = createFixture(true, false, {
      apiImpl: async (path, body) => {
        calls.push([path, (body as { id?: string })?.id]);
        revision = 8;
        return { png: "aW1hZ2U=" };
      },
      nativeImpl: async (operation, value) => {
        if (operation === "clipboardRevision") return revision;
        calls.push([operation, value?.revision]);
        return { superseded: value?.revision !== revision };
      },
    });
    try {
      const context = f.armCopy();
      await f.controller.receiveCopy({
        id: "tab-1",
        context,
        document: "page-a",
        clipboard: { id: "opaque-id", mime: "image/png", size: 5 },
      });
      expect(calls).toEqual([
        ["/browser/clipboard", "opaque-id"],
        ["clipboardSyncWrite", 7],
      ]);
      expect(f.statuses.at(-1)).toContain("剪贴板已更新");
    } finally {
      f.cleanup();
    }
  });

  it("a PNG fetched after a focus change cannot write the host clipboard", async () => {
    let finish!: (value: unknown) => void;
    const f = createFixture(true, false, {
      apiImpl: () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    });
    try {
      const context = f.armCopy();
      const pending = f.controller.receiveCopy({
        id: "tab-1",
        context,
        document: "page-a",
        clipboard: { id: "opaque-id", mime: "image/png", size: 5 },
      });
      await settle();
      window.dispatchEvent(new Event("blur"));
      finish({ png: "aW1hZ2U=" });
      await pending;
      expect(f.writes).toEqual([]);
    } finally {
      f.cleanup();
    }
  });

  it("a private browser cut uses its callback without a duplicate key chord", async () => {
    const actions: string[] = [];
    const f = createFixture(false, false, {
      copyText: async (_sendCopy, valid, action) => {
        expect(valid()).toBe(true);
        actions.push(action.key);
        return { text: "cut result" };
      },
    });
    f.setGuestPlatform("darwin");
    f.setSystemClipboard(false);
    try {
      await f.controller.copy("x");
      expect(actions).toEqual(["x"]);
      expect(f.keys).toEqual([]);
      expect(f.writes).toEqual(["cut result"]);
    } finally {
      f.cleanup();
    }
  });

  it("explicit desktop copy preserves the queued native copy keys", async () => {
    const f = createFixture(false, false, {
      copyText: async (sendCopy) => {
        await sendCopy();
        return { text: "fresh desktop text" };
      },
    });
    f.setGuestPlatform("darwin");
    try {
      await f.controller.copy();
      expect(f.keys.map(([symbol, , down]) => [symbol, down])).toEqual([
        [0xffeb, true],
        [99, true],
        [99, false],
        [0xffeb, false],
      ]);
      expect(f.writes).toEqual(["fresh desktop text"]);
    } finally {
      f.cleanup();
    }
  });

  it("a late browser capability can switch copying from native events to its private adapter", async () => {
    let available = false;
    const f = createFixture(false, false, {
      copyText: () => (available ? Promise.resolve({ text: "private copy" }) : undefined),
    });
    try {
      await f.controller.copy();
      expect(f.keys.length).toBe(4);
      const event = new CustomEvent("clipboard", { detail: { text: "native event" } });
      f.rfbEvents.dispatchEvent(event);
      await settle();
      expect(f.writes).toEqual(["native event"]);
      available = true;
      f.keys.length = 0;
      await f.controller.copy();
      expect(f.keys).toEqual([]);
      expect(f.writes).toEqual(["native event", "private copy"]);
    } finally {
      f.cleanup();
    }
  });

  it("copied text supports two MiB in UTF-8 and rejects larger content", async () => {
    const f = createFixture();
    try {
      const context = f.armCopy();
      const text = "界".repeat(Math.floor((2 * 1024 * 1024) / 3));
      await f.controller.receiveCopy({ id: "tab-1", context, text });
      expect(f.writes).toEqual([text]);
      await f.controller.receiveCopy({ id: "tab-1", context, text: `${text}界` });
      expect(f.writes.length).toBe(1);
    } finally {
      f.cleanup();
    }
  });

  it("clicking between split panes rejects earlier copies after returning", async () => {
    const f = createFixture();
    try {
      const leftContext = f.armCopy();
      f.setTabId("tab-2");
      const rightContext = f.armCopy();
      f.setTabId("tab-1");
      const currentContext = f.armCopy();

      // Both panes share one input surface, so these clicks do not cause blur.
      await f.controller.receiveCopy({ id: "tab-1", text: "old left copy", context: leftContext });
      await f.controller.receiveCopy({
        id: "tab-2",
        text: "old right copy",
        context: rightContext,
      });
      expect(f.writes).toEqual([]);
      await f.controller.receiveCopy({
        id: "tab-1",
        text: "current left copy",
        context: currentContext,
      });
      expect(f.writes).toEqual(["current left copy"]);
    } finally {
      f.cleanup();
    }
  });

  it("an unrelated RFB clipboard update never authorizes a host write", async () => {
    const f = createFixture();
    try {
      const event = new CustomEvent("clipboard", {
        detail: { text: "unrelated guest application" },
      });
      f.rfbEvents.dispatchEvent(event);
      await settle();
      expect(f.writes.length).toBe(0);
    } finally {
      f.cleanup();
    }
  });

  it("malformed native Command letters retain clipboard and redo semantics", async () => {
    const f = createFixture(true);
    try {
      f.key("keydown", "\u0016", "KeyV", { metaKey: true });
      await settle();
      expect(f.reads()).toBe(1);
      expect(f.pastes.length).toBe(1);
      expect(f.keys.length).toBe(0);
      for (const letter of ["\ufffd", "\uf700", "Ω"]) {
        f.keys.length = 0;
        f.key("keydown", letter, "KeyZ", { metaKey: true, shiftKey: true });
        expect(f.keys.map((k) => [k[0], k[2]])).toEqual([
          [0xffe3, true],
          [0xffe1, true],
          [90, true],
          [90, false],
          [0xffe1, false],
          [0xffe3, false],
        ]);
      }
    } finally {
      f.cleanup();
    }
  });

  it("remote hover shape updates even without an editable focus and rejects arbitrary CSS", async () => {
    const changes: unknown[] = [];
    let cursor = "text";
    const surface = document.createElement("canvas");
    vi.spyOn(surface.style, "setProperty").mockImplementation((...args) => {
      changes.push(args);
    });
    const f = createFixture(false, false, {
      surface,
      caretRect: async () => ({ available: false, cursor }),
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(changes.at(-1)).toEqual(["cursor", "text", "important"]);
      cursor = "url(https://invalid.example/cursor)";
      const before = changes.length;
      await new Promise((resolve) => setTimeout(resolve, 280));
      expect(changes.length).toBe(before);
      cursor = "default";
      await new Promise((resolve) => setTimeout(resolve, 280));
      expect(changes.at(-1)).toEqual(["cursor", "default", "important"]);
    } finally {
      f.cleanup();
    }
  });

  for (const platform of ["windows", "windows-11"]) {
    it(`${platform} hover after toolbar focus refreshes cursor without activating native IME`, async () => {
      const changes: unknown[] = [];
      const calls: Array<[string, Record<string, unknown> | undefined]> = [];
      let cursor = "default";
      const surface = document.createElement("canvas");
      vi.spyOn(surface.style, "setProperty").mockImplementation((...args) => {
        changes.push(args);
      });
      const f = createFixture(true, false, {
        surface,
        caretRect: async () => ({ available: true, cursor, rect: [20, 20, 1, 20] }),
        nativeImpl: async (op, val) => {
          calls.push([op, val]);
          return true;
        },
      });
      f.setGuestPlatform(platform);
      try {
        f.local.focus();
        window.cageNativeIMEAvailable = true;
        f.container.dispatchEvent(new Event("pointermove"));
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(changes.at(-1)).toEqual(["cursor", "default", "important"]);
        cursor = "text";
        f.container.dispatchEvent(new Event("pointermove"));
        await new Promise((resolve) => setTimeout(resolve, 280));
        expect(changes.at(-1)).toEqual(["cursor", "text", "important"]);
        expect(
          calls.filter(([name, value]) => name === "remoteInput" && value?.operation === "activate")
            .length,
        ).toBe(0);
      } finally {
        f.cleanup();
      }
    });
  }

  for (const platform of ["linux", "darwin"]) {
    it(`${platform} toolbar hover makes no cursor query and keeps focused IME polling`, async () => {
      vi.useFakeTimers();
      vi.setSystemTime(1_000_000);
      let readings = 0;
      const f = createFixture(false, true, {
        caretRect: async () => {
          readings++;
          return { available: true, context: "a".repeat(32) };
        },
      });
      f.setGuestPlatform(platform);
      try {
        f.local.focus();
        await vi.advanceTimersByTimeAsync(1000);
        const before = readings;
        f.container.dispatchEvent(new Event("pointermove"));
        await vi.advanceTimersByTimeAsync(1000);
        expect(readings).toBe(before);
        f.rfb.focus();
        await vi.advanceTimersByTimeAsync(2500);
        expect(readings).toBeGreaterThan(before);
      } finally {
        f.cleanup();
      }
    });
  }
});
