import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import "@xterm/xterm/css/xterm.css";
import { RefreshCw } from "lucide-react";
import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import RFB from "../.generated/novnc/core/rfb.js";
import { Terminal } from "../.generated/xterm.mjs";
import { api, nativeAvailable, writeClipboard } from "./api";
import { useAppearance } from "./appearance";
import { systemCodeFont, terminalTheme } from "./appearance-state";
import { runtimeSocketURL } from "./client-context";
import { sendFiles, shellFilePaths } from "./file-transfer";
import { type GuestKeysController, guestKeys } from "./guest-keys";
import {
  type ClipboardContentPayload,
  hasFiles,
  imagePayload,
  prepareClipboardPaste,
  readClipboardContent,
  sendImage,
  transferFiles,
} from "./image-transfer";
import { BTN_PRIMARY } from "./panel-ui";
import { isMac, terminalModifier } from "./platform";
import { installLocalCursorFallback } from "./remote-cursor";
import {
  type DisplaySizeSync,
  displayGeometry,
  displaySizeSync,
  watchPixelRatio,
} from "./remote-display";
import {
  installRemoteInput,
  type ReceiveCopyPayload,
  type RemoteInputController,
  type RemoteInputTransport,
} from "./remote-input";
import {
  SessionAccount,
  type SessionAccountRequestFn,
  type SessionAccountSession,
  type SessionAccountView,
} from "./session-account";
import { terminalClipboardText } from "./terminal-clipboard";
import { claudeLoginLink, isClaudeLoginLink } from "./terminal-login-link";
import { useWindowVisibility } from "./window-visibility";

export interface RemoteViewHandle {
  focus: () => void;
  edit: (action: string) => boolean;
  copy: () => Promise<void> | undefined;
  receiveCopy: (value: ReceiveCopyPayload) => Promise<void> | undefined;
  paste: () => Promise<unknown> | undefined;
  pasteText: (text: string) => void;
  transfer: () => void;
}

export interface RemoteViewProps {
  visible: boolean;
  focused?: boolean;
  keyboard?: "mac" | "native";
  guestPlatform?: string;
  systemClipboard?: boolean;
  tabId?: string;
  copyScope?: string;
  onStatus: (text: string) => void;
  onFallback: (text: string, message: string) => void;
  desktop?: boolean;
  zoom?: number | "auto";
}

interface VncCredentialsResponse {
  password?: string;
  display_scale?: number;
  dynamic_scale?: boolean;
  pixel_wheel?: boolean;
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
  addEventListener: EventTarget["addEventListener"];
  cageWheelSink?: (wheel: unknown) => Promise<boolean>;
}

const terminalAccountRequest: SessionAccountRequestFn = (path, options) =>
  api<SessionAccountView>(`/cli${path}`, options.body);

