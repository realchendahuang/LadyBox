import { RefreshCw } from "lucide-react";
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";
import RFB from "../../../.generated/novnc/core/rfb.js";
import { api } from "../../api";
import { runtimeSocketURL } from "../../client-context";
import { ToneButton, ToneGlass, ToneGlassBar } from "../../components/tone";
import { sendFiles } from "../../file-transfer";
import { type GuestKeysController, guestKeys } from "../../guest-keys";
import {
  type ClipboardContentPayload,
  prepareClipboardPaste,
  sendImage,
} from "../../image-transfer";
import { useReducedMotionActive } from "../../motion";
import {
  type DisplaySizeSync,
  displayGeometry,
  displaySizeSync,
  watchPixelRatio,
} from "../../remote-display";
import {
  installRemoteInput,
  type ReceiveCopyPayload,
  type RemoteInputController,
  type RemoteInputTransport,
} from "../../remote-input";
import { useWindowVisibility } from "../../window-visibility";

export interface RemoteViewHandle {
  focus: () => void;
  edit: (action: string) => boolean;
  copy: () => Promise<void> | undefined;
  receiveCopy: (value: ReceiveCopyPayload) => Promise<void> | undefined;
  paste: () => Promise<unknown> | undefined;
  pasteText: (text: string) => void;
  transfer: () => void;
  syncSize?: () => void;
}

export interface RemoteViewProps {
  visible: boolean;
  focused?: boolean;
  keyboard?: "mac" | "native";
  systemClipboard?: boolean;
  tabId?: string;
  copyScope?: string;
  onStatus: (text: string) => void;
  onFallback: (text: string, message: string) => void;
  zoom?: number | "auto";
  fixedResolution?: boolean;
  secureLoginMode?: boolean;
  resizeEndpoint?: string;
}

interface VncCredentialsResponse {
  password?: string;
  display_scale?: number;
  dynamic_scale?: boolean;
  pixel_wheel?: boolean;
  lock_standard_resolution?: boolean;
}

interface InputModeResponse {
  available?: boolean;
  context?: string;
}

interface DisplayResizeHandle {
  update: () => void;
  retry: () => void;
}

interface RFBExtended extends RFB {
  focus: () => void;
  disconnect: () => void;
  setContinuousUpdates: (enabled: boolean) => void;
  addEventListener: EventTarget["addEventListener"];
  cageWheelSink?: (wheel: unknown) => Promise<boolean>;
}

export const TAB_SWITCH_KEEPALIVE_MS = 2_500;
export const WINDOW_BACKGROUND_KEEPALIVE_MS = 15_000;
const RESUME_OVERLAY_GRACE_MS = 180;

function captureCanvasSnapshot(source: HTMLCanvasElement | null): HTMLCanvasElement | null {
  if (!source || source.width <= 0 || source.height <= 0) return null;
  try {
    const snapshot = source.ownerDocument.createElement("canvas");
    snapshot.width = source.width;
    snapshot.height = source.height;
    snapshot.className = source.className;
    snapshot.style.cssText = source.style.cssText;
    snapshot.setAttribute("aria-hidden", "true");
    const ctx = snapshot.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(source, 0, 0);
    return snapshot;
  } catch {
    return null;
  }
}

function releaseCanvasElement(canvas: HTMLCanvasElement | null): void {
  if (!canvas) return;
  canvas.remove();
  canvas.width = 0;
  canvas.height = 0;
}

/**
 * Resolves the canvas background fill for KasmVNC/noVNC without relying on `.dark` classes.
 * Reads container background -> root `--paper` token -> `[data-theme]` / OS color-scheme fallback.
 */
