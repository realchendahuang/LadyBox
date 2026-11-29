import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import "@xterm/xterm/css/xterm.css";
import { RefreshCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Terminal } from "../../../.generated/xterm.mjs";
import { api, nativeAvailable, writeClipboard } from "../../api";
import { useAppearance } from "../../appearance";
import { systemCodeFont, terminalTheme } from "../../appearance-state";
import { runtimeSocketURL } from "../../client-context";
import { sendFiles, shellFilePaths } from "../../file-transfer";
import {
  type ClipboardContentPayload,
  hasFiles,
  imagePayload,
  readClipboardContent,
  sendImage,
  transferFiles,
} from "../../image-transfer";
import { isMac, terminalModifier } from "../../platform";
import { useWorkbenchStore } from "../../stores";
import { terminalClipboardText } from "../../terminal-clipboard";
import { claudeLoginLink, isClaudeLoginLink } from "../../terminal-login-link";
import {
  detectClaudeLoginURL,
  detectLocalPreviewURL,
  type LocalPreviewTarget,
} from "../../terminal-url-probe";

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

export interface TerminalBrowserTabResult {
  id?: string;
  kind?: string;
  url?: string;
  title?: string;
  incognito?: boolean;
}

export interface TerminalViewProps {
  session: TerminalSessionInfo;
  visible: boolean;
  focused?: boolean;
  onStatus: (text: string) => void;
  onControls?: (controls: TerminalControls | null) => void;
  onLoginTab?: (tab: unknown) => void;
  onOpenBrowserTab?: (tab: TerminalBrowserTabResult) => void;
  onLocalURL?: (target: LocalPreviewTarget) => void;
}

// Single combined regex: matches Claude OAuth links first (preserving full query/escaping fidelity),
// then any standard HTTP(S) URL up to whitespace/delimiters or terminal ESC (\x1b).
const TERMINAL_WEB_LINK_REGEX = new RegExp(
  `${claudeLoginLink.source}|(?:https?:\\/\\/[^\\s"'!*(){}|\\\\^<>\\x1b\`]*[^\\s"':,.!?{}|\\\\^~\\[\\]\`()<>\\x1b])`,
  "i",
);

type TerminalClipboardInput =
  | ClipboardContentPayload
  | Promise<ClipboardContentPayload>
  | { files: File[]; kind?: string };

/**
 * Interactive xterm.js terminal pane backed by WebSocket PTY streaming,
 * tmux session attachment, clipboard/image paste, and localhost/OAuth URL probing.
 */
