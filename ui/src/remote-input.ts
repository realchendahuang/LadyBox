import { getKeycode, getKeysym } from "../.generated/novnc/core/input/util";
import { api, native, nativeAvailable, writeClipboard } from "./api";
import { caretFreshFor, caretPollDelay, caretPollFast } from "./caret-poll";
import {
  type ClipboardContentPayload,
  hasFiles,
  imagePayload,
  type PreparedClipboardPaste,
  readClipboardContent,
  transferFiles,
} from "./image-transfer";

declare global {
  interface Window {
    cageSharedClipboardActive?: boolean;
    cageSyncClipboard?: () => Promise<void>;
    cageNativeIMEAvailable?: boolean;
    chrome?: {
      webview?: unknown;
    };
  }

  interface KeyboardEvent {
    cageNativeTextKey?: boolean;
    cageNativeInput?: boolean;
  }
}

export type RemoteKeySender = (keysym: number, code: string, down: boolean) => unknown;

export interface RemoteInputTransport {
  events: EventTarget;
  setKeyboardTarget: (target: HTMLTextAreaElement | null) => void;
  sendKey: (keysym: number, code: string, down?: boolean) => void;
  focus: () => void;
  pasteText: (text: string) => Promise<unknown>;
  runKeyAction: <T = unknown>(action: (sendKey: RemoteKeySender) => Promise<T> | T) => Promise<T>;
}

export interface CaretRectState {
  available?: boolean;
  context?: string;
  cursor?: string;
  rect?: [number, number, number, number];
  width?: number;
  height?: number;
  [key: string]: unknown;
}

export interface CompositionPayload {
  mode: "begin" | "update" | "commit" | "cancel";
  context?: string;
  text?: string;
  selectionStart?: number;
  selectionEnd?: number;
}

export interface RemoteCopyResult {
  id?: string;
  text?: string;
  clipboard?: {
    id: string;
    mime: string;
    size: number;
  };
  document?: string;
  error?: unknown;
}

export type RemotePasteInput =
  | ClipboardContentPayload
  | Promise<ClipboardContentPayload>
  | { files: File[]; kind: string; x?: number; y?: number };

export interface RemoteInputOptions<
  TPrepared extends PreparedClipboardPaste = PreparedClipboardPaste,
> {
  mode: () => "mac" | "native";
  guestPlatform?: () => string;
  systemClipboard?: () => boolean;
  onStatus: (text: string) => void;
  onFallback: (text: string, message: string) => void;
  isActive: () => boolean;
  insertText: (text: string) => Promise<unknown>;
  insertComposition?:
    | ((
        targetId: string,
        value: CompositionPayload & { session: string; sequence: number },
      ) => Promise<unknown>)
    | null;
  caretRect?: ((session?: string) => Promise<CaretRectState | null | undefined>) | null;
  surface?: () => HTMLElement | null;
  inputLabel?: string;
  tabId?: () => string;
  pasteContent: (content: RemotePasteInput, preparation?: TPrepared) => Promise<unknown>;
  preparePaste?: () => TPrepared;
  setCopyContext?: (context: string, valid: () => boolean) => Promise<void> | void;
  copyText?: (
    sendCopy: () => Promise<void>,
    valid: () => boolean,
    action: { id: string; context: string; key: string },
  ) => Promise<RemoteCopyResult | undefined> | undefined;
}

export interface ReceiveCopyPayload extends RemoteCopyResult {
  id: string;
  context: string;
}

export interface RemoteInputController {
  copy: (key?: string) => Promise<void> | undefined;
  cancelCopy: () => void;
  receiveCopy: (payload: ReceiveCopyPayload) => Promise<void>;
  readAndPaste: () => Promise<unknown> | undefined;
  paste: (text: string) => void;
  text: () => string;
  edit: (action: string) => boolean;
  focused: () => boolean;
  dispose: () => void;
}

interface NativeInputEventDetail extends KeyboardEventInit {
  owner?: string;
  kind?: string;
  text?: string;
  selectionStart?: number;
  selectionEnd?: number;
  textKey?: boolean;
}

interface StoredCaretState extends CaretRectState {
  target: string;
  time: number;
}

// A user gesture starts every host clipboard access. Fences and serialization
// in the shared RFB patch ensure that repeated pastes are processed in order.
export function installRemoteInput<
  TPrepared extends PreparedClipboardPaste = PreparedClipboardPaste,