export const RemoteView = forwardRef<RemoteViewHandle, RemoteViewProps>(function RemoteView(
  {
    visible,
    focused = true,
    keyboard = "mac",
    guestPlatform = "linux",
    systemClipboard = true,
    tabId,
    copyScope = tabId,
    onStatus,
    onFallback,
    desktop = false,
    zoom = 1,
  },
  ref,
) {
  const windowVisible = useWindowVisibility();
  const screenVisible = visible && windowVisible;
  const box = useRef<HTMLDivElement>(null);
  const rfb = useRef<RFBExtended | null>(null);
  const input = useRef<RemoteInputController | null>(null);
  const current = useRef({
    visible: screenVisible && focused,
    keyboard,
    guestPlatform,
    systemClipboard,
    tabId,
    onStatus,
    onFallback,
    zoom,
  });
  const displayResize = useRef<DisplayResizeHandle | null>(null);
  current.current = {
    visible: screenVisible && focused,
    keyboard,
    guestPlatform,
    systemClipboard,
    tabId,
    onStatus,
    onFallback,
    zoom,
  };
  const failures = useRef(0);
  const [connection, setConnection] = useState<"connecting" | "connected" | "disconnected">(
    "connecting",
  );
  const [attempt, setAttempt] = useState(0);
  const [sizeError, setSizeError] = useState(false);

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
  }));

  useEffect(() => {
    void attempt;
    if (!screenVisible) return undefined;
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
      setConnection("disconnected");
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(
        () => setAttempt((value) => value + 1),
        Math.min(1000 * 2 ** failures.current++, 5000),
      );
    };

    const desktopPrefix = desktop ? "/claude-desktop" : "";
    api<VncCredentialsResponse>(`${desktopPrefix}/vnc-credentials`)
      .then(({ password, display_scale, dynamic_scale, pixel_wheel }) => {
        if (disposed) return;
        const activeGuestPlatform = current.current.guestPlatform;
        // Such a guest renders at the density of the screen showing it.
        let followScreen = dynamic_scale === true;
        const options = {
          credentials: { password: password || "" },
          cageBrowserDisplay: !desktop,
          cageCursorFallback: desktop && activeGuestPlatform === "windows",
          // The Linux browser scrolls its page by the distance of a trackpad
          // gesture. A menu or a second pane declines it and gets wheel steps.
          cageWheelSink:
            !desktop && pixel_wheel === true
              ? (wheel: unknown) =>
                  api<{ handled?: boolean }>("/browser/wheel", wheel).then(
                    (reply) => reply?.handled === true,
                  )
              : undefined,
        };
        client = new RFB(
          container,
          runtimeSocketURL(`${desktopPrefix}/vnc`),
          options as ConstructorParameters<typeof RFB>[2],
        ) as RFBExtended;
        rfb.current = client;
        if (!/^(windows|darwin|macos)/.test(activeGuestPlatform || "")) {
          // A Linux guest takes key events as sent; see guest-keys.ts. The
          // other systems arrive here as "macos" and "windows-11".
          keys = guestKeys(client.sendKey.bind(client));
          client.sendKey = keys.sendKey;
        }
        installLocalCursorFallback(
          client._cursor,
          !desktop && ["darwin", "macos"].includes(activeGuestPlatform),
        );
        client.scaleViewport = true;
        client.resizeSession = false;
        client.background = "#ffffff";
        client.qualityLevel = 8;
        client.compressionLevel = 2;

        client.addEventListener("connect", () => {
          if (disposed || !client) return;
          failures.current = 0;
          setConnection("connected");

          const resize = () => {
            if (disposed || !sizeSync) return;
            sizeSync.update(
              displayGeometry(container.getBoundingClientRect(), {
                desktop,
                zoom: current.current.zoom,
                density: display_scale,
                pixelRatio: followScreen ? window.devicePixelRatio : undefined,
              }),
            );
          };

          sizeSync = displaySizeSync(
            async (size) => {
              const reply = await api<{ scale?: number } | null>(
                desktop ? "/claude-desktop/resize" : "/browser/resize",
                size,
              );
              // The guest kept its own density: size the display for that one.
              if (size.scale !== undefined && reply?.scale !== size.scale && followScreen) {
                followScreen = false;
                resize();
              }
            },
            { onError: () => setSizeError(true), onSuccess: () => setSizeError(false) },
          );

          displayResize.current = { update: resize, retry: () => sizeSync?.retry() };
          resizeObserver = new ResizeObserver(resize);
          resizeObserver.observe(container);
          unwatchDensity = watchPixelRatio(resize);
          resize();

          const preparePaste = () => {
            const id = current.current.tabId || "";
            return prepareClipboardPaste(desktop ? "desktop" : "browser", id, {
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
              if (desktop || current.current.systemClipboard) return client.cagePasteText(text);
              const prepared = preparePaste();
              return client
                .cageRunInput(() => prepared.send({ text }))
                .finally(() => prepared.dispose());
            },
            runKeyAction: (action) =>
              client ? client.cageRunInput(action) : Promise.resolve(undefined as never),
          };

          input.current = installRemoteInput(transport, container, {
            guestPlatform: () => current.current.guestPlatform,
            systemClipboard: () => current.current.systemClipboard,
            copyText: !desktop
              ? (_sendCopy, valid, { id, context, key }) => {
                  if (current.current.systemClipboard !== false) return undefined;
                  if (!valid()) throw new Error("复制位置已切换，请重新复制");
                  return api(`/browser/${key === "x" ? "cut" : "copy"}`, { id, context });
                }
              : undefined,
            setCopyContext: desktop
              ? undefined
              : (context, valid) =>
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
                    ? sendFiles(typedPayload, desktop ? "desktop" : "browser", id, { valid })
                    : sendImage(typedPayload, desktop ? "desktop" : "browser", id, { prepared });
                },
                valid,
                !desktop && !current.current.systemClipboard
                  ? (text) => prepared?.send({ text })
                  : undefined,
              );
            },
            insertText: (text) => {
              if (!client) return Promise.resolve();
              if (desktop) {
                if (!window.cageSharedClipboardActive) return client.cagePasteText(text);
                return client.cageRunInput(async () => {
                  const valid = () => !disposed && current.current.visible;
                  const state = await api<InputModeResponse>("/input", {
                    target: "desktop",
                    id: "desktop",
                    mode: "status",
                  });
                  if (!state.available || !valid()) {
                    throw new Error("输入位置已失去焦点，请重新点击输入框");
                  }
                  const session = crypto.randomUUID().replaceAll("-", "");
                  const begun = await api<InputModeResponse>("/input", {
                    target: "desktop",
                    id: "desktop",
                    mode: "begin",
                    context: state.context,
                    session,
                    sequence: 0,
                  });
                  if (!begun.available || !valid()) {
                    throw new Error("输入位置已失去焦点，请重新点击输入框");
                  }
                  const result = await api<InputModeResponse>("/input", {
                    target: "desktop",
                    id: "desktop",
                    mode: "commit",
                    session,
                    sequence: 1,
                    text,
                  });
                  if (!result.available) {
                    throw new Error("文字输入未完成，请重新点击输入框");
                  }
                });
              }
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
                  (disposed ||
                    !current.current.visible ||
                    (desktop ? "desktop" : current.current.tabId) !== id)
                ) {
                  throw new Error("输入位置已切换，请重新输入");
                }
                const result = await api<InputModeResponse>("/input", {
                  target: desktop ? "desktop" : "browser",
                  id,
                  ...value,
                });
                if (value.mode !== "cancel" && !result.available) {
                  throw new Error("输入位置已失去焦点，请重新输入");
                }
                return result;
              });
            },
            tabId: () => (desktop ? "desktop" : current.current.tabId || ""),
            caretRect: async (session) => {
              const id = desktop ? "desktop" : current.current.tabId;
              const value = await api<Record<string, unknown>>("/input", {
                target: desktop ? "desktop" : "browser",
                id,
                mode: "status",
                session,
              });
              return !disposed &&
                current.current.visible &&
                (desktop ? "desktop" : current.current.tabId) === id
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
    };
  }, [attempt, screenVisible, desktop]);

  useEffect(() => {
    if (focused && screenVisible && connection === "connected") {
      const timer = setTimeout(() => {
        if (!document.activeElement?.closest(".chrome")) rfb.current?.focus();
      }, 80);
      return () => clearTimeout(timer);
    }
    return undefined;
  }, [focused, screenVisible, connection]);

  return (
    <div
      className={`remote-view absolute inset-0 ${visible ? "" : "concealed invisible pointer-events-none -z-10"}`}
    >
      <div className="remote-canvas h-full w-full flex items-center justify-center" ref={box} />
      {sizeError && connection === "connected" && (
        <div
          className="remote-size-warning connection-banner absolute top-0 inset-x-0 z-[2] flex items-center gap-2 px-3 py-1.5 bg-surface border-b border-line text-xs text-ink"
          role="alert"
        >
          画面尺寸未能同步，显示比例可能不准确。
          <button
            type="button"
            className="border-0 bg-transparent text-link text-xs p-0 cursor-[var(--control-cursor,default)] hover:underline"
            onClick={() => displayResize.current?.retry()}
          >
            重试调整
          </button>
        </div>
      )}
      {connection !== "connected" && (
        <div className="view-overlay absolute inset-0 flex flex-col items-center justify-center bg-paper text-ink">
          <RefreshCw
            size={16}
            className={connection === "connecting" ? "spin text-muted" : "text-muted"}
          />
          <h3 className="text-md font-semibold mt-3 mb-1">
            {connection === "connecting" ? "正在连接画面" : "画面连接已断开"}
          </h3>
          {connection === "disconnected" && (
            <button
              type="button"
              className={`${BTN_PRIMARY} mt-2`}
              onClick={() => setAttempt((value) => value + 1)}
            >
              重新连接画面
            </button>
          )}
        </div>
      )}
    </div>
  );
});