export function resolveRemoteCanvasBackground(
  container: HTMLElement,
  doc: Document = document,
): string {
  const resolvedBg = getComputedStyle(container).backgroundColor;
  if (resolvedBg && resolvedBg !== "rgba(0, 0, 0, 0)" && resolvedBg !== "transparent") {
    return resolvedBg;
  }
  const root = doc.documentElement;
  const computedRoot = getComputedStyle(root);
  const paper = computedRoot.getPropertyValue("--paper").trim();
  if (paper) return paper;
  const toneBg = computedRoot.getPropertyValue("--tone-bg").trim();
  if (toneBg) return toneBg;
  const theme = root.dataset.theme;
  const isDark =
    theme === "dark" ||
    (theme !== "light" &&
      typeof matchMedia === "function" &&
      matchMedia("(prefers-color-scheme: dark)").matches);
  return isDark ? "#111110" : "#f7f7f5";
}

export function normalizeRemoteApiPath(endpoint: string, fallback = "/browser/resize"): string {
  const trimmed = endpoint.trim();
  if (!trimmed) return fallback;
  if (trimmed === "/api") return "/";
  if (trimmed.startsWith("/api/")) return trimmed.slice(4);
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

/**
 * Interactive KasmVNC/noVNC viewport hosting the guest browser display,
 * synchronized resize observer, clipboard bridge, and IME composition input.
 */
export const RemoteView = forwardRef<RemoteViewHandle, RemoteViewProps>(function RemoteView(
  {
    visible,
    focused = true,
    keyboard = "mac",
    systemClipboard = true,
    tabId,
    copyScope = tabId,
    onStatus,
    onFallback,
    zoom = 1,
    fixedResolution,
    secureLoginMode = false,
    resizeEndpoint,
  },
  ref,
) {
  const windowVisible = useWindowVisibility();
  const reducedMotion = useReducedMotionActive();
  const lockResolution = Boolean(fixedResolution);
  const credentialsPath = secureLoginMode
    ? "/vnc-credentials?mode=secure-login"
    : "/vnc-credentials";
  const resolvedResizePath = normalizeRemoteApiPath(
    resizeEndpoint ?? (secureLoginMode ? "/browser/secure-login/resize" : "/browser/resize"),
  );
  const streamingActive = visible && windowVisible;
  const interactiveVisible = streamingActive && focused;
  const [sessionActive, setSessionActive] = useState(() => streamingActive);
  const [connection, setConnection] = useState<"connecting" | "connected" | "disconnected">(
    "connecting",
  );
  const [attempt, setAttempt] = useState(0);
  const [sizeError, setSizeError] = useState(false);
  const [hasResumeFrame, setHasResumeFrame] = useState(false);
  const [suppressConnectingOverlay, setSuppressConnectingOverlay] = useState(false);

  const box = useRef<HTMLDivElement>(null);
  const snapshotBox = useRef<HTMLDivElement>(null);
  const snapshotCanvas = useRef<HTMLCanvasElement | null>(null);
  const rfb = useRef<RFBExtended | null>(null);
  const streamingPaused = useRef(false);
  const input = useRef<RemoteInputController | null>(null);
  const current = useRef({
    visible: interactiveVisible,
    streaming: streamingActive,
    keyboard,
    systemClipboard,
    tabId,
    onStatus,
    onFallback,
    zoom,
  });
  const displayResize = useRef<DisplayResizeHandle | null>(null);
  current.current = {
    visible: interactiveVisible,
    streaming: streamingActive,
    keyboard,
    systemClipboard,
    tabId,
    onStatus,
    onFallback,
    zoom,
  };
  const failures = useRef(0);

  const clearResumeSnapshot = useCallback(() => {
    if (snapshotCanvas.current) {
      releaseCanvasElement(snapshotCanvas.current);
      snapshotCanvas.current = null;
    }
    setHasResumeFrame(false);
    setSuppressConnectingOverlay(false);
  }, []);

  useEffect(() => {
    return () => {
      if (snapshotCanvas.current) {
        releaseCanvasElement(snapshotCanvas.current);
        snapshotCanvas.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (streamingActive) {
      setSessionActive(true);
      return undefined;
    }
    if (!sessionActive || connection !== "connected") {
      setSessionActive(false);
      return undefined;
    }
    void reducedMotion;
    const delay = windowVisible ? TAB_SWITCH_KEEPALIVE_MS : WINDOW_BACKGROUND_KEEPALIVE_MS;
    const timer = setTimeout(() => {
      const liveCanvas = box.current?.querySelector("canvas") ?? null;
      const captured = captureCanvasSnapshot(liveCanvas);
      if (snapshotCanvas.current) {
        releaseCanvasElement(snapshotCanvas.current);
        snapshotCanvas.current = null;
      }
      if (captured && snapshotBox.current) {
        snapshotBox.current.replaceChildren(captured);
        snapshotCanvas.current = captured;
        setHasResumeFrame(true);
        setSuppressConnectingOverlay(!reducedMotion);
      } else {
        setHasResumeFrame(false);
        setSuppressConnectingOverlay(false);
      }
      setConnection("connecting");
      setSessionActive(false);
    }, delay);
    return () => clearTimeout(timer);
  }, [streamingActive, windowVisible, sessionActive, connection, reducedMotion]);

  useEffect(() => {
    if (connection !== "connected") return;
    if (!streamingActive) {
      if (!streamingPaused.current) {
        streamingPaused.current = true;
        rfb.current?.setContinuousUpdates?.(false);
      }
      return;
    }
    if (streamingPaused.current) {
      streamingPaused.current = false;
      rfb.current?.setContinuousUpdates?.(true);
      displayResize.current?.update();
    }
  }, [streamingActive, connection]);

  useEffect(() => {
    if (reducedMotion || connection !== "connecting" || !hasResumeFrame) {
      setSuppressConnectingOverlay(false);
      return undefined;
    }
    setSuppressConnectingOverlay(true);
    if (!streamingActive) {
      return undefined;
    }
    const timer = setTimeout(() => {
      setSuppressConnectingOverlay(false);
    }, RESUME_OVERLAY_GRACE_MS);
    return () => clearTimeout(timer);
  }, [connection, hasResumeFrame, streamingActive, reducedMotion]);

  useEffect(() => {
    void zoom;
    displayResize.current?.update();
  }, [zoom]);

  useEffect(() => {
    void copyScope;
    input.current?.cancelCopy();
  }, [copyScope]);

  useImperativeHandle(ref, () => ({
    focus: () => rfb.current?.focus(),
    edit: (action: string) => (input.current?.focused() ? input.current.edit(action) : false),
    copy: () => input.current?.copy(),
    receiveCopy: (value: ReceiveCopyPayload) => input.current?.receiveCopy(value),
    paste: () => input.current?.readAndPaste(),
    pasteText: (text: string) => input.current?.paste(text),
    transfer: () => onFallback(input.current?.text() || "", "可在此使用本机复制、粘贴。"),
    syncSize: () => displayResize.current?.retry(),
  }));

  useEffect(() => {
    void attempt;
    if (!sessionActive) return undefined;
    const container = box.current;
    if (!container) return undefined;
    let disposed = false;
    let client: RFBExtended | undefined;
    let resizeObserver: ResizeObserver | undefined;
    let unwatchDensity: (() => void) | undefined;
    let sizeSync: DisplaySizeSync | undefined;
    let keys: GuestKeysController | undefined;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;

    setConnection("connecting");
    setSizeError(false);

    const retry = () => {
      if (disposed) return;
      clearResumeSnapshot();
      setConnection("disconnected");
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(
        () => setAttempt((value) => value + 1),
        Math.min(1000 * 2 ** failures.current++, 5000),
      );
    };

    api<VncCredentialsResponse>(credentialsPath)
      .then(({ password, display_scale, dynamic_scale, pixel_wheel, lock_standard_resolution }) => {
        if (disposed) return;
        const standardResLocked = lockResolution || lock_standard_resolution === true;
        // Renders at the density of the screen showing it.
        let followScreen = !secureLoginMode && !standardResLocked && dynamic_scale === true;
        const options = {
          credentials: { password: password || "" },
          cageBrowserDisplay: true,
          // The Linux browser scrolls its page by the distance of a trackpad
          // gesture. A menu or a second pane declines it and gets wheel steps.
          // Secure Login Pod runs pure Firefox without CDP, so always use native RFB wheel.
          cageWheelSink:
            !secureLoginMode && pixel_wheel === true
              ? (wheel: unknown) =>
                  api<{ handled?: boolean }>("/browser/wheel", wheel).then(
                    (reply) => reply?.handled === true,
                  )
              : undefined,
        };
        client = new RFB(
          container,
          runtimeSocketURL("/vnc"),
          options as ConstructorParameters<typeof RFB>[2],
        ) as RFBExtended;
        rfb.current = client;
        streamingPaused.current = false;
        keys = guestKeys(client.sendKey.bind(client));
        client.sendKey = keys.sendKey;
        client.scaleViewport = true;
        client.resizeSession = false;
        client.background = resolveRemoteCanvasBackground(container);
        client.qualityLevel = 8;
        client.compressionLevel = 2;

        client.addEventListener("connect", () => {
          if (disposed || !client) return;
          failures.current = 0;
          clearResumeSnapshot();
          setConnection("connected");
          if (!current.current.streaming && !streamingPaused.current) {
            streamingPaused.current = true;
            client.setContinuousUpdates?.(false);
          }

          const resize = () => {
            if (disposed || !sizeSync || standardResLocked) return;
            sizeSync.update(
              displayGeometry(container.getBoundingClientRect(), {
                zoom: current.current.zoom,
                density: display_scale,
                pixelRatio: followScreen ? window.devicePixelRatio : undefined,
              }),
            );
          };

          if (!standardResLocked) {
            sizeSync = displaySizeSync(
              async (size) => {
                const reply = await api<{ scale?: number } | null>(resolvedResizePath, size);
                // The guest kept its own density: size the display for that one.
                if (size.scale !== undefined && reply?.scale !== size.scale && followScreen) {
                  followScreen = false;
                  resize();
                }
              },
              { onError: () => setSizeError(true), onSuccess: () => setSizeError(false) },
            );

            const retryResize = () => {
              resize();
              sizeSync?.retry();
            };

            displayResize.current = { update: resize, retry: retryResize };
            resizeObserver = new ResizeObserver(resize);
            resizeObserver.observe(container);
            unwatchDensity = watchPixelRatio(resize);
            retryResize();
          }

          const preparePaste = () => {
            const id = current.current.tabId || "";
            return prepareClipboardPaste("browser", id, {
              valid: () => !disposed && current.current.visible && current.current.tabId === id,
            });
          };

          const transport: RemoteInputTransport = {
            events: client,
            setKeyboardTarget: (target) => client?.cageSetKeyboardTarget(target),
            sendKey: (...key) => client?.sendKey(...key),
            focus: () => client?.focus(),
            pasteText: (text) => {
              if (!client) return Promise.resolve();
              if (secureLoginMode || current.current.systemClipboard) {
                return client.cagePasteText(text);
              }
              const prepared = preparePaste();
              return client
                .cageRunInput(() => prepared.send({ text }))
                .finally(() => prepared.dispose());
            },
            runKeyAction: (action) =>
              client ? client.cageRunInput(action) : Promise.resolve(undefined as never),
          };

          input.current = secureLoginMode
            ? installRemoteInput(transport, container, {
                systemClipboard: () => true,
                pasteContent: (content) => {
                  if (!client) return Promise.resolve();
                  const valid = () => !disposed && current.current.visible;
                  return client.cagePasteContent(
                    content,
                    async () => {
                      throw new Error("安全登录舱仅支持文本粘贴");
                    },
                    valid,
                  );
                },
                insertText: (text) => (client ? client.cagePasteText(text) : Promise.resolve()),
                insertComposition: null,
                caretRect: null,
                mode: () => current.current.keyboard,
                isActive: () => current.current.visible,
                onStatus: (text) => current.current.onStatus(text),
                onFallback: (text, message) => current.current.onFallback(text, message),
              })
            : installRemoteInput(transport, container, {
                systemClipboard: () => current.current.systemClipboard,
                copyText: (_sendCopy, valid, { id, context, key }) => {
                  if (current.current.systemClipboard !== false) return undefined;
                  if (!valid()) throw new Error("复制位置已切换，请重新复制");
                  return api(`/browser/${key === "x" ? "cut" : "copy"}`, { id, context });
                },
                setCopyContext: (context, valid) =>
                  client?.cageRunInput(async () => {
                    if (!valid()) return;
                    try {
                      await api("/browser/copy-context", { id: current.current.tabId, context });
                    } catch {
                      if (valid()) {
                        input.current?.cancelCopy();
                        current.current.onStatus(
                          "复制按钮同步暂未就绪，可使用复制快捷键或文本传递",
                        );
                      }
                      // A metadata failure must not cancel the user's queued click.
                    }
                  }),
                preparePaste,
                pasteContent: (content, prepared) => {
                  const id = current.current.tabId || "";
                  const valid = () =>
                    !disposed && current.current.visible && current.current.tabId === id;
                  if (!client) return Promise.resolve();
                  return client.cagePasteContent(
                    content,
                    (payload) => {
                      if (!valid()) throw new Error("输入目标已切换，请重新粘贴图片");
                      const typedPayload = payload as ClipboardContentPayload & {
                        files?: readonly File[];
                      };
                      return typedPayload.files || typedPayload.fileSelection
                        ? sendFiles(typedPayload, "browser", id, { valid })
                        : sendImage(typedPayload, "browser", id, { prepared });
                    },
                    valid,
                    !current.current.systemClipboard
                      ? (text) => prepared?.send({ text })
                      : undefined,
                  );
                },
                insertText: (text) => {
                  if (!client) return Promise.resolve();
                  const id = current.current.tabId;
                  return client.cageRunInput(() => {
                    if (disposed || !current.current.visible || current.current.tabId !== id) {
                      throw new Error("输入位置已切换，请重新输入");
                    }
                    return api("/browser/insert-text", { id, text });
                  });
                },
                insertComposition: (id, value) => {
                  if (!client) return Promise.resolve();
                  return client.cageRunInput(async () => {
                    if (
                      value.mode !== "cancel" &&
                      (disposed || !current.current.visible || current.current.tabId !== id)
                    ) {
                      throw new Error("输入位置已切换，请重新输入");
                    }
                    const result = await api<InputModeResponse>("/input", {
                      target: "browser",
                      id,
                      ...value,
                    });
                    if (value.mode !== "cancel" && !result.available) {
                      throw new Error("输入位置已失去焦点，请重新输入");
                    }
                    return result;
                  });
                },
                tabId: () => current.current.tabId || "",
                caretRect: async (session) => {
                  const id = current.current.tabId;
                  const value = await api<Record<string, unknown>>("/input", {
                    target: "browser",
                    id,
                    mode: "status",
                    session,
                  });
                  return !disposed && current.current.visible && current.current.tabId === id
                    ? value
                    : null;
                },
                mode: () => current.current.keyboard,
                isActive: () => current.current.visible,
                onStatus: (text) => current.current.onStatus(text),
                onFallback: (text, message) => current.current.onFallback(text, message),
              });
          if (current.current.visible && !document.activeElement?.closest(".chrome")) {
            client.focus();
          }
        });

        client.addEventListener("disconnect", () => {
          keys?.stop();
          if (disposed) return;
          input.current?.dispose();
          input.current = null;
          sizeSync?.dispose();
          resizeObserver?.disconnect();
          unwatchDensity?.();
          displayResize.current = null;
          retry();
        });
        client.addEventListener("securityfailure", () => {
          retry();
        });
      })
      .catch(() => {
        retry();
      });

    return () => {
      disposed = true;
      sizeSync?.dispose();
      displayResize.current = null;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      resizeObserver?.disconnect();
      unwatchDensity?.();
      input.current?.dispose();
      input.current = null;
      keys?.stop();
      client?.disconnect();
      rfb.current = null;
      streamingPaused.current = false;
    };
  }, [
    attempt,
    sessionActive,
    lockResolution,
    clearResumeSnapshot,
    credentialsPath,
    resolvedResizePath,
    secureLoginMode,
  ]);

  useEffect(() => {
    if (!visible || !sessionActive || connection !== "connected") return undefined;
    displayResize.current?.retry();
    const frameId = requestAnimationFrame(() => {
      displayResize.current?.retry();
    });
    return () => cancelAnimationFrame(frameId);
  }, [visible, sessionActive, connection]);

  useEffect(() => {
    if (focused && streamingActive && connection === "connected") {
      const timer = setTimeout(() => {
        if (!document.activeElement?.closest(".chrome")) rfb.current?.focus();
      }, 80);
      return () => clearTimeout(timer);
    }
    return undefined;
  }, [focused, streamingActive, connection]);

  return (
    <div
      data-secure-login={secureLoginMode ? "true" : undefined}
      className={`remote-view absolute inset-0 bg-[var(--tone-bg)] ${visible ? "" : "concealed pointer-events-none invisible -z-10"}`}
    >
      <div
        aria-hidden="true"
        className={`remote-canvas-snapshot pointer-events-none absolute inset-0 flex items-center justify-center ${
          hasResumeFrame && (connection !== "connected" || !sessionActive) ? "" : "hidden"
        }`}
        ref={snapshotBox}
      />
      <div
        className="remote-canvas flex h-full w-full items-center justify-center focus-visible:ring-2 focus-visible:ring-[var(--tone-control-accent)] focus-visible:outline-none focus-visible:ring-inset [&_.remote-text-input]:border-0 [&_.remote-text-input]:ring-0 [&_canvas:focus-visible]:ring-2 [&_canvas:focus-visible]:ring-[var(--tone-control-accent)] [&_canvas:focus-visible]:outline-none [&_canvas:focus-visible]:ring-inset"
        ref={box}
      />
      {sizeError && connection === "connected" && (
        <ToneGlassBar
          as="div"
          edge="bottom"
          className="remote-size-warning connection-banner absolute inset-x-0 top-0 z-tone-sticky flex items-center gap-2 px-3 py-1.5 text-xs"
          role="alert"
        >
          画面比例待同步
          <ToneButton
            type="button"
            variant="link"
            size="xs"
            onClick={() => displayResize.current?.retry()}
          >
            重试调整
          </ToneButton>
        </ToneGlassBar>
      )}
      {connection !== "connected" && (
        <div
          className={`view-overlay absolute inset-0 flex flex-col items-center justify-center text-[var(--tone-ink)] ${
            suppressConnectingOverlay
              ? "pointer-events-none opacity-0"
              : hasResumeFrame && connection === "connecting"
                ? "bg-[color-mix(in_srgb,var(--tone-bg)_72%,transparent)]"
                : "bg-[var(--tone-bg)]"
          } ${reducedMotion ? "" : "transition-opacity duration-150"}`}
        >
          {hasResumeFrame && connection === "connecting" ? (
            <ToneGlass
              tier="floating"
              rounded="lg"
              className="flex flex-col items-center justify-center px-5 py-4"
            >
              <RefreshCw
                size={18}
                strokeWidth={1.5}
                className={
                  windowVisible && !reducedMotion
                    ? "spin text-[var(--tone-ink-muted)]"
                    : "text-[var(--tone-ink-muted)]"
                }
              />
              <h3 className="mt-3 mb-1 text-[length:var(--tone-text-base)] font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)]">
                正在连接画面
              </h3>
            </ToneGlass>
          ) : (
            <div className="flex flex-col items-center justify-center">
              <RefreshCw
                size={18}
                strokeWidth={1.5}
                className={
                  connection === "connecting" && windowVisible && !reducedMotion
                    ? "spin text-[var(--tone-ink-muted)]"
                    : "text-[var(--tone-ink-muted)]"
                }
              />
              <h3 className="mt-3 mb-1 text-[length:var(--tone-text-base)] font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)]">
                {connection === "connecting" ? "正在连接画面" : "画面连接已断开"}
              </h3>
              {connection === "disconnected" && (
                <ToneButton
                  type="button"
                  variant="primary"
                  size="md"
                  className="mt-2 rounded-full"
                  onClick={() => setAttempt((value) => value + 1)}
                >
                  重新连接画面
                </ToneButton>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
});