>(
  transport: RemoteInputTransport,
  container: HTMLElement,
  {
    mode,
    guestPlatform = () => "linux",
    systemClipboard = () => true,
    onStatus,
    onFallback,
    isActive,
    insertText,
    insertComposition,
    caretRect,
    surface,
    inputLabel = "Lady Box 网页输入",
    tabId: getTargetId = () => "",
    pasteContent,
    preparePaste,
    setCopyContext,
    copyText,
  }: RemoteInputOptions<TPrepared>,
): RemoteInputController {
  const listeners: Array<() => void> = [];
  const handled = new Set<string>();
  const physical = new Set<string>();
  const remote = new Map<string, number>();

  let lastText = "";
  let copyRequested = false;
  let copyContext = "";
  let copyRevision: Promise<unknown> | undefined;
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  let pending = 0;
  let composing = false;
  let compositionTarget = "";
  let compositionSession = "";
  let compositionSequence = 0;
  let caretState: StoredCaretState | null = null;
  let caretTimer: ReturnType<typeof setTimeout> | undefined;
  let caretWait = caretPollFast;
  let lastAction = Date.now();
  let caretPending = false;
  let nativeOwner = "";
  let nativeTarget = "";
  let nativeOwned = false;
  let nativeFailed = false;
  let focusHandoff: { tabId: string } | null = null;
  let disposed = false;

  const target = document.createElement("textarea");
  target.setAttribute("aria-label", inputLabel);
  target.setAttribute("autocomplete", "off");
  target.setAttribute("autocapitalize", "off");
  target.setAttribute("wrap", "off");
  target.spellcheck = false;
  target.className = "remote-text-input";
  target.style.cssText = "position:fixed;left:0;top:0";
  container.append(target);
  transport.setKeyboardTarget(target);

  const on = (
    object: EventTarget,
    type: string,
    fn: (event: Event) => void,
    options?: AddEventListenerOptions | boolean,
  ) => {
    object.addEventListener(type, fn, options);
    listeners.push(() => object.removeEventListener(type, fn, options));
  };

  const focused = (): boolean =>
    isActive() &&
    (nativeOwned ||
      container.contains(document.activeElement) ||
      document.activeElement === target);

  const macGuest = (): boolean => ["darwin", "macos"].includes(guestPlatform());
  const windowsGuest = (): boolean => ["windows", "windows-11"].includes(guestPlatform());
  const sharedClipboard = (): boolean =>
    Boolean(systemClipboard() && window.cageSharedClipboardActive);

  const shortcutModifier = (): [number, string] => {
    if (macGuest()) return physical.has("MetaRight") ? [0xffec, "MetaRight"] : [0xffeb, "MetaLeft"];
    return physical.has("ControlRight") ? [0xffe4, "ControlRight"] : [0xffe3, "ControlLeft"];
  };

  const cancelCopy = () => {
    copyContext = "";
    copyRevision = undefined;
    copyRequested = false;
    clearTimeout(copyTimer);
  };

  const prepareCopy = () => {
    if (!isActive() || disposed) return;
    // The shared clipboard delivers guest copies independently of RFB input.
    if (sharedClipboard()) {
      if (copyContext) cancelCopy();
      return;
    }
    copyContext = crypto.randomUUID().replaceAll("-", "");
    copyRevision = nativeAvailable()
      ? native("clipboardRevision").catch(() => undefined)
      : Promise.resolve(undefined);
    const context = copyContext;
    const maybePromise = setCopyContext?.(
      context,
      () => !disposed && isActive() && context === copyContext,
    );
    if (maybePromise) {
      void maybePromise.catch(() => {
        if (copyContext === context) cancelCopy();
      });
    }
  };

  const deactivateNative = (returnFocus = false) => {
    const owner = nativeOwner;
    const handoff = owner && returnFocus && window.chrome?.webview ? { tabId: nativeTarget } : null;
    focusHandoff = handoff;
    nativeOwned = false;
    nativeOwner = "";
    nativeTarget = "";
    if (!owner) return;
    if (composing) {
      queueComposition({ mode: "cancel" });
      resetComposition();
    }
    void native<{ returnedFocus?: boolean } | null | undefined>("remoteInput", {
      operation: "deactivate",
      owner,
      ...(handoff && { returnFocus: true }),
    }).then(
      (reply) => {
        if (!handoff || focusHandoff !== handoff) return;
        focusHandoff = null;
        if (
          reply?.returnedFocus === true &&
          !disposed &&
          !nativeOwned &&
          isActive() &&
          handoff.tabId === getTargetId() &&
          document.hasFocus() &&
          document.visibilityState !== "hidden" &&
          target.isConnected
        ) {
          target.focus({ preventScroll: true });
        }
      },
      () => {
        if (handoff && focusHandoff === handoff) focusHandoff = null;
      },
    );
  };

  const updateNative = (rect: { x: number; y: number; height: number }) => {
    if (nativeFailed || !window.cageNativeIMEAvailable || !nativeAvailable() || !focused()) {
      return;
    }
    if (!nativeOwned && composing) return;
    const operation = nativeOwned ? "caret" : "activate";
    if (!nativeOwned) {
      nativeOwner = crypto.randomUUID();
      nativeTarget = getTargetId();
      nativeOwned = true;
    }
    const owner = nativeOwner;
    void native("remoteInput", { operation, owner, ...rect })
      .then((accepted) => {
        if (owner !== nativeOwner) return;
        if (!accepted || disposed) {
          deactivateNative();
          nativeFailed = !accepted;
        }
      })
      .catch(() => {
        if (owner === nativeOwner) {
          deactivateNative();
          nativeFailed = true;
        }
      });
  };

  const position = (x: number, y: number) => {
    target.style.left = `${Math.max(0, Math.min(x, window.innerWidth - 1))}px`;
    target.style.top = `${Math.max(0, Math.min(y, window.innerHeight - 24))}px`;
  };

  const syncCaret = async (cursorOnly = false) => {
    if (!caretRect || caretPending || disposed || !isActive()) return;
    caretPending = true;
    const id = getTargetId();
    if (nativeOwned && nativeTarget !== id) deactivateNative();
    try {
      const value = await caretRect(compositionSession);
      if (disposed || !isActive() || id !== getTargetId()) return;
      if (value?.cursor && ["text", "pointer", "default"].includes(value.cursor)) {
        const canvas = surface?.() || container.querySelector("canvas");
        canvas?.style?.setProperty("cursor", value.cursor, "important");
      }
      if (cursorOnly) return;
      caretState = value?.available ? { ...value, target: id, time: Date.now() } : null;
      if (!value?.available) {
        deactivateNative(true);
        return;
      }
      if (!value.rect || value.rect[3] <= 0) return;
      const canvas = (surface?.() || container.querySelector("canvas")) as HTMLCanvasElement | null;
      const width = value.width || canvas?.width;
      const imageHeight = value.height || canvas?.height;
      if (!canvas || !width || !imageHeight) return;
      const bounds = canvas.getBoundingClientRect();
      const height = Math.max(1, (value.rect[3] / imageHeight) * bounds.height);
      target.style.height = `${height}px`;
      target.style.lineHeight = `${height}px`;
      const x = bounds.left + (value.rect[0] / width) * bounds.width;
      const y = bounds.top + (value.rect[1] / imageHeight) * bounds.height;
      position(x, y);
      updateNative({ x, y, height });
    } catch {
      // Ignore transient caret polling failures.
    } finally {
      caretPending = false;
    }
  };

  const pollCaret = async () => {
    if (focused()) await syncCaret();
    if (disposed) return;
    caretWait = caretPollDelay(Date.now() - lastAction);
    caretTimer = setTimeout(() => void pollCaret(), caretWait);
  };
  if (caretRect) caretTimer = setTimeout(() => void pollCaret(), 0);

  const acted = () => {
    lastAction = Date.now();
    // A slow wait scheduled while the viewer was quiet must not delay the
    // readings that follow their input.
    if (!caretRect || disposed || caretWait <= caretPollFast) return;
    clearTimeout(caretTimer);
    caretWait = caretPollFast;
    caretTimer = setTimeout(() => void pollCaret(), caretWait);
  };

  const bounds = container.getBoundingClientRect();
  position(bounds.left + 12, bounds.top + 12);

  let lastHoverProbe = -Infinity;
  let hoverTimer: ReturnType<typeof setTimeout> | undefined;
  let hovered = false;

  const probeHover = () => {
    if (
      !windowsGuest() ||
      !hovered ||
      !isActive() ||
      disposed ||
      document.visibilityState === "hidden" ||
      (!document.hasFocus() && !nativeOwned)
    ) {
      return;
    }
    if (caretPending) {
      hoverTimer = setTimeout(probeHover, caretPollFast);
      return;
    }
    lastHoverProbe = Date.now();
    void syncCaret(true);
  };
  listeners.push(() => clearTimeout(hoverTimer));

  on(container, "pointerleave", () => {
    hovered = false;
    clearTimeout(hoverTimer);
  });
  on(container, "pointermove", () => {
    if (
      !windowsGuest() ||
      !isActive() ||
      disposed ||
      document.visibilityState === "hidden" ||
      (!document.hasFocus() && !nativeOwned)
    ) {
      return;
    }
    acted();
    hovered = true;
    clearTimeout(hoverTimer);
    // Hover may follow a toolbar click. Update shape without acquiring IME
    // ownership or moving focus into the remote application.
    hoverTimer = setTimeout(probeHover, Math.max(0, caretPollFast - (Date.now() - lastHoverProbe)));
  });

  on(
    container,
    "pointerdown",
    (rawEvent) => {
      const event = rawEvent as PointerEvent;
      acted();
      // Cancel before noVNC queues a click into another remote field.
      if (composing) {
        if (compositionSession) queueComposition({ mode: "cancel" });
        resetComposition();
        const owner = nativeOwner;
        if (owner) void native("remoteInput", { operation: "cancel", owner }).catch(() => {});
        target.blur();
      }
      position(event.clientX, event.clientY);
      if (event.isTrusted && event.button === 0) prepareCopy();
    },
    true,
  );

  const say = (text: string) => {
    if (!disposed) onStatus(text);
  };

  const commit = (text: string) => {
    if (disposed || !isActive() || !text) return;
    // X0tigervnc cannot map arbitrary Unicode to its finite X11 keycode pool.
    // The browser inserts committed text directly, without clipboard mutation.
    insertText(text).catch(() => {
      if (!disposed) onStatus("文字输入未完成，请重新连接画面后重试");
    });
  };

  const queueComposition = (value: CompositionPayload) => {
    const targetId = compositionTarget;
    if (
      !insertComposition ||
      !compositionSession ||
      !targetId ||
      disposed ||
      (!isActive() && value.mode !== "cancel")
    ) {
      return;
    }
    // Reserve the shared RFB input queue in this event handler. Deferring this
    // call to another promise would let the next Enter overtake the commit.
    insertComposition(targetId, {
      session: compositionSession,
      sequence: compositionSequence++,
      ...value,
    }).catch((error: unknown) => {
      if (!disposed && value.mode !== "cancel") {
        const message = error instanceof Error ? error.message : "";
        say(message || "输入法组合文字未能同步");
      }
    });
  };

  const resetComposition = () => {
    composing = false;
    compositionTarget = "";
    compositionSession = "";
    target.value = "";
  };

  const startComposition = () => {
    acted();
    composing = true;
    compositionTarget = getTargetId();
    if (
      insertComposition &&
      caretState?.context &&
      caretState.target === compositionTarget &&
      Date.now() - caretState.time < caretFreshFor
    ) {
      compositionSession = crypto.randomUUID().replaceAll("-", "");
      compositionSequence = 0;
      queueComposition({ mode: "begin", context: caretState.context });
    }
    void syncCaret();
  };

  on(target, "compositionstart", startComposition);
  on(target, "compositionupdate", () => {
    void syncCaret();
  });

  const endComposition = (text: string) => {
    if (composing) {
      if (compositionSession) {
        queueComposition({ mode: "commit", text, selectionStart: 0, selectionEnd: 0 });
      } else if (compositionTarget === getTargetId()) {
        commit(text);
      }
    }
    resetComposition();
    void syncCaret();
  };

  on(target, "compositionend", (rawEvent) => {
    const event = rawEvent as CompositionEvent;
    endComposition(event.data || "");
  });

  on(target, "input", (rawEvent) => {
    const event = rawEvent as InputEvent;
    if (document.activeElement !== target) {
      if (!composing) target.value = "";
      return;
    }
    if (composing || event.isComposing) {
      if (
        compositionSession &&
        ["insertCompositionText", "insertFromComposition"].includes(event.inputType)
      ) {
        queueComposition({
          mode: "update",
          text: target.value,
          selectionStart: target.selectionStart ?? target.value.length,
          selectionEnd: target.selectionEnd ?? target.value.length,
        });
      }
      return;
    }
    // WebKit may deliver the final input after compositionend. That text has
    // already been sent. Input without composition covers emoji and dictation.
    if (!["insertFromComposition", "insertCompositionText"].includes(event.inputType)) {
      commit(target.value);
    }
    target.value = "";
  });

  on(target, "blur", () => {
    if (nativeOwned) return;
    if (composing && compositionSession) {
      queueComposition({ mode: "cancel", text: "", selectionStart: 0, selectionEnd: 0 });
    }
    resetComposition();
  });

  on(document, "focusin", (event) => {
    const targetNode = event.target as Node | null;
    if (!container.contains(targetNode)) cancelCopy();
    if (nativeOwned && !container.contains(targetNode)) deactivateNative();
  });

  on(
    document,
    "pointerdown",
    (event) => {
      focusHandoff = null;
      if (!container.contains(event.target as Node | null)) cancelCopy();
    },
    true,
  );

  on(document, "visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      focusHandoff = null;
      cancelCopy();
    }
  });

  on(window, "cage-native-input", (rawEvent) => {
    const value = (rawEvent as CustomEvent<NativeInputEventDetail | undefined>).detail;
    if (disposed || !value || value.owner !== nativeOwner) return;
    if (value.kind === "deactivated") {
      nativeOwned = false;
      nativeOwner = "";
      if (composing && compositionSession) queueComposition({ mode: "cancel" });
      resetComposition();
      return;
    }
    if (!isActive() || nativeTarget !== getTargetId()) {
      deactivateNative();
      return;
    }
    if (value.kind === "compositionstart") startComposition();
    else if (value.kind === "compositionupdate" && composing) {
      queueComposition({
        mode: "update",
        text: value.text,
        selectionStart: value.selectionStart,
        selectionEnd: value.selectionEnd,
      });
    } else if (value.kind === "compositionend") endComposition(value.text || "");
    else if (value.kind === "input") commit(value.text ?? "");
    else if (value.kind === "keydown" || value.kind === "keyup") {
      const key = new KeyboardEvent(value.kind, { ...value, bubbles: true, cancelable: true });
      key.cageNativeTextKey = value.textKey;
      key.cageNativeInput = true;
      target.dispatchEvent(key);
    }
  });

  on(container, "pointerup", () => {
    acted();
    setTimeout(() => void syncCaret(), 50);
  });
  // Scrolling moves the caret without moving focus.
  on(container, "wheel", acted, { capture: true, passive: true });

  const shortcutKeys = (key: string, shift = false): Array<[number, string, boolean]> => {
    const modifier = shortcutModifier();
    const keys: Array<[number, string, boolean]> = [[...modifier, true]];
    if (shift) keys.push([0xffe1, "ShiftLeft", true]);
    const codePoint = key.charCodeAt(0);
    keys.push(
      [codePoint, `Key${key.toUpperCase()}`, true],
      [codePoint, `Key${key.toUpperCase()}`, false],
    );
    if (shift && !physical.has("ShiftLeft")) keys.push([0xffe1, "ShiftLeft", false]);
    if (!physical.has(modifier[1])) keys.push([...modifier, false]);
    return keys;
  };

  const chord = (key: string, shift = false) => {
    for (const value of shortcutKeys(key, shift)) transport.sendKey(...value);
  };

  const receiveCopy = async ({
    id,
    text,
    clipboard,
    context,
    document: sourceDocument,
    error,
  }: ReceiveCopyPayload): Promise<void> => {
    if (sharedClipboard()) return;
    const valid = () =>
      !disposed &&
      Boolean(copyContext) &&
      context === copyContext &&
      id === getTargetId() &&
      focused() &&
      document.visibilityState !== "hidden" &&
      document.hasFocus();
    if (!valid()) return;
    if (error) {
      copyRequested = false;
      clearTimeout(copyTimer);
      say("复制未完成，请重新选择内容后重试。");
      return;
    }
    const revision = copyRevision;
    let content: ClipboardContentPayload = { text };
    try {
      const expected = await revision;
      if (!valid()) return;
      if (clipboard) {
        const limit = clipboard.mime === "image/png" ? 20 * 1024 * 1024 : 2 * 1024 * 1024;
        if (
          !["text/plain", "image/png"].includes(clipboard.mime) ||
          !Number.isInteger(clipboard.size) ||
          clipboard.size < 0 ||
          clipboard.size > limit
        ) {
          return;
        }
        content = await api<ClipboardContentPayload>("/browser/clipboard", {
          id: clipboard.id,
          tab: id,
          context,
          document: sourceDocument,
        });
        if (!valid()) return;
      }
      if (typeof content.text === "string") {
        if (new TextEncoder().encode(content.text).length > 2 * 1024 * 1024) return;
        lastText = content.text;
      } else if (typeof content.png !== "string" || content.png.length > 28 * 1024 * 1024) {
        return;
      }
      copyRequested = false;
      clearTimeout(copyTimer);
      if (nativeAvailable()) {
        if (typeof expected !== "number") throw new Error("无法确认本机剪贴板版本，请重新复制。");
        const result = await native<{ superseded?: boolean } | null | undefined>(
          "clipboardSyncWrite",
          { ...content, revision: expected },
        );
        if (result?.superseded) {
          if (valid()) say("本机剪贴板已更新，请重新复制客机内容。");
          return;
        }
      } else if (typeof content.png === "string") {
        const bytes = Uint8Array.from(atob(content.png), (character) => character.charCodeAt(0));
        if (bytes.length > 20 * 1024 * 1024) return;
        await navigator.clipboard.write([
          new ClipboardItem({ "image/png": new Blob([bytes], { type: "image/png" }) }),
        ]);
      } else if (typeof content.text === "string") {
        await writeClipboard(content.text);
      }
      if (valid()) say("已复制到本机");
    } catch (caught) {
      if (!valid()) return;
      if (typeof content.text === "string") {
        onFallback(content.text, "请在这里复制到本机。");
      } else {
        const err = caught as { name?: string; message?: string } | undefined;
        say(
          err?.name === "NotAllowedError"
            ? "浏览器未允许写入图片剪贴板，请允许剪贴板访问后重试。"
            : err?.message || "复制内容读取失败，请重试。",
        );
      }
    }
  };

  const waitForCopy = () => {
    if (!copyRequested) return;
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => {
      copyRequested = false;
      onFallback(lastText, "未收到新的选中文本，可在这里复制 Lady Box 剪贴板。");
    }, 1600);
  };

  const copy = (key = "c"): Promise<void> | undefined => {
    if (disposed || !isActive()) return undefined;
    copyRequested = true;
    say("正在复制所选文本…");
    clearTimeout(copyTimer);
    if (sharedClipboard()) {
      chord(key);
      copyRequested = false;
      return undefined;
    }
    prepareCopy();
    if (copyText) {
      const context = copyContext;
      const id = getTargetId();
      const valid = () =>
        !disposed &&
        isActive() &&
        context === copyContext &&
        id === getTargetId() &&
        document.visibilityState !== "hidden" &&
        document.hasFocus();
      return transport
        .runKeyAction(async (sendKey) => {
          const before = await caretRect?.();
          const sendCopy = async () => {
            if (!valid()) throw new Error("复制窗口已变化，请重新选择文本。");
            for (const value of shortcutKeys(key)) await sendKey(...value);
          };
          const content = await copyText(sendCopy, valid, { id, context, key });
          if (content === undefined) {
            await sendCopy();
            waitForCopy();
            return;
          }
          const after = await caretRect?.();
          if (before?.available && (!after?.available || before.context !== after.context)) {
            throw new Error("复制位置已变化，请重新选择文本。");
          }
          if (valid()) await receiveCopy({ ...content, id, context });
        })
        .catch((error: unknown) => {
          if (valid()) {
            const message = error instanceof Error ? error.message : "";
            say(message || "未收到新的选中文本，请重新选择后复制。");
          }
        });
    }
    chord(key);
    waitForCopy();
    return undefined;
  };

  const paste = (text: string) => {
    if (disposed) return;
    pending++;
    say("正在粘贴…");
    transport.focus();
    transport.pasteText(text).then(
      () => {
        pending--;
        say(pending ? "正在粘贴…" : "已粘贴");
      },
      () => {
        pending--;
        say("粘贴连接未就绪，请重新连接画面后重试");
      },
    );
  };

  const receive = (
    content: RemotePasteInput,
    preparation: TPrepared | undefined = preparePaste?.(),
  ) => {
    if (disposed || !isActive()) {
      preparation?.dispose();
      return Promise.resolve();
    }
    pending++;
    say("正在传递剪贴板内容…");
    transport.focus();
    return pasteContent(content, preparation)
      .then(
        () => {
          pending--;
          say(pending ? "正在粘贴…" : "已传递到当前输入位置");
        },
        (error: unknown) => {
          pending--;
          const err = error as { name?: string; message?: string } | undefined;
          if (err?.name === "NotAllowedError" && !disposed) {
            onFallback("", "浏览器未允许读取剪贴板。图片可直接拖入画面；文本可在这里粘贴。");
            return;
          }
          say(err?.message || "图片或文本未能传入，请重新连接后重试");
        },
      )
      .finally(() => preparation?.dispose());
  };

  const readAndPaste = (): Promise<unknown> | undefined => {
    if (disposed || !isActive()) return undefined;
    if (sharedClipboard()) {
      const id = getTargetId();
      say("正在粘贴…");
      return transport
        .runKeyAction(async (sendKey) => {
          const before = await caretRect?.();
          await window.cageSyncClipboard?.();
          const after = await caretRect?.();
          if (
            disposed ||
            !isActive() ||
            id !== getTargetId() ||
            (before?.available && (!after?.available || before.context !== after.context))
          ) {
            throw new Error("粘贴位置已切换，请回到原输入位置重试");
          }
          for (const key of shortcutKeys("v")) await sendKey(...key);
          say("已粘贴");
        })
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : "";
          say(message || "剪贴板尚未同步，请重新复制后重试");
        });
    }
    const preparation = preparePaste?.();
    return receive(readClipboardContent(), preparation);
  };

  on(transport.events, "clipboard", async (rawEvent) => {
    const event = rawEvent as CustomEvent<{ text?: string }>;
    lastText = event.detail?.text ?? "";
    if (sharedClipboard()) {
      copyRequested = false;
      clearTimeout(copyTimer);
      return;
    }
    if (copyRequested) {
      await receiveCopy({ id: getTargetId(), text: lastText, context: copyContext });
    }
  });

  const release = () => {
    cancelCopy();
    for (const [code, keysym] of remote) transport.sendKey(keysym, code, false);
    remote.clear();
    physical.clear();
    handled.clear();
  };

  on(window, "cage-input-interrupted", () => {
    focusHandoff = null;
  });
  on(window, "cage-window-deactivated", () => {
    focusHandoff = null;
  });
  on(window, "blur", () => {
    // Moving between the native editor and WebView2 also raises DOM blur.
    if (!window.chrome?.webview) focusHandoff = null;
    release();
  });

  on(
    document,
    "keydown",
    (rawEvent) => {
      const event = rawEvent as KeyboardEvent;
      focusHandoff = null;
      if (!focused()) return;
      acted();
      if (
        (event.isTrusted || event.cageNativeInput) &&
        (!copyContext ||
          ["Enter", " ", "Tab"].includes(event.key) ||
          event.ctrlKey ||
          event.metaKey ||
          event.altKey)
      ) {
        prepareCopy();
      }
      if (
        composing ||
        event.isComposing ||
        event.keyCode === 229 ||
        ["Process", "Dead"].includes(event.key)
      ) {
        // Leave composition keys to the host IME. The guest receives the
        // composition text through the authenticated browser IME endpoint.
        event.stopImmediatePropagation();
        return;
      }
      const code = getKeycode(event);
      const mapping = mode() === "mac" && !macGuest();
      const malformedCommandLetter =
        event.metaKey && /^Key[A-Z]$/.test(code) && !/^[a-z]$/i.test(event.key);
      const key = malformedCommandLetter ? code.charAt(3).toLowerCase() : event.key.toLowerCase();
      if (["Shift", "Control", "Alt", "Meta"].includes(event.key)) physical.add(code);
      if (event.key === "Shift") {
        const sym = getKeysym(event);
        if (sym !== null) {
          transport.sendKey(sym, code, true);
          remote.set(code, sym);
        }
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      if (
        event.key === "Enter" &&
        event.shiftKey &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey
      ) {
        // Native IME focus can change after Shift was pressed. RFB carries
        // modifier key events, not the Enter event's shiftKey flag.
        const shift: [number, string] = physical.has("ShiftRight")
          ? [0xffe2, "ShiftRight"]
          : [0xffe1, "ShiftLeft"];
        const sym = getKeysym(event);
        if (!remote.has(shift[1])) transport.sendKey(...shift, true);
        if (sym !== null) {
          transport.sendKey(sym, code, true);
          transport.sendKey(sym, code, false);
        }
        if (physical.has(shift[1])) remote.set(shift[1], shift[0]);
        else transport.sendKey(...shift, false);
        handled.add(code);
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      if (mapping && event.metaKey && ["Shift", "Control", "Alt"].includes(event.key)) {
        const sym = getKeysym(event);
        if (sym !== null) {
          transport.sendKey(sym, code, true);
          remote.set(code, sym);
        }
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      const clipboard =
        (event.metaKey || (!macGuest() && event.ctrlKey)) &&
        !event.altKey &&
        ((!event.shiftKey && ["c", "x"].includes(key)) || key === "v");
      if (clipboard) {
        event.stopImmediatePropagation();
        handled.add(code);
        if (key === "v") {
          if (nativeAvailable()) {
            event.preventDefault();
            void readAndPaste();
          } else {
            target.value = "";
            target.focus({ preventScroll: true });
          }
        } else {
          event.preventDefault();
          void copy(key);
        }
        return;
      }
      if (
        (mapping || macGuest()) &&
        event.metaKey &&
        !["Meta", "Shift", "Control", "Alt", "CapsLock"].includes(event.key)
      ) {
        let sym: number | null = getKeysym(event);
        if ((malformedCommandLetter || sym === null || sym < 32) && /^Key[A-Z]$/.test(code)) {
          const letter = code.charAt(3);
          sym = (event.shiftKey ? letter : letter.toLowerCase()).codePointAt(0) ?? null;
        }
        if (sym !== null) {
          const held = (p: string) => [...physical].some((c) => c.startsWith(p));
          const modifier = shortcutModifier();
          const shift: [number, string] = physical.has("ShiftRight")
            ? [0xffe2, "ShiftRight"]
            : [0xffe1, "ShiftLeft"];
          transport.sendKey(...modifier, true);
          if (event.shiftKey) transport.sendKey(...shift, true);
          transport.sendKey(sym, code, true);
          transport.sendKey(sym, code, false);
          if (event.shiftKey && !held("Shift")) transport.sendKey(...shift, false);
          if (!held(macGuest() ? "Meta" : "Control")) transport.sendKey(...modifier, false);
          event.preventDefault();
          event.stopImmediatePropagation();
          handled.add(code);
          return;
        }
      }
      if (mapping && event.key === "Meta") event.stopImmediatePropagation();
      const firstCodePoint = event.key.codePointAt(0);
      if (
        !event.metaKey &&
        !event.ctrlKey &&
        [...event.key].length === 1 &&
        firstCodePoint !== undefined &&
        firstCodePoint > 127
      ) {
        // Fullwidth punctuation may arrive without a composition session.
        // Sending it as an X11 keysym can silently drop it in X0tigervnc.
        event.preventDefault();
        event.stopImmediatePropagation();
        handled.add(code);
        commit(event.key);
      } else if (
        !event.cageNativeTextKey &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        event.key.length === 1 &&
        /[^a-zA-Z0-9 ]/.test(event.key)
      ) {
        // Let the host input method choose punctuation (e.g. ? -> ？).
        // The resulting input event carries the actual character to insert.
        event.stopImmediatePropagation();
      } else if (macGuest()) {
        // noVNC's host-Mac modifier conversion targets non-Mac guests.
        const sym: number | null = getKeysym(event);
        if (sym !== null) {
          transport.sendKey(sym, code, true);
          remote.set(code, sym);
        }
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    },
    true,
  );

  on(
    document,
    "keyup",
    (rawEvent) => {
      const event = rawEvent as KeyboardEvent;
      const code = getKeycode(event);
      // noVNC ignores releases for keys it never sent. Let keyup through so a
      // modifier pressed before composition can still be released normally.
      physical.delete(code);
      if (remote.has(code)) {
        const heldSym = remote.get(code);
        if (heldSym !== undefined) transport.sendKey(heldSym, code, false);
        remote.delete(code);
        event.stopImmediatePropagation();
        return;
      }
      if (handled.delete(code) || (focused() && mode() === "mac" && event.key === "Meta")) {
        event.stopImmediatePropagation();
      } else if (focused() && !composing && caretRect) {
        setTimeout(() => void syncCaret(), 35);
      }
    },
    true,
  );

  on(
    document,
    "paste",
    (rawEvent) => {
      const event = rawEvent as ClipboardEvent;
      if (!isActive() || (!focused() && event.target !== target)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      const files = transferFiles(event.clipboardData);
      const firstFile = files[0];
      if (files.length === 1 && firstFile && firstFile.type.startsWith("image/")) {
        const preparation = preparePaste?.();
        void receive(imagePayload(firstFile), preparation);
      } else if (files.length) {
        void receive({ files, kind: "paste" });
      } else if (event.clipboardData?.types.includes("text/plain")) {
        paste(event.clipboardData.getData("text/plain"));
      } else {
        say("剪贴板中没有可粘贴的图片或文本");
      }
    },
    true,
  );

  on(container, "dragover", (rawEvent) => {
    const event = rawEvent as DragEvent;
    if (!isActive() || !hasFiles(event.dataTransfer)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
  });

  on(container, "drop", (rawEvent) => {
    const event = rawEvent as DragEvent;
    if (!isActive() || !hasFiles(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    const targetSurface = surface?.() || container.querySelector("canvas") || container;
    const rect = targetSurface.getBoundingClientRect();
    void receive({
      files: transferFiles(event.dataTransfer),
      kind: "drop",
      x: Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)),
    });
  });

  return {
    copy,
    cancelCopy,
    receiveCopy,
    readAndPaste,
    paste,
    text: () => lastText,
    edit(action) {
      if (composing) return false;
      if (action === "copy") void copy();
      else if (action === "cut") void copy("x");
      else if (action === "paste") void readAndPaste();
      else if (action === "selectAll") chord("a");
      else if (action === "undo") chord("z");
      else if (action === "redo") chord("Z", true);
      else return false;
      return true;
    },
    focused,
    dispose() {
      if (composing && compositionSession) {
        queueComposition({ mode: "cancel", text: "", selectionStart: 0, selectionEnd: 0 });
      }
      disposed = true;
      deactivateNative();
      clearTimeout(copyTimer);
      clearTimeout(caretTimer);
      release();
      for (const remove of listeners) remove();
      transport.setKeyboardTarget(null);
      target.remove();
    },
  };
}