export interface TerminalSessionInfo {
  id: string;
  cli_session_id?: string;
  closed?: boolean;
  workspace_notice?: string;
  terminalKind?: string;
  kind?: string;
}

export interface TerminalControls {
  edit: (action: string) => boolean;
}

export interface TerminalViewProps {
  session: TerminalSessionInfo;
  visible: boolean;
  focused?: boolean;
  onStatus: (text: string) => void;
  onControls?: (controls: TerminalControls | null) => void;
  onAccountChanged?: (session: SessionAccountSession) => void;
  onLoginTab?: (tab: unknown) => void;
}

type TerminalClipboardInput =
  | ClipboardContentPayload
  | Promise<ClipboardContentPayload>
  | { files: File[]; kind?: string };

export function TerminalView({
  session,
  visible,
  focused = true,
  onStatus,
  onControls,
  onAccountChanged,
  onLoginTab,
}: TerminalViewProps) {
  const { appearance, theme, variant } = useAppearance();
  const box = useRef<HTMLDivElement>(null);
  const instance = useRef<Terminal | null>(null);
  const fit = useRef<FitAddon | null>(null);
  const socket = useRef<WebSocket | null>(null);
  const [connected, setConnected] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [preparing, setPreparing] = useState(Boolean(session.cli_session_id && !session.closed));
  const revealStartup = useRef<(() => void) | null>(null);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const appearanceRef = useRef({ appearance, theme, variant });
  appearanceRef.current = { appearance, theme, variant };
  const callbacksRef = useRef({ onStatus, onControls, onLoginTab });
  callbacksRef.current = { onStatus, onControls, onLoginTab };

  useEffect(() => {
    void attempt;
    const host = box.current;
    if (!host) return undefined;
    let disposed = false;
    let emittingPaste = false;
    let inputChain: Promise<unknown> = Promise.resolve();
    const activeSession = sessionRef.current;
    const {
      appearance: initialAppearance,
      theme: initialTheme,
      variant: initialVariant,
    } = appearanceRef.current;

    const enqueue = <T,>(action: () => Promise<T> | T): Promise<T> => {
      const result = inputChain.then(action);
      inputChain = result;
      const reset = () => {
        if (inputChain === result) inputChain = Promise.resolve();
      };
      result.then(reset, reset);
      return result;
    };

    const activateLogin = async (_event: unknown, uri: string) => {
      if (disposed || !visibleRef.current || !focusedRef.current || !isClaudeLoginLink(uri)) return;
      try {
        const tab = await api(`/terminals/${session.id}/login-link`, { url: uri });
        if (!disposed && visibleRef.current && focusedRef.current) {
          callbacksRef.current.onLoginTab?.(tab);
        }
      } catch (error) {
        if (!disposed) {
          callbacksRef.current.onStatus(error instanceof Error ? error.message : String(error));
        }
      }
    };

    const terminal = new Terminal({
      linkHandler: {
        activate(event, uri) {
          if (isClaudeLoginLink(uri)) return void activateLogin(event, uri);
          // Keep xterm's user confirmation for other explicit HTTP(S) links.
          if (window.confirm(`打开此终端链接？\n${uri}`)) {
            window.open(uri, "_blank", "noopener,noreferrer");
          }
        },
      },
      fontFamily: initialTheme.fonts.code || systemCodeFont,
      fontSize: initialAppearance.codeFontSize,
      lineHeight: 1.25,
      cursorBlink: true,
      macOptionClickForcesSelection: true,
      minimumContrastRatio: 4.5,
      scrollback: 6000,
      theme: terminalTheme(initialTheme, initialVariant),
    });

    const fitter = new FitAddon();
    terminal.loadAddon(fitter);
    terminal.loadAddon(new WebLinksAddon(activateLogin, { urlRegex: claudeLoginLink }));
    terminal.open(host);
    instance.current = terminal;
    fit.current = fitter;

    const ws = new WebSocket(runtimeSocketURL(`/terminals/${session.id}/stream`));
    ws.binaryType = "arraybuffer";
    socket.current = ws;

    let startupPending = Boolean(activeSession.cli_session_id && !activeSession.closed);
    let startupVisible = !startupPending;
    setPreparing(startupPending);

    // A stalled launch or login prompt must remain accessible. The output is
    // retained in xterm throughout preparation, including on reconnect.
    let startupTimer: ReturnType<typeof setTimeout> | null = null;
    const reveal = () => {
      if (disposed || startupVisible) return;
      startupVisible = true;
      if (startupTimer) clearTimeout(startupTimer);
      setPreparing(false);
      if (visibleRef.current && focusedRef.current) terminal.focus();
    };
    revealStartup.current = reveal;
    if (startupPending) {
      startupTimer = setTimeout(reveal, 8000);
    }

    const painted = () => {
      if (disposed || startupPending || startupVisible) return;
      const buffer = terminal.buffer.active;
      const screen = Array.from(
        { length: terminal.rows },
        (_, row) => buffer.getLine(buffer.viewportY + row)?.translateToString(true) || "",
      )
        .join("")
        .replace(/\s/g, "");
      // Channel registration can precede the TUI's final repaint. Reveal only
      // after the confirmation has left the visible screen.
      if (!screen.includes("WARNING:Loadingdevelopmentchannels")) reveal();
    };
    const startupRender = terminal.onRender(painted);

    const resize = () => {
      if (!visibleRef.current) return;
      try {
        fitter.fit();
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              type: "resize",
              cols: terminal.cols,
              rows: terminal.rows,
            }),
          );
        }
      } catch {}
    };

    ws.onopen = () => {
      setConnected(true);
      resize();
      if (startupVisible && visibleRef.current && focusedRef.current) terminal.focus();
    };

    let historyFrame = false;
    let replayingHistory = false;
    const clipboardHandler = terminal.parser.registerOscHandler(52, async (data) => {
      if (
        disposed ||
        replayingHistory ||
        !visibleRef.current ||
        !focusedRef.current ||
        !box.current?.contains(document.activeElement)
      ) {
        return true;
      }
      const text = terminalClipboardText(data);
      if (text === undefined) return true;
      try {
        await writeClipboard(text);
        if (!disposed) callbacksRef.current.onStatus("已复制终端选中文本");
      } catch {
        if (!disposed) callbacksRef.current.onStatus("无法写入本机剪贴板");
      }
      return true;
    });

    ws.onmessage = (event) => {
      if (typeof event.data === "string") {
        let state: { type?: string; pending?: boolean };
        try {
          state = JSON.parse(event.data) as { type?: string; pending?: boolean };
        } catch {
          return;
        }
        if (state.type === "cli-startup") {
          startupPending = Boolean(state.pending);
          terminal.refresh(0, terminal.rows - 1);
        }
        if (state.type === "history") historyFrame = true;
        return;
      }
      if (historyFrame) {
        historyFrame = false;
        replayingHistory = true;
        terminal.write(new Uint8Array(event.data as ArrayBuffer), () => {
          replayingHistory = false;
        });
      } else {
        terminal.write(new Uint8Array(event.data as ArrayBuffer));
      }
    };

    ws.onclose = () => {
      setConnected(false);
      reveal();
    };

    const send = (data: string) => {
      if (disposed || ws.readyState !== WebSocket.OPEN) {
        throw new Error("终端已断开，请重新连接后重试");
      }
      ws.send(JSON.stringify({ type: "input", data }));
    };

    terminal.onData((data) => {
      if (emittingPaste) send(data);
      else void enqueue(() => send(data)).catch(() => {});
    });

    const receive = (content: TerminalClipboardInput) => {
      // Attach rejection immediately, even while another image is in flight.
      const ready = Promise.resolve(content).then(
        (value) => ({ value, error: undefined as unknown }),
        (error: unknown) => ({ value: undefined, error }),
      );
      callbacksRef.current.onStatus("正在传递剪贴板内容…");
      void enqueue(async () => {
        const { value, error } = await ready;
        if (error) throw error;
        if (
          disposed ||
          !visibleRef.current ||
          !focusedRef.current ||
          ws.readyState !== WebSocket.OPEN
        ) {
          throw new Error("终端已切换或断开，请重新粘贴");
        }
        const typedValue = (value || {}) as ClipboardContentPayload & { files?: File[] };
        let text = typedValue.text || "";
        if (typedValue.files || typedValue.fileSelection) {
          const result = await sendFiles(typedValue, "terminal", session.id, {
            valid: () =>
              !disposed &&
              visibleRef.current &&
              focusedRef.current &&
              ws.readyState === WebSocket.OPEN,
          });
          text = shellFilePaths(result.paths);
        }
        if (typedValue.png) {
          const result = (await sendImage(typedValue, "terminal", session.id, {
            valid: () =>
              !disposed &&
              visibleRef.current &&
              focusedRef.current &&
              ws.readyState === WebSocket.OPEN,
          })) as { path: string };
          text = shellFilePaths([result.path]);
        }
        if (disposed || !visibleRef.current || !focusedRef.current) {
          throw new Error("终端已切换，请回到原终端重新粘贴");
        }
        // Honor xterm's bracketed-paste mode without enqueuing behind this job.
        emittingPaste = true;
        try {
          terminal.paste(text);
        } finally {
          emittingPaste = false;
        }
        callbacksRef.current.onStatus(
          typedValue.png || typedValue.files || typedValue.fileSelection
            ? "附件已保存到 Lady Box，路径已插入终端"
            : "已粘贴",
        );
      }).catch((error: unknown) => {
        if (!disposed) {
          callbacksRef.current.onStatus(error instanceof Error ? error.message : String(error));
        }
      });
    };

    const onPaste = (event: ClipboardEvent) => {
      if (!visibleRef.current || !focusedRef.current) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      const files = transferFiles(event.clipboardData);
      if (files.length === 1 && files[0]?.type.startsWith("image/")) {
        receive(imagePayload(files[0]));
      } else if (files.length) {
        receive({ files });
      } else if (event.clipboardData?.types.includes("text/plain")) {
        receive({ text: event.clipboardData.getData("text/plain") });
      }
    };

    const onDragOver = (event: DragEvent) => {
      if (!visibleRef.current || !hasFiles(event.dataTransfer)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    };

    const onDrop = (event: DragEvent) => {
      if (!visibleRef.current || !hasFiles(event.dataTransfer)) return;
      event.preventDefault();
      event.stopPropagation();
      receive({ files: transferFiles(event.dataTransfer), kind: "drop" });
      terminal.focus();
    };

    host.addEventListener("paste", onPaste, true);
    host.addEventListener("dragover", onDragOver);
    host.addEventListener("drop", onDrop);

    const copySelection = () => {
      const text = terminal.getSelection();
      if (!text) {
        // Claude owns its TUI selection while mouse reporting is enabled. CSI-u
        // preserves Ctrl+Shift+C, which cannot be represented as plain Ctrl+C.
        if (terminal.modes.mouseTrackingMode !== "none") {
          void enqueue(() => send("\x1b[99;6u")).catch(() => {});
        }
        callbacksRef.current.onStatus(
          terminal.modes.mouseTrackingMode === "none"
            ? "请先拖选要复制的终端文字"
            : `当前程序接管了鼠标。请按住 ${isMac ? "Option" : "Shift"} 拖选文字，再复制。`,
        );
        return;
      }
      void writeClipboard(text)
        .then(() => callbacksRef.current.onStatus("已复制终端选中文本"))
        .catch(() => callbacksRef.current.onStatus("无法写入本机剪贴板"));
    };

    const onCopy = (event: ClipboardEvent) => {
      if (!visibleRef.current || !focusedRef.current) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      const text = terminal.getSelection();
      if (text) event.clipboardData?.setData("text/plain", text);
      copySelection();
    };

    host.addEventListener("copy", onCopy, true);

    callbacksRef.current.onControls?.({
      edit(action: string) {
        if (!box.current?.contains(document.activeElement)) return false;
        if (action === "copy") {
          copySelection();
          return true;
        }
        if (action === "paste") {
          receive(readClipboardContent());
          return true;
        }
        if (action === "selectAll") {
          terminal.selectAll();
          return true;
        }
        return false;
      },
    });

    terminal.attachCustomKeyEventHandler((event) => {
      if (
        event.key === "Enter" &&
        event.shiftKey &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.isComposing &&
        event.keyCode !== 229
      ) {
        event.preventDefault();
        if (event.type === "keydown") {
          // Bracketed insertion adds a line inside shell/CLI editors. Programs
          // without paste mode receive the distinct CSI-u Shift+Enter key.
          void enqueue(() =>
            send(terminal.modes.bracketedPasteMode ? "\x1b[200~\n\x1b[201~" : "\x1b[13;2u"),
          ).catch(() => {});
        }
        return false;
      }
      if (event.type !== "keydown") return true;
      const latestSession = sessionRef.current;
      const claudeImagePaste =
        ((latestSession.terminalKind || latestSession.kind) === "claude" ||
          Boolean(latestSession.cli_session_id)) &&
        event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === "v";
      if (claudeImagePaste && nativeAvailable()) {
        event.preventDefault();
        receive(readClipboardContent());
        return false;
      }
      if (!terminalModifier(event)) return true;
      const key = event.key.toLowerCase();
      if (key === "c") {
        event.preventDefault();
        copySelection();
        return false;
      }
      if (key === "v") {
        if (!nativeAvailable()) return true;
        event.preventDefault();
        receive(readClipboardContent());
        return false;
      }
      if (key === "a") {
        event.preventDefault();
        terminal.selectAll();
        return false;
      }
      if (["+", "=", "-"].includes(key)) {
        event.preventDefault();
        const currentFontSize =
          terminal.options.fontSize ?? appearanceRef.current.appearance.codeFontSize;
        terminal.options.fontSize = Math.max(
          10,
          Math.min(26, currentFontSize + (key === "-" ? -1 : 1)),
        );
        resize();
        return false;
      }
      return !terminalModifier(event);
    });

    const observer = new ResizeObserver(resize);
    observer.observe(host);
    resize();

    return () => {
      disposed = true;
      if (startupTimer) clearTimeout(startupTimer);
      revealStartup.current = null;
      startupRender.dispose();
      clipboardHandler.dispose();
      host.removeEventListener("paste", onPaste, true);
      host.removeEventListener("copy", onCopy, true);
      host.removeEventListener("dragover", onDragOver);
      host.removeEventListener("drop", onDrop);
      callbacksRef.current.onControls?.(null);
      observer.disconnect();
      ws.close();
      terminal.dispose();
      instance.current = null;
    };
  }, [session.id, attempt]);

  useEffect(() => {
    if (visible) {
      fit.current?.fit();
      if (focused && !preparing) instance.current?.focus();
      const ws = socket.current;
      const terminal = instance.current;
      if (ws?.readyState === WebSocket.OPEN && terminal) {
        ws.send(JSON.stringify({ type: "resize", cols: terminal.cols, rows: terminal.rows }));
      }
    }
  }, [visible, focused, preparing]);

  useEffect(() => {
    if (!instance.current) return;
    instance.current.options.theme = terminalTheme(theme, variant);
    instance.current.options.fontFamily = theme.fonts.code || systemCodeFont;
    instance.current.options.fontSize = appearance.codeFontSize;
    if (visibleRef.current) fit.current?.fit();
  }, [theme, variant, appearance.codeFontSize]);

  return (
    <div
      className={`terminal-view absolute inset-0 px-2.5 py-2 flex flex-col ${visible ? "" : "concealed invisible pointer-events-none -z-10"}`}
    >
      {session.workspace_notice && (
        <p
          className="connection-banner flex items-center gap-2 px-3 py-1.5 bg-surface border-b border-line text-xs text-ink"
          role="status"
        >
          {session.workspace_notice}
        </p>
      )}
      {visible && session.cli_session_id && (
        <SessionAccount
          id={session.cli_session_id}
          request={terminalAccountRequest}
          compact
          onChanged={onAccountChanged}
        />
      )}
      <div
        className={`terminal-host flex-1 min-h-0 w-full ${preparing ? "terminal-preparing invisible" : ""}`}
        ref={box}
        aria-hidden={preparing || undefined}
      />
      {preparing && (
        <div
          className="terminal-startup absolute inset-0 flex flex-col items-center justify-center gap-2 text-muted text-sm"
          role="status"
        >
          <span>正在准备 Claude 会话…</span>
          <button
            type="button"
            className="border-0 bg-transparent text-link text-xs cursor-[var(--control-cursor,default)] hover:underline"
            onClick={() => revealStartup.current?.()}
          >
            显示启动过程
          </button>
        </div>
      )}
      {!connected && (
        <div className="terminal-note absolute right-3 bottom-2.5 flex items-center gap-2 text-ink text-xs">
          {session.closed ? "终端会话已结束" : "正在连接终端…"}
          {!session.closed && (
            <button
              type="button"
              className="inline-flex items-center gap-1 bg-transparent border-0 text-link p-0 min-h-5 text-xs cursor-[var(--control-cursor,default)] hover:underline"
              onClick={() => setAttempt((value) => value + 1)}
            >
              <RefreshCw size={13} />
              重新连接
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export { Modal } from "./modal";