export function TerminalView({
  session,
  visible,
  focused = true,
  onStatus,
  onControls,
  onLoginTab,
  onOpenBrowserTab,
  onLocalURL,
}: TerminalViewProps) {
  const { appearance, theme, variant } = useAppearance();
  const windowVisible = useWorkbenchStore((state) => state.windowVisible);
  const box = useRef<HTMLDivElement>(null);
  const instance = useRef<Terminal | null>(null);
  const fit = useRef<FitAddon | null>(null);
  const socket = useRef<WebSocket | null>(null);
  const reconnectNowRef = useRef<(() => void) | null>(null);
  const [connected, setConnected] = useState(false);
  const [preparing, setPreparing] = useState(Boolean(session.cli_session_id && !session.closed));
  const revealStartup = useRef<(() => void) | null>(null);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  const windowVisibleRef = useRef(windowVisible);
  windowVisibleRef.current = windowVisible;
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const appearanceRef = useRef({ appearance, theme, variant });
  appearanceRef.current = { appearance, theme, variant };
  const callbacksRef = useRef({ onStatus, onControls, onLoginTab, onOpenBrowserTab, onLocalURL });
  callbacksRef.current = { onStatus, onControls, onLoginTab, onOpenBrowserTab, onLocalURL };

  useEffect(() => {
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

    const openInIsolatedBrowser = async (uri: string) => {
      if (disposed) return;
      try {
        const tab = await api<TerminalBrowserTabResult>("/browser/new", { url: uri });
        if (!disposed) {
          callbacksRef.current.onOpenBrowserTab?.({
            ...(tab && typeof tab === "object" ? tab : {}),
            url: tab?.url || uri,
            incognito: Boolean(tab?.incognito),
          });
          callbacksRef.current.onStatus("已在隔离浏览器中打开链接");
        }
      } catch (error) {
        if (!disposed) {
          callbacksRef.current.onStatus(error instanceof Error ? error.message : String(error));
        }
      }
    };

    const activateTerminalLink = (event: unknown, uri: string) => {
      if (isClaudeLoginLink(uri)) return void activateLogin(event, uri);
      // Route all terminal HTTP(S) links strictly into the isolated guest browser
      // so clicked URLs never leak to the host browser outside the proxy boundary.
      if (/^https?:\/\//i.test(uri)) {
        void openInIsolatedBrowser(uri);
      }
    };

    const terminal = new Terminal({
      linkHandler: {
        activate: activateTerminalLink,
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
    terminal.loadAddon(
      new WebLinksAddon(activateTerminalLink, { urlRegex: TERMINAL_WEB_LINK_REGEX }),
    );
    terminal.open(host);
    instance.current = terminal;
    fit.current = fitter;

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
        const activeSocket = socket.current;
        if (activeSocket?.readyState === WebSocket.OPEN) {
          activeSocket.send(
            JSON.stringify({
              type: "resize",
              cols: terminal.cols,
              rows: terminal.rows,
            }),
          );
        }
      } catch {}
    };

    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let retryAttempt = 0;
    const streamDecoder = new TextDecoder();
    let scanBuffer = "";
    let lastLocalURL = "";
    let lastAutoLoginURL = "";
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

    const scanChunk = (decoded: string, fromHistory: boolean) => {
      if (!decoded) return;
      scanBuffer = (scanBuffer + decoded).slice(-8192);
      const local = detectLocalPreviewURL(scanBuffer);
      if (local && local.url !== lastLocalURL) {
        lastLocalURL = local.url;
        callbacksRef.current.onLocalURL?.(local);
      }
      // Support OAuth auto-split both for dedicated claude-login sessions and for
      // regular interactive terminals running `/login` (never re-trigger on history replay).
      if (!fromHistory) {
        const authURL = detectClaudeLoginURL(scanBuffer);
        if (authURL && authURL !== lastAutoLoginURL) {
          lastAutoLoginURL = authURL;
          void activateLogin(null, authURL);
        }
      }
    };

    const connectSocket = () => {
      if (disposed) return;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      const previous = socket.current;
      if (
        previous &&
        (previous.readyState === WebSocket.OPEN || previous.readyState === WebSocket.CONNECTING)
      ) {
        try {
          previous.close();
        } catch {}
      }
      const ws = new WebSocket(runtimeSocketURL(`/terminals/${session.id}/stream`));
      ws.binaryType = "arraybuffer";
      socket.current = ws;

      ws.onopen = () => {
        if (disposed || socket.current !== ws) return;
        retryAttempt = 0;
        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        setConnected(true);
        resize();
        if (startupVisible && visibleRef.current && focusedRef.current) terminal.focus();
      };

      ws.onmessage = (event) => {
        if (disposed || socket.current !== ws) return;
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
          const historyBytes = new Uint8Array(event.data as ArrayBuffer);
          const decodedHistory = new TextDecoder().decode(historyBytes);
          scanChunk(decodedHistory, true);
          terminal.write(historyBytes, () => {
            replayingHistory = false;
          });
        } else {
          const chunk = new Uint8Array(event.data as ArrayBuffer);
          terminal.write(chunk);
          scanChunk(streamDecoder.decode(chunk, { stream: true }), false);
        }
      };

      ws.onclose = () => {
        if (disposed || socket.current !== ws) return;
        setConnected(false);
        reveal();
        if (!sessionRef.current.closed && !reconnectTimer && windowVisibleRef.current) {
          const delay = Math.min(15_000, Math.round(1200 * 2 ** retryAttempt));
          retryAttempt = Math.min(retryAttempt + 1, 5);
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            if (!disposed && !sessionRef.current.closed && windowVisibleRef.current) {
              connectSocket();
            }
          }, delay);
        }
      };
    };

    reconnectNowRef.current = () => {
      if (disposed || sessionRef.current.closed) return;
      retryAttempt = 0;
      connectSocket();
    };
    connectSocket();

    const send = (data: string) => {
      const activeSocket = socket.current;
      if (disposed || !activeSocket || activeSocket.readyState !== WebSocket.OPEN) {
        throw new Error("终端已断开，请重新连接后重试");
      }
      activeSocket.send(JSON.stringify({ type: "input", data }));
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
          socket.current?.readyState !== WebSocket.OPEN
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
              socket.current?.readyState === WebSocket.OPEN,
          });
          text = shellFilePaths(result.paths);
        }
        if (typedValue.png) {
          const result = (await sendImage(typedValue, "terminal", session.id, {
            valid: () =>
              !disposed &&
              visibleRef.current &&
              focusedRef.current &&
              socket.current?.readyState === WebSocket.OPEN,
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
      reconnectNowRef.current = null;
      if (reconnectTimer) clearTimeout(reconnectTimer);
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
      socket.current?.close();
      socket.current = null;
      terminal.dispose();
      instance.current = null;
    };
  }, [session.id]);

  // Resume WebSocket connection automatically when the window becomes visible again.
  useEffect(() => {
    if (
      windowVisible &&
      !connected &&
      !session.closed &&
      (!socket.current || socket.current.readyState === WebSocket.CLOSED)
    ) {
      reconnectNowRef.current?.();
    }
  }, [windowVisible, connected, session.closed]);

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
              onClick={() => reconnectNowRef.current?.()}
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
