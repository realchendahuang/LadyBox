import { ArrowLeft, Maximize, ZoomIn } from "lucide-react";
import {
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { api } from "./api";
import { BTN_BASE } from "./panel-ui";

// DOM physical codes and the matching ANSI key codes expected by the Apple VM keyboard.
const keys: Record<string, number> = {
  KeyA: 0,
  KeyS: 1,
  KeyD: 2,
  KeyF: 3,
  KeyH: 4,
  KeyG: 5,
  KeyZ: 6,
  KeyX: 7,
  KeyC: 8,
  KeyV: 9,
  KeyB: 11,
  KeyQ: 12,
  KeyW: 13,
  KeyE: 14,
  KeyR: 15,
  KeyY: 16,
  KeyT: 17,
  Digit1: 18,
  Digit2: 19,
  Digit3: 20,
  Digit4: 21,
  Digit6: 22,
  Digit5: 23,
  Equal: 24,
  Digit9: 25,
  Digit7: 26,
  Minus: 27,
  Digit8: 28,
  Digit0: 29,
  BracketRight: 30,
  KeyO: 31,
  KeyU: 32,
  BracketLeft: 33,
  KeyI: 34,
  KeyP: 35,
  Enter: 36,
  KeyL: 37,
  KeyJ: 38,
  Quote: 39,
  KeyK: 40,
  Semicolon: 41,
  Backslash: 42,
  Comma: 43,
  Slash: 44,
  KeyN: 45,
  KeyM: 46,
  Period: 47,
  Tab: 48,
  Space: 49,
  Backquote: 50,
  Backspace: 51,
  Escape: 53,
};

const charKeys: Record<string, readonly [number, boolean]> = {};
for (const [name, code] of Object.entries(keys)) {
  if (name.startsWith("Key")) {
    charKeys[name.slice(-1).toLowerCase()] = [code, false];
    charKeys[name.slice(-1)] = [code, true];
  }
  if (name.startsWith("Digit")) charKeys[name.slice(-1)] = [code, false];
}
const shiftPairs: Record<string, string> = {
  Digit1: "1!",
  Digit2: "2@",
  Digit3: "3#",
  Digit4: "4$",
  Digit5: "5%",
  Digit6: "6^",
  Digit7: "7&",
  Digit8: "8*",
  Digit9: "9(",
  Digit0: "0)",
  Minus: "-_",
  Equal: "=+",
  BracketLeft: "[{",
  BracketRight: "]}",
  Backslash: "\\|",
  Semicolon: ";:",
  Quote: "'\"",
  Comma: ",<",
  Period: ".>",
  Slash: "/?",
  Backquote: "`~",
  Space: " ",
};
for (const [code, pair] of Object.entries(shiftPairs)) {
  const keyCode = keys[code];
  if (keyCode !== undefined) {
    [...pair].forEach((ch, i) => {
      charKeys[ch] = [keyCode, i === 1];
    });
  }
}

const setupKeys: Record<string, number> = {
  ArrowLeft: 123,
  ArrowRight: 124,
  ArrowDown: 125,
  ArrowUp: 126,
  PageUp: 116,
  PageDown: 121,
};

// Apple receives logical view coordinates; Retina PNGs may have more pixels.
const guestWidth = 1024;
const guestHeight = 640;

interface MacOSLoginResponse {
  session?: string;
  recovery?: string;
  error?: string;
  administrator?: string;
  closed?: boolean;
  image?: string;
  mime?: string;
  geometry?: string;
  region?: [number, number, number, number];
  password?: string;
}

interface FrameTarget {
  geometry: string;
  region: [number, number, number, number];
}

interface SessionLease {
  session: string;
}

interface DragState {
  id: number;
  x: number;
  y: number;
  left: number;
  top: number;
}

export interface MacOSLoginProps {
  disabled?: boolean;
  initialSetup?: boolean;
  installRecovery?: boolean;
  maintenance?: string;
  label?: string;
  setupActions?: ReactNode;
  setupHint?: string;
  setupStatus?: string;
  setupError?: boolean;
  autoOpen?: boolean;
  managedCredential?: boolean;
  onSessionClosed?: () => void;
  onSettings?: () => void;
}

const TOOL_BTN_CLASS =
  "inline-flex items-center justify-center gap-[5px] min-h-[28px] m-0 px-2.5 py-1 text-white/90 text-sm leading-[1.2] whitespace-nowrap bg-white/[0.08] border border-white/[0.12] rounded-pill cursor-[var(--control-cursor,default)] hover:enabled:bg-white/[0.18] hover:enabled:text-white aria-[pressed=true]:bg-white/[0.18] aria-[pressed=true]:text-white disabled:opacity-45 disabled:cursor-default focus-visible:outline-2 focus-visible:outline-[#5686fe] focus-visible:outline-offset-[-2px] [&.primary]:bg-[#5686fe] [&.primary]:border-transparent [&.primary]:text-white [&.primary]:hover:enabled:bg-[#679efe] [&.primary]:disabled:opacity-100 [&.primary]:disabled:bg-[rgba(86,134,254,0.24)] [&.primary]:disabled:border-[rgba(86,134,254,0.34)] [&.primary]:disabled:text-white/72";

function closeSession(session: string, endpoint: string, maintenance: string): void {
  if (session) {
    api(endpoint, { action: "close", session, ...(maintenance ? { maintenance } : {}) }).catch(
      () => {},
    );
  }
}

export function MacOSLogin({
  disabled,
  initialSetup = false,
  installRecovery = false,
  maintenance = "",
  label,
  setupActions,
  setupHint,
  setupStatus,
  setupError,
  autoOpen = false,
  managedCredential = false,
  onSessionClosed,
  onSettings,
}: MacOSLoginProps) {
  const endpoint = installRecovery
    ? "/macos/install-recovery"
    : initialSetup
      ? "/macos/first-setup"
      : maintenance
        ? "/macos/maintenance"
        : "/macos/login";
  const scope = maintenance ? { maintenance } : {};
  const [opened, setOpened] = useState(false);
  const [opening, setOpening] = useState(false);
  const [session, setSession] = useState("");
  const [frame, setFrame] = useState("");
  const [message, setMessage] = useState("");
  const [frameError, setFrameError] = useState("");
  const [recovery, setRecovery] = useState("");
  const [administrator, setAdministrator] = useState("");
  const [frameTarget, setFrameTarget] = useState<FrameTarget | null>(null);
  const [authorizationPassword, setAuthorizationPassword] = useState("");
  const [zoomed, setZoomed] = useState(!initialSetup && !maintenance);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [aspect, setAspect] = useState(guestWidth / guestHeight);

  const lease = useRef<SessionLease | null>(null);
  const chain = useRef(Promise.resolve());
  const stage = useRef<HTMLDivElement>(null);
  const keyboard = useRef<HTMLInputElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const drag = useRef<DragState | null>(null);
  const dragged = useRef(false);
  const autoOpened = useRef(false);
  const shown = useRef<FrameTarget>({
    region: [0, 0, guestWidth, guestHeight],
    geometry: "",
  });

  const onSessionClosedRef = useRef(onSessionClosed);
  onSessionClosedRef.current = onSessionClosed;
  const endRef = useRef<(show?: string) => void>(() => {});
  const enqueueRef = useRef<(action: string, data: Record<string, unknown>) => void>(() => {});

  const fitWidth = Math.min(size.width, size.height * aspect);
  // Keep a 320 x 200 logical region around the account controls visible.
  const imageWidth = !zoomed
    ? fitWidth
    : initialSetup || maintenance
      ? fitWidth * 2
      : Math.min((size.width * guestWidth) / 320, (size.height * aspect * guestHeight) / 200);
  const imageHeight = imageWidth / aspect;
  const visibleMessage = message || frameError;

  function end(show = "") {
    if (!lease.current) return;
    const old = lease.current;
    lease.current = null;
    closeSession(old.session, endpoint, maintenance);
    setOpened(false);
    setSession("");
    setFrame("");
    setFrameTarget(null);
    shown.current = { region: [0, 0, guestWidth, guestHeight], geometry: "" };
    setAuthorizationPassword("");
    setMessage(show);
    setFrameError("");
  }
  endRef.current = end;

  async function open() {
    if (lease.current) return;
    const next: SessionLease = { session: "" };
    lease.current = next;
    chain.current = Promise.resolve();
    setMessage("");
    setFrameError("");
    setRecovery("");
    setZoomed(!initialSetup && !maintenance);
    setOpening(true);
    try {
      const r = await api<MacOSLoginResponse>(endpoint, { action: "open", ...scope });
      if (lease.current !== next) {
        if (r.session) closeSession(r.session, endpoint, maintenance);
        return;
      }
      if (!r.session) {
        setRecovery(r.recovery || "");
        throw new Error(r.error || "暂时无法打开客机登录界面");
      }
      setAdministrator(r.administrator || "");
      next.session = r.session;
      setSession(r.session);
      setOpened(true);
    } catch (e) {
      if (lease.current === next) end(e instanceof Error ? e.message : String(e));
    } finally {
      setOpening(false);
    }
  }

  useEffect(() => {
    if (autoOpen && !disabled && !autoOpened.current) {
      autoOpened.current = true;
      void open();
    }
  });

  useEffect(() => {
    if (!authorizationPassword) return undefined;
    const timer = setTimeout(() => setAuthorizationPassword(""), 30000);
    return () => clearTimeout(timer);
  }, [authorizationPassword]);

  useEffect(() => {
    return () => {
      if (lease.current) {
        closeSession(lease.current.session, endpoint, maintenance);
        lease.current = null;
      }
    };
  }, [endpoint, maintenance]);

  useLayoutEffect(() => {
    if (!opened || !stage.current) return undefined;
    const control = stage.current;
    const app = document.getElementById("root");
    const wasInert = app?.inert;
    const overflow = document.body.style.overflow;
    if (app) app.inert = true;
    document.body.style.overflow = "hidden";
    const trigger = opener.current;
    keyboard.current?.focus({ preventScroll: true });
    const dismiss = () => endRef.current();
    document.addEventListener("cage-close-modal", dismiss);

    function measure() {
      const { width, height } = control.getBoundingClientRect();
      setSize((old) => (old.width === width && old.height === height ? old : { width, height }));
    }
    measure();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    observer?.observe(control);
    return () => {
      observer?.disconnect();
      document.removeEventListener("cage-close-modal", dismiss);
      document.body.style.overflow = overflow;
      if (app) app.inert = Boolean(wasInert);
      if (trigger?.isConnected) trigger.focus({ preventScroll: true });
    };
  }, [opened]);

  // The account choices and password field sit near the bottom of loginwindow.
  useLayoutEffect(() => {
    if (!opened || !stage.current) return;
    stage.current.scrollLeft = zoomed ? Math.max(0, (imageWidth - size.width) / 2) : 0;
    stage.current.scrollTop = zoomed
      ? Math.max(0, imageHeight * (maintenance ? 0.5 : 0.85) - size.height * 0.5)
      : 0;
  }, [opened, zoomed, imageWidth, imageHeight, size.width, size.height, maintenance]);

  useEffect(() => {
    if (!session) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let alive = true;
    const poll = async () => {
      try {
        const r = await api<MacOSLoginResponse>(endpoint, {
          action: "frame",
          session,
          ...(maintenance ? { maintenance } : {}),
        });
        if (!alive || lease.current?.session !== session) return;
        if (r.closed) {
          setRecovery(r.recovery || "");
          endRef.current(r.error || "");
          onSessionClosedRef.current?.();
          return;
        }
        if (r.image) {
          if (
            maintenance &&
            (!r.geometry ||
              !Array.isArray(r.region) ||
              r.region.length !== 4 ||
              !r.region.every(Number.isInteger))
          ) {
            throw new Error("客机维护画面缺少窗口定位，请更新组件后重试");
          }
          setFrameTarget(
            maintenance && r.geometry && r.region
              ? { geometry: r.geometry, region: r.region }
              : null,
          );
          setFrame(
            `data:${r.mime === "image/jpeg" ? "image/jpeg" : "image/png"};base64,${r.image}`,
          );
          setFrameError("");
        }
        if (r.error) setFrameError(r.error);
        timer = setTimeout(poll, 550);
      } catch (e) {
        if (alive && lease.current?.session === session) {
          endRef.current(e instanceof Error ? e.message : String(e));
        }
      }
    };
    void poll();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [session, endpoint, maintenance]);

  function enqueue(action: string, data: Record<string, unknown>) {
    const owner = lease.current;
    if (!owner?.session) return;
    const geometry = shown.current.geometry;
    if (maintenance && !geometry) {
      setMessage("请等待授权窗口画面后再操作");
      return;
    }
    chain.current = chain.current
      .then(async () => {
        if (lease.current !== owner) return;
        const r = await api<MacOSLoginResponse>(endpoint, {
          action,
          session: owner.session,
          ...scope,
          ...(maintenance ? { geometry } : {}),
          ...data,
        });
        if (lease.current !== owner) return;
        if (r.closed) {
          end(r.error || "");
          onSessionClosedRef.current?.();
        } else {
          setMessage(r.error || "");
        }
      })
      .catch((e) => {
        if (lease.current === owner) end(e instanceof Error ? e.message : String(e));
      });
  }
  enqueueRef.current = enqueue;

  function sendClick(e: MouseEvent<HTMLImageElement>) {
    if (dragged.current || e.button !== 0) return;
    const rect = imageRef.current?.getBoundingClientRect();
    if (
      !rect?.width ||
      !rect.height ||
      e.clientX < rect.left ||
      e.clientX >= rect.right ||
      e.clientY < rect.top ||
      e.clientY >= rect.bottom
    ) {
      return;
    }
    keyboard.current?.focus({ preventScroll: true });
    const [x, y, width, height] = shown.current.region;
    enqueue("click", {
      x: x + Math.floor(((e.clientX - rect.left) * width) / rect.width),
      y: y + Math.floor(((e.clientY - rect.top) * height) / rect.height),
    });
  }

  function guestKey(e: KeyboardEvent<HTMLInputElement>) {
    if (maintenance && (e.metaKey || e.ctrlKey) && !e.altKey && e.code === "KeyA") {
      e.preventDefault();
      enqueue("select-all", {});
      return;
    }
    const code = keys[e.code] ?? (initialSetup || maintenance ? setupKeys[e.code] : undefined);
    if (e.metaKey || e.ctrlKey || e.altKey || code === undefined) return;
    e.preventDefault();
    enqueue("key", { code, shift: e.shiftKey });
  }

  useEffect(() => {
    const element = stage.current;
    if (!opened || (!initialSetup && !maintenance) || !element) return undefined;
    const scroll = (event: WheelEvent) => {
      const rect = imageRef.current?.getBoundingClientRect();
      if (
        !rect?.width ||
        !rect.height ||
        event.clientX < rect.left ||
        event.clientX >= rect.right ||
        event.clientY < rect.top ||
        event.clientY >= rect.bottom
      ) {
        return;
      }
      event.preventDefault();
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rect.height : 1;
      const bounded = (delta: number, scale: number) =>
        Math.max(-512, Math.min(512, Math.round(delta * unit * scale)));
      const [x, y, width, height] = shown.current.region;
      enqueueRef.current("scroll", {
        x: x + Math.floor(((event.clientX - rect.left) * width) / rect.width),
        y: y + Math.floor(((event.clientY - rect.top) * height) / rect.height),
        delta_x: bounded(event.deltaX, width / rect.width),
        delta_y: bounded(event.deltaY, height / rect.height),
      });
    };
    element.addEventListener("wheel", scroll, { passive: false });
    return () => element.removeEventListener("wheel", scroll);
  }, [opened, initialSetup, maintenance]);

  function changeZoom(zoom: boolean) {
    setZoomed(zoom);
    keyboard.current?.focus({ preventScroll: true });
  }

  const headingTitle = initialSetup
    ? installRecovery
      ? "恢复安装画面"
      : "虚拟 Mac 的系统设置"
    : maintenance
      ? "恢复客机系统权限"
      : "登录 macOS 客机";
  const mode = initialSetup ? "setup" : maintenance ? "maintenance" : "login";

  return (
    <>
      <button
        type="button"
        className={BTN_BASE}
        ref={opener}
        disabled={disabled || opened || opening}
        onClick={() => void open()}
        title={
          !initialSetup && !maintenance
            ? "仅用于客机登录或解锁，已登录后请直接使用工作台应用。"
            : undefined
        }
      >
        {opening
          ? "正在连接客机画面…"
          : label ||
            (initialSetup
              ? installRecovery
                ? "打开恢复画面"
                : "打开客机系统设置"
              : maintenance
                ? "打开客机授权设置"
                : "登录客机账户")}
      </button>
      {!opened && message && (
        <span role="status" className="text-xs text-muted">
          {message}
        </span>
      )}
      {!opened &&
        ["environment-update", "environment-restart"].includes(recovery) &&
        onSettings && (
          <button type="button" className={BTN_BASE} onClick={onSettings}>
            {installRecovery
              ? "查看日志与诊断"
              : recovery === "environment-update"
                ? "查看环境组件"
                : "打开环境设置"}
          </button>
        )}
      {opened &&
        createPortal(
          <div
            className="mac-login-fullscreen group/maclogin fixed inset-0 z-[10000] isolate grid place-items-center p-3 max-[600px]:p-1.5 bg-[var(--scrim,rgba(15,17,21,0.62))] backdrop-blur-[4px] text-[#f9fafb] font-sans"
            data-mode={mode}
            role="dialog"
            aria-modal="true"
            aria-label={
              initialSetup
                ? installRecovery
                  ? "恢复安装虚拟 Mac"
                  : "首次设置虚拟 Mac"
                : maintenance
                  ? "恢复客机系统权限"
                  : "登录虚拟 Mac"
            }
            onKeyDownCapture={(e) => {
              if (e.key === "F6") {
                e.preventDefault();
                (document.activeElement === keyboard.current
                  ? back.current
                  : keyboard.current
                )?.focus({ preventScroll: true });
              } else if (e.key === "Tab" && e.shiftKey && e.target === back.current) {
                e.preventDefault();
                keyboard.current?.focus({ preventScroll: true });
              } else if (e.key === "Escape" && (e.shiftKey || e.target !== keyboard.current)) {
                e.preventDefault();
                end();
              }
            }}
          >
            <div className="mac-login-panel relative flex flex-col w-[min(1080px,calc(100vw-24px))] h-[min(860px,calc(100dvh-24px))] group-data-[mode=login]/maclogin:w-[min(600px,calc(100vw-24px))] group-data-[mode=login]/maclogin:h-[min(490px,calc(100dvh-24px))] max-[600px]:w-[calc(100vw-12px)] max-[600px]:h-[calc(100dvh-12px)] max-[600px]:group-data-[mode=login]/maclogin:w-[calc(100vw-12px)] max-[600px]:group-data-[mode=login]/maclogin:h-[calc(100dvh-12px)] overflow-hidden border border-white/[0.12] rounded-xl bg-[#151517] shadow-modal">
              <header className="mac-login-topbar flex items-center justify-between flex-wrap gap-x-3 gap-y-2 min-h-[44px] px-4 py-2 border-b border-white/[0.08] bg-[#1b1b1c] shrink-0">
                <div className="mac-login-heading flex items-baseline gap-2 min-w-0">
                  <h2 className="m-0 text-white text-base font-semibold leading-[1.3] whitespace-nowrap">
                    {headingTitle}
                  </h2>
                </div>
                <div
                  className={`mac-login-tools flex items-center flex-wrap gap-[3px] [&>button]:${TOOL_BTN_CLASS}`}
                  role="toolbar"
                  aria-label="画面工具"
                >
                  <button type="button" className={TOOL_BTN_CLASS} ref={back} onClick={() => end()}>
                    <ArrowLeft size={14} aria-hidden="true" />
                    {initialSetup
                      ? installRecovery
                        ? "返回恢复指引"
                        : "返回设置指引"
                      : "返回工作台"}
                  </button>
                  <button
                    type="button"
                    className={TOOL_BTN_CLASS}
                    aria-pressed={!zoomed}
                    onClick={() => changeZoom(false)}
                  >
                    <Maximize size={14} aria-hidden="true" />
                    {initialSetup || maintenance ? "适配" : "完整画面"}
                  </button>
                  <button
                    type="button"
                    className={TOOL_BTN_CLASS}
                    aria-pressed={zoomed}
                    onClick={() => changeZoom(true)}
                  >
                    <ZoomIn size={14} aria-hidden="true" />
                    {initialSetup || maintenance ? "放大" : "登录区域"}
                  </button>
                  {initialSetup && setupActions}
                  {initialSetup && managedCredential && (
                    <button
                      type="button"
                      className={TOOL_BTN_CLASS}
                      disabled={!session}
                      onClick={() => enqueue("fill-password", {})}
                    >
                      填写授权密码
                    </button>
                  )}
                  {!maintenance && (!initialSetup || managedCredential) && (
                    <button
                      type="button"
                      className={TOOL_BTN_CLASS}
                      onClick={async () => {
                        const owner = lease.current;
                        try {
                          const result = await api<MacOSLoginResponse>(endpoint, {
                            action: "show-password",
                          });
                          if (lease.current !== owner) return;
                          setAuthorizationPassword(result.password || "");
                          setMessage("");
                        } catch (e) {
                          if (lease.current === owner) {
                            setMessage(e instanceof Error ? e.message : String(e));
                          }
                        }
                      }}
                    >
                      {initialSetup ? "查看授权密码" : "查看客机密码"}
                    </button>
                  )}
                  {authorizationPassword && (
                    <span className="mac-login-password inline-flex items-center gap-1.5 px-2 py-0.5 rounded-xs bg-white/[0.12] font-mono text-sm break-all">
                      {authorizationPassword}
                      <button
                        type="button"
                        className={TOOL_BTN_CLASS}
                        onClick={() => setAuthorizationPassword("")}
                      >
                        隐藏
                      </button>
                    </span>
                  )}
                  <span
                    className="mac-login-shortcut max-[600px]:hidden px-1.5 py-0.5 rounded-xs bg-white/[0.06] text-white/55 text-xs whitespace-nowrap"
                    aria-hidden="true"
                  >
                    Shift+Esc 返回
                  </span>
                </div>
              </header>
              {maintenance && (
                <div className="mac-setup-hint flex items-center justify-between flex-wrap gap-x-3 gap-y-1 shrink-0 px-3 py-1.5 border-b border-white/[0.08] bg-[#1b1b1c] text-white/85 text-sm leading-[1.4] [&_p]:m-0">
                  {maintenance === "projects" && (
                    <p>打开 macFUSE 和 macFUSE (local) 两个开关，完成后自动重连项目。</p>
                  )}
                  {maintenance === "sharing" && (
                    <p>打开「屏幕共享」并允许当前普通客机用户访问（仅外网关闭时可操作）。</p>
                  )}
                  {administrator && (
                    <p>
                      管理员填 <strong>{administrator}</strong>，选中密码框后可点：
                      <button
                        type="button"
                        className="ml-1.5 min-h-6 px-2.5 py-0.5 text-[11.5px] text-white/92 bg-white/[0.08] border border-white/[0.14] rounded-pill hover:enabled:bg-white/[0.18] hover:enabled:text-white"
                        onClick={() => enqueue("fill-password", {})}
                      >
                        填写管理员密码
                      </button>
                    </p>
                  )}
                </div>
              )}
              {initialSetup && setupHint && (
                <div className="mac-setup-hint flex items-center justify-between flex-wrap gap-x-3 gap-y-1 shrink-0 px-3 py-1.5 border-b border-white/[0.08] bg-[#1b1b1c] text-white/85 text-sm leading-[1.4] [&_p]:m-0">
                  <p>{setupHint}</p>
                  {setupStatus && <p role={setupError ? "alert" : "status"}>{setupStatus}</p>}
                </div>
              )}
              {/* WebKit's Edit > Paste needs an editable first responder. Input is forwarded
                  to the guest one key at a time; the field never holds the guest password. */}
              <input
                ref={keyboard}
                className="mac-login-keyboard absolute left-0 top-0 w-px h-px p-0 m-0 border-0 opacity-0 pointer-events-none"
                type="text"
                autoComplete="off"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                aria-label="客机登录键盘。按 F6 切换工具栏，按 Shift 加 Escape 返回工作台。"
                onKeyDown={guestKey}
                onBeforeInput={(e) => e.preventDefault()}
                onInput={(e) => {
                  e.currentTarget.value = "";
                }}
                onPaste={(e) => {
                  e.preventDefault();
                  const text = e.clipboardData.getData("text/plain");
                  if (text.length > 256 || [...text].some((c) => !charKeys[c])) {
                    setMessage("请用键盘输入该密码。");
                    return;
                  }
                  for (const c of text) {
                    const entry = charKeys[c];
                    if (entry) {
                      const [code, shift] = entry;
                      enqueue("key", { code, shift });
                    }
                  }
                }}
              />
              <div
                ref={stage}
                className="mac-login-stage group/stage relative flex-1 min-h-[100px] overflow-auto group-data-[mode=login]/maclogin:overflow-hidden group-data-[mode=maintenance]/maclogin:overflow-hidden overscroll-contain outline-none touch-none bg-[#0f1115]"
                data-zoom={zoomed ? "account" : "fit"}
                onPointerDown={(e) => {
                  keyboard.current?.focus({ preventScroll: true });
                  dragged.current = false;
                  if (!zoomed || e.button !== 0 || !e.isPrimary) return;
                  const el = e.currentTarget;
                  drag.current = {
                    id: e.pointerId,
                    x: e.clientX,
                    y: e.clientY,
                    left: el.scrollLeft,
                    top: el.scrollTop,
                  };
                }}
                onPointerMove={(e) => {
                  const start = drag.current;
                  if (!start || start.id !== e.pointerId || !(e.buttons & 1)) return;
                  const dx = e.clientX - start.x;
                  const dy = e.clientY - start.y;
                  if (!dragged.current && Math.hypot(dx, dy) < 5) return;
                  dragged.current = true;
                  const el = e.currentTarget;
                  if (!el.hasPointerCapture(e.pointerId)) el.setPointerCapture(e.pointerId);
                  el.scrollLeft = start.left - dx;
                  el.scrollTop = start.top - dy;
                }}
                onPointerUp={() => {
                  drag.current = null;
                }}
                onPointerCancel={() => {
                  drag.current = null;
                  dragged.current = true;
                }}
              >
                {frame && (
                  <div
                    className="mac-login-canvas grid place-items-center select-none group-data-[zoom=account]/stage:cursor-grab group-active/stage:group-data-[zoom=account]/stage:cursor-grabbing"
                    style={{
                      width: Math.max(size.width, imageWidth),
                      height: Math.max(size.height, imageHeight),
                    }}
                  >
                    <img
                      ref={imageRef}
                      key={maintenance ? frameTarget?.geometry : undefined}
                      className="block max-w-none max-h-none [-webkit-user-drag:none]"
                      alt={
                        initialSetup
                          ? installRecovery
                            ? "Apple 客机恢复安装画面"
                            : "Apple 客机首次系统设置"
                          : maintenance
                            ? "客机系统设置或授权窗口"
                            : "Apple 客机登录屏幕"
                      }
                      draggable={false}
                      src={frame}
                      style={{ width: imageWidth, height: imageHeight }}
                      onLoad={(e) => {
                        if (e.currentTarget.naturalHeight) {
                          setAspect(e.currentTarget.naturalWidth / e.currentTarget.naturalHeight);
                        }
                        if (maintenance && frameTarget) shown.current = frameTarget;
                      }}
                      onClick={sendClick}
                      onKeyDown={() => keyboard.current?.focus({ preventScroll: true })}
                    />
                  </div>
                )}
              </div>
              {(visibleMessage || !frame) && (
                <p
                  className="mac-login-status m-0 px-3 py-1.5 shrink-0 border-t border-white/10 bg-[#151517] text-[#f9fafb] text-sm aria-[role=alert]:bg-[rgba(180,35,24,0.28)] [&[role=alert]]:bg-[rgba(180,35,24,0.28)] [&[role=alert]]:text-[#ffd5d2]"
                  role={visibleMessage ? "alert" : "status"}
                >
                  {visibleMessage ||
                    (initialSetup
                      ? installRecovery
                        ? "正在读取恢复安装画面…"
                        : "正在读取客机首次设置画面…"
                      : maintenance
                        ? "正在确认系统授权窗口…"
                        : "正在确认客机登录画面…")}
                </p>
              )}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
