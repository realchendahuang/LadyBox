import {
  ArrowDownLeft,
  ArrowLeft,
  ArrowRight,
  BookOpen,
  Check,
  CornerDownLeft,
  Delete,
  Globe2,
  Keyboard,
  LoaderCircle,
  type LucideIcon,
  Maximize,
  Monitor,
  RotateCw,
  X,
  ZoomIn,
} from "lucide-react";
import type React from "react";
import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { createPortal, flushSync } from "react-dom";
import { AnimatePresence, MOTION_EASE, m } from "../motion";
import {
  connectDisplay,
  type DisplayActionPayload,
  type DisplaySession,
  type FramePointResult,
  framePoint,
} from "./browser-session";
import { PhoneFavorites } from "./phone-favorites";
import type { DisplayFrame, DisplayState, DisplayTool } from "./types";

interface ToolButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  icon: LucideIcon;
  label: string;
}

function Tool({ icon: Icon, label, ...props }: ToolButtonProps) {
  return (
    <button
      type="button"
      className="flex min-h-[44px] w-[44px] flex-none cursor-pointer items-center justify-center rounded-pill border border-transparent bg-transparent p-0 transition-colors hover:bg-hover disabled:cursor-default disabled:opacity-48"
      aria-label={label}
      title={label}
      {...props}
    >
      <Icon size={19} aria-hidden="true" />
    </button>
  );
}

interface AddressBarProps {
  frame: DisplayFrame | null | undefined;
  goToAddress: (url: string) => Promise<boolean>;
  onNotice: (message: string) => void;
}

function AddressBar({ frame, goToAddress, onNotice }: AddressBarProps) {
  const [address, setAddress] = useState<string | null>(null);
  const [invalid, setInvalid] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const submission = useRef(false);
  const current = frame?.url === "about:blank" ? "" : frame?.url || "";

  const navigate = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submission.current) return;
    const field = event.currentTarget.elements[0] as HTMLInputElement | undefined;
    if (!field) return;
    const raw = field.value.trim();
    let url: URL;
    try {
      if (!raw) throw new Error();
      url = new URL(raw.includes("://") ? raw : `https://${raw}`);
      if (
        !["https:", "http:"].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.href.length > 16384
      ) {
        throw new Error();
      }
    } catch {
      setInvalid(true);
      onNotice("请输入有效的 HTTP 或 HTTPS 网址。");
      return;
    }
    submission.current = true;
    setSubmitting(true);
    onNotice("");
    try {
      if ((await goToAddress(url.href)) && field.value.trim() === raw) {
        field.blur();
        setAddress(null);
      }
    } catch (error) {
      onNotice(error instanceof Error ? error.message : String(error));
    } finally {
      submission.current = false;
      setSubmitting(false);
    }
  };

  return (
    <form
      className="flex h-[38px] min-w-0 flex-1 items-center gap-2 rounded-pill border border-ds-card-border bg-chrome pl-[13px] transition-colors focus-within:border-focus focus-within:bg-paper focus-within:shadow-[0_0_0_2px_color-mix(in_srgb,var(--focus)_14%,transparent)]"
      onSubmit={navigate}
    >
      <Globe2 size={16} className="flex-none text-muted" aria-hidden="true" />
      <input
        className="h-full w-full min-w-0 flex-1 border-0 bg-transparent text-[16px] text-ink outline-none"
        aria-label="远程网页地址"
        aria-invalid={invalid}
        inputMode="url"
        enterKeyHint="go"
        autoCapitalize="none"
        autoCorrect="off"
        autoComplete="off"
        spellCheck={false}
        placeholder="输入网址"
        disabled={!frame}
        value={address ?? current}
        onFocus={(event) => event.target.select()}
        onChange={(event) => {
          setAddress(event.target.value);
          setInvalid(false);
          onNotice("");
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            setAddress(null);
            setInvalid(false);
            onNotice("");
            event.currentTarget.blur();
          }
        }}
      />
      <button
        type="submit"
        className="grid h-[38px] w-[38px] flex-none cursor-pointer place-items-center rounded-full border-0 bg-transparent text-muted disabled:cursor-default disabled:opacity-48"
        aria-label="前往网址"
        aria-busy={submitting}
        disabled={!frame || submitting}
      >
        {submitting ? <LoaderCircle className="spin" size={17} /> : <ArrowDownLeft size={17} />}
      </button>
    </form>
  );
}

interface RemoteKeyboardProps {
  frame: DisplayFrame;
  busy?: boolean;
  send: (payload: DisplayActionPayload, expected: DisplayFrame) => Promise<boolean> | undefined;
  onClose: () => void;
}

function RemoteKeyboard({ frame, busy, send, onClose }: RemoteKeyboardProps) {
  const [draft, setDraft] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const insert = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!draft || !frame.focus || busy || new TextEncoder().encode(draft).length > 8192) return;
    if (await send({ type: "text", focus: frame.focus, text: draft }, frame)) setDraft("");
  };
  const tooLong = new TextEncoder().encode(draft).length > 8192;

  return (
    <form
      className="flex flex-none flex-wrap items-center gap-1 border-t border-ds-hairline bg-paper px-[10px] pt-1.5 pb-[max(6px,var(--safe-bottom,env(safe-area-inset-bottom)))]"
      onSubmit={insert}
    >
      <input
        ref={inputRef}
        className="min-w-0 flex-1 rounded-pill border border-ds-card-border bg-chrome px-[14px] py-[9px] text-[16px] text-ink transition-colors focus-visible:border-focus focus-visible:bg-paper focus-visible:shadow-[0_0_0_2px_color-mix(in_srgb,var(--focus)_14%,transparent)] focus-visible:outline-none"
        type={frame.password ? "password" : "text"}
        aria-label="待插入文字"
        placeholder={frame.password ? "输入密码" : "输入文字"}
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        autoCorrect="off"
        enterKeyHint="done"
        maxLength={8192}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229)) {
            e.preventDefault();
          }
        }}
      />
      <button
        type="submit"
        className="flex min-h-[44px] w-[38px] flex-none cursor-pointer items-center justify-center rounded-pill border border-transparent bg-transparent p-0 transition-colors hover:bg-hover disabled:cursor-default disabled:opacity-48"
        aria-label="插入文字"
        title="插入文字"
        disabled={busy || !draft || tooLong}
      >
        <Check size={19} />
      </button>
      <Tool
        className="flex min-h-[44px] w-[38px] flex-none cursor-pointer items-center justify-center rounded-pill border border-transparent bg-transparent p-0 transition-colors hover:bg-hover disabled:cursor-default disabled:opacity-48"
        label="删除前一字符"
        icon={Delete}
        disabled={busy || Boolean(draft)}
        onClick={() => void send({ type: "key", key: "Backspace", focus: frame.focus }, frame)}
      />
      <Tool
        className="flex min-h-[44px] w-[38px] flex-none cursor-pointer items-center justify-center rounded-pill border border-transparent bg-transparent p-0 transition-colors hover:bg-hover disabled:cursor-default disabled:opacity-48"
        label="发送回车"
        icon={CornerDownLeft}
        disabled={busy || Boolean(draft)}
        onClick={() => void send({ type: "key", key: "Enter", focus: frame.focus }, frame)}
      />
      <Tool
        className="flex min-h-[44px] w-[38px] flex-none cursor-pointer items-center justify-center rounded-pill border border-transparent bg-transparent p-0 transition-colors hover:bg-hover"
        label="收起输入框"
        icon={X}
        onClick={onClose}
      />
      {tooLong && (
        <p role="alert" className="w-full px-[10px] py-[3px] text-[13px] text-danger">
          单次输入最多 8192 字节，请分段输入。
        </p>
      )}
    </form>
  );
}

// Login windows accept one printable ASCII key at a time. No form draft,
// clipboard, text insertion or implicit Enter is used for these fields.
function LoginKeyboard({
  frame,
  busy,
  session,
  onClose,
}: {
  frame: DisplayFrame;
  busy?: boolean;
  session: DisplaySession | null;
  onClose: () => void;
}) {
  const keys = useRef<string[]>([]);
  const sending = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const stateRef = useRef({ frame, busy, session });
  stateRef.current = { frame, busy, session };
  const [notice, setNotice] = useState("");

  useEffect(() => {
    inputRef.current?.focus();
    return () => {
      keys.current.length = 0;
    };
  }, []);

  const drain = useCallback(() => {
    const current = stateRef.current;
    if (
      current.busy ||
      sending.current ||
      !keys.current.length ||
      !current.session?.canSend(current.frame, current.frame.focus)
    ) {
      return;
    }
    const key = keys.current.shift();
    if (!key) return;
    sending.current = true;
    void current.session
      .send({ type: "key", key, focus: current.frame.focus }, current.frame)
      .then((ok) => {
        if (!ok) {
          keys.current.length = 0;
          setNotice("输入焦点或连接已变化，请检查远程输入框。");
        }
        sending.current = false;
        if (keys.current.length) drain();
      });
  }, []);

  useEffect(() => {
    if (!busy && session?.canSend(frame, frame.focus) && keys.current.length) {
      drain();
    }
  }, [frame, busy, session, drain]);

  const press = (key: string) => {
    if (keys.current.length >= 32) {
      setNotice("请稍候，前面的按键正在发送。");
      return;
    }
    keys.current.push(key);
    setNotice("");
    drain();
  };

  return (
    <div className="flex flex-none flex-wrap items-center gap-1 border-t border-ds-hairline bg-paper px-[10px] pt-1.5 pb-[max(6px,var(--safe-bottom,env(safe-area-inset-bottom)))]">
      <input
        ref={inputRef}
        className="min-w-0 flex-1 rounded-pill border border-ds-card-border bg-chrome px-[14px] py-[9px] text-[16px] text-ink transition-colors focus-visible:border-focus focus-visible:bg-paper focus-visible:shadow-[0_0_0_2px_color-mix(in_srgb,var(--focus)_14%,transparent)] focus-visible:outline-none"
        type="password"
        aria-label="逐键登录输入"
        placeholder="逐键输入英文或符号"
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        autoCorrect="off"
        enterKeyHint="done"
        onPaste={(e) => e.preventDefault()}
        onDrop={(e) => e.preventDefault()}
        onInput={(e) => {
          const value = e.currentTarget.value;
          e.currentTarget.value = "";
          const inputEvent = e.nativeEvent as InputEvent;
          if (inputEvent.inputType === "deleteContentBackward") {
            press("Backspace");
            return;
          }
          if (!inputEvent.isComposing && /^[ -~]$/.test(value)) press(value);
          else if (value) setNotice("登录键盘支持逐个输入英文、数字和符号。");
        }}
        onKeyDown={(e) => {
          if (["Backspace", "Tab", "Enter"].includes(e.key) && !e.nativeEvent.isComposing) {
            e.preventDefault();
            press(e.key);
          }
        }}
      />
      <Tool
        className="flex min-h-[44px] w-[38px] flex-none cursor-pointer items-center justify-center rounded-pill border border-transparent bg-transparent p-0 transition-colors hover:bg-hover"
        label="删除前一字符"
        icon={Delete}
        onClick={() => press("Backspace")}
      />
      <Tool
        className="flex min-h-[44px] w-[38px] flex-none cursor-pointer items-center justify-center rounded-pill border border-transparent bg-transparent p-0 transition-colors hover:bg-hover"
        label="发送回车"
        icon={CornerDownLeft}
        onClick={() => press("Enter")}
      />
      <Tool
        className="flex min-h-[44px] w-[38px] flex-none cursor-pointer items-center justify-center rounded-pill border border-transparent bg-transparent p-0 transition-colors hover:bg-hover"
        label="收起输入框"
        icon={X}
        onClick={onClose}
      />
      {notice && (
        <p className="w-full px-[10px] py-[3px] text-[13px] text-danger" role="alert">
          {notice}
        </p>
      )}
    </div>
  );
}

function remoteHost(url?: string): string {
  if (!url) return "";
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

interface DisplayGesture {
  pointer: number;
  location: FramePointResult;
  frame: DisplayFrame;
  x: number;
  y: number;
  lastX: number;
  lastY: number;
  dragged: boolean;
  left: number;
  top: number;
}

export interface RemoteDisplayProps {
  visible: boolean;
  onBack: () => void;
  onReopen: () => void;
  id: string;
  tool: DisplayTool;
  start: boolean;
  initialURL: string;
  controls: RefObject<DisplaySession | null>;
  addressSlot: HTMLElement | null;
}

export function RemoteDisplay({
  visible,
  onBack,
  onReopen,
  id,
  tool,
  start,
  initialURL,
  controls,
  addressSlot,
}: RemoteDisplayProps) {
  const desktop = tool === "desktop";
  const name = desktop ? "Claude Desktop" : tool === "claude" ? "Claude.ai" : "远程浏览器";
  const [reading, setReading] = useState(false);
  const [showAddress, setShowAddress] = useState(tool === "browser");
  const [addressNotice, setAddressNotice] = useState("");
  const [favorites, setFavorites] = useState(false);
  const surface = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const gesture = useRef<DisplayGesture | null>(null);
  const [state, setState] = useState<DisplayState>({});
  const [keyboard, setKeyboard] = useState("");
  const preview = globalThis.location?.protocol === "cage-preview:";
  const frame = visible ? state.frame : null;
  // The guest identifies each editable element within its document. The
  // separate frame token changes on resize and protects input coordinates.
  const login = desktop && frame?.window === "login";
  const focus = desktop && frame?.password && !login ? "" : frame?.focus || "";
  const typing = Boolean(focus && keyboard === focus);
  const hostname = tool === "claude" && frame ? remoteHost(frame.url) : "";

  useEffect(() => {
    if (reading && stage.current) {
      stage.current.scrollLeft = (stage.current.scrollWidth - stage.current.clientWidth) / 2;
    }
  }, [reading]);

  useEffect(() => {
    if (preview || !stage.current) return;
    const session = connectDisplay(
      stage.current,
      (next) => {
        if (!next.frame) {
          gesture.current = null;
          setKeyboard("");
          setFavorites(false);
          if (!desktop) setReading(false);
        }
        setState(next);
      },
      id,
      start,
      tool,
      initialURL,
    );
    controls.current = session;
    const visibility = () => {
      gesture.current = null;
      setKeyboard("");
      session.visibility(!document.hidden);
    };
    const pageHide = () => {
      gesture.current = null;
      setKeyboard("");
      session.visibility(false);
    };
    const offline = () => {
      gesture.current = null;
      session.offline();
    };
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("offline", offline);
    window.addEventListener("pagehide", pageHide);
    window.addEventListener("pageshow", visibility);
    visibility();
    return () => {
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("offline", offline);
      window.removeEventListener("pagehide", pageHide);
      window.removeEventListener("pageshow", visibility);
      session.close();
      controls.current = null;
    };
  }, [id, start, tool, initialURL, preview, controls, desktop]);

  const send = (payload: DisplayActionPayload, expected: DisplayFrame) =>
    controls.current?.send(payload, expected);

  const point = (event: { clientX: number; clientY: number }): FramePointResult | null => {
    if (!surface.current || !frame) return null;
    return framePoint(surface.current.getBoundingClientRect(), frame, event.clientX, event.clientY);
  };

  const down = (event: React.PointerEvent<HTMLDivElement>) => {
    if (
      favorites ||
      !frame ||
      !stage.current ||
      (desktop && state.busy) ||
      !event.isPrimary ||
      event.button !== 0
    ) {
      return;
    }
    const location = point(event);
    if (!location) return;
    if (!desktop) controls.current?.cancelScroll();
    event.currentTarget.setPointerCapture(event.pointerId);
    gesture.current = {
      pointer: event.pointerId,
      location,
      frame,
      x: event.clientX,
      y: event.clientY,
      lastX: 0,
      lastY: 0,
      dragged: false,
      left: stage.current.scrollLeft,
      top: stage.current.scrollTop,
    };
  };

  const drag = (startGesture: DisplayGesture, event: React.PointerEvent<HTMLDivElement>) => {
    const dx = startGesture.x - event.clientX;
    const dy = startGesture.y - event.clientY;
    if (!startGesture.dragged && Math.hypot(dx, dy) < 6) return;
    startGesture.dragged = true;
    if (reading && stage.current) {
      stage.current.scrollLeft = startGesture.left + dx;
      stage.current.scrollTop = startGesture.top + dy;
    } else if (!desktop) {
      const { x, y, scale } = startGesture.location;
      const totalX = Math.round(dx / scale);
      const totalY = Math.round(dy / scale);
      controls.current?.scroll(startGesture.frame, {
        x,
        y,
        dx: totalX - startGesture.lastX,
        dy: totalY - startGesture.lastY,
      });
      startGesture.lastX = totalX;
      startGesture.lastY = totalY;
    }
  };

  const move = (event: React.PointerEvent<HTMLDivElement>) => {
    const startGesture = gesture.current;
    if (startGesture?.pointer === event.pointerId) drag(startGesture, event);
  };

  const up = (event: React.PointerEvent<HTMLDivElement>) => {
    const startGesture = gesture.current;
    if (startGesture?.pointer !== event.pointerId) return;
    gesture.current = null;
    drag(startGesture, event);
    const { x, y, scale } = startGesture.location;
    if (!startGesture.dragged) void send({ type: "tap", x, y }, startGesture.frame);
    else if (desktop && !reading) {
      const delta = (value: number) => Math.max(-3200, Math.min(3200, Math.round(value / scale)));
      void send(
        {
          type: "scroll",
          x,
          y,
          dx: delta(startGesture.x - event.clientX),
          dy: delta(startGesture.y - event.clientY),
        },
        startGesture.frame,
      );
    }
  };

  const wheel = (event: React.WheelEvent<HTMLDivElement>) => {
    if (favorites || !frame || (desktop && state.busy)) return;
    if (reading) {
      stage.current?.scrollBy(event.deltaX, event.deltaY);
      return;
    }
    const location = point(event);
    if (!location) return;
    const units = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? frame.height : 1;
    const delta = (value: number) =>
      Math.max(-3200, Math.min(3200, Math.round((value * units) / location.scale)));
    const input = {
      x: location.x,
      y: location.y,
      dx: delta(event.deltaX),
      dy: delta(event.deltaY),
    };
    if (desktop) void send({ type: "scroll", ...input }, frame);
    else controls.current?.scroll(frame, input);
  };

  return (
    <section className="flex min-h-0 flex-1 flex-col" aria-label={name}>
      {!desktop &&
        addressSlot &&
        frame &&
        (showAddress
          ? createPortal(
              <AddressBar
                frame={frame}
                goToAddress={async (url) => {
                  const opened = await controls.current?.navigate(url);
                  if (opened) setFavorites(false);
                  return Boolean(opened);
                }}
                onNotice={setAddressNotice}
              />,
              addressSlot,
            )
          : hostname &&
            hostname !== "claude.ai" &&
            createPortal(
              <span
                className="inline-flex min-h-[44px] max-w-full items-center gap-1.5 overflow-hidden border-0 bg-transparent px-2 text-[13px] text-muted"
                title={hostname}
              >
                <Globe2 size={14} className="flex-none" />
                {hostname}
              </span>,
              addressSlot,
            ))}
      {frame && state.homeNotice && (
        <p
          className="flex-none border-b border-ds-hairline bg-chrome px-[14px] py-2 text-[13px] leading-[1.4] text-muted [overflow-wrap:anywhere]"
          role="status"
        >
          {state.homeNotice}
        </p>
      )}
      {frame && showAddress && addressNotice && (
        <p className="w-full px-[10px] py-[3px] text-[13px] text-danger" role="alert">
          {addressNotice}
        </p>
      )}
      <div
        ref={stage}
        role="application"
        aria-label={`${name}画面`}
        className="relative min-h-0 flex-1 overflow-hidden bg-chrome"
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={up}
        onPointerCancel={() => {
          gesture.current = null;
          controls.current?.cancelScroll();
        }}
        onWheel={wheel}
        onContextMenu={(e) => {
          if (!favorites) e.preventDefault();
        }}
      >
        {frame ? (
          <div
            className={
              reading ? "h-[155%] w-[155%] cursor-grab active:cursor-grabbing" : "h-full w-full"
            }
            ref={surface}
            hidden={favorites}
          >
            <img
              className="block h-full w-full touch-none select-none object-contain"
              alt={desktop ? "远程 Desktop 画面" : "远程浏览器画面"}
              src={frame.image}
              draggable={false}
            />
          </div>
        ) : (
          <div
            className="absolute inset-0 flex flex-col items-center justify-center gap-3 p-4 text-center"
            role={state.error ? "alert" : "status"}
          >
            {preview ? (
              <>
                <Globe2 aria-hidden="true" />
                <p>连接真实电脑后，即可使用{name}。</p>
              </>
            ) : state.error ? (
              <>
                <p>{state.error}</p>
                {state.uncertain && (
                  <p className="text-[13px] leading-[1.65] text-muted [overflow-wrap:anywhere]">
                    输入结果待确认，请先查看最新画面。
                  </p>
                )}
                <button
                  type="button"
                  className="flex min-h-[44px] cursor-pointer items-center justify-center gap-[7px] rounded-pill border border-ds-card-border bg-paper px-3 text-[14px] font-[560] transition-colors hover:bg-hover"
                  onClick={() => {
                    setKeyboard("");
                    setState({});
                    if (state.reopen) onReopen();
                    else controls.current?.refresh();
                  }}
                >
                  {state.reopen ? "重新打开" : "重新读取画面"}
                </button>
              </>
            ) : (
              <>
                <LoaderCircle className="spin" aria-hidden="true" />
                <p>
                  {state.waiting
                    ? `正在启动远程${desktop ? " Claude Desktop" : "浏览器"}…`
                    : "正在读取远程画面…"}
                </p>
              </>
            )}
          </div>
        )}
        <AnimatePresence>
          {frame && favorites && (
            <PhoneFavorites
              key="phone-favorites"
              frame={frame}
              navigate={async (url) => Boolean(await controls.current?.navigate(url))}
              onClose={() => setFavorites(false)}
            />
          )}
        </AnimatePresence>
      </div>
      <AnimatePresence mode="wait" initial={false}>
        {typing && frame ? (
          <m.div
            key={login ? "login-kb" : "remote-kb"}
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 6 }}
            transition={{ duration: 0.14, ease: MOTION_EASE }}
          >
            {login ? (
              <LoginKeyboard
                key={focus}
                frame={frame}
                busy={state.busy}
                session={controls.current}
                onClose={() => setKeyboard("")}
              />
            ) : (
              <RemoteKeyboard
                key={focus}
                frame={frame}
                busy={state.busy}
                send={send}
                onClose={() => setKeyboard("")}
              />
            )}
          </m.div>
        ) : (
          <m.nav
            key="remote-tools"
            className="flex min-h-[48px] flex-none items-center gap-1 border-t border-ds-hairline bg-paper px-3 pt-[2px] pb-[max(2px,var(--safe-bottom,env(safe-area-inset-bottom)))] [&>button:last-child]:ml-auto [@media(max-height:490px)]:min-h-[44px] [@media(max-height:490px)]:py-0"
            aria-label={desktop ? "远程桌面操作" : "远程网页操作"}
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 6 }}
            transition={{ duration: 0.14, ease: MOTION_EASE }}
          >
            {desktop ? (
              <>
                <Tool label="断开远程桌面" icon={X} onClick={onBack} />
                <button
                  type="button"
                  className="flex min-h-[44px] cursor-pointer items-center justify-center gap-[7px] rounded-sm border border-transparent bg-transparent px-3 text-[14px] font-[560] transition-colors hover:bg-hover disabled:cursor-default disabled:opacity-48"
                  disabled={!frame}
                  aria-pressed={reading}
                  onClick={() => setReading(!reading)}
                >
                  {reading ? <Maximize size={17} /> : <ZoomIn size={17} />}
                  {reading ? "全幅" : "放大阅读"}
                </button>
                {!frame?.shared && frame?.login_supported !== false && (
                  <button
                    type="button"
                    className="flex min-h-[44px] cursor-pointer items-center justify-center gap-[7px] rounded-sm border border-transparent bg-transparent px-3 text-[14px] font-[560] transition-colors hover:bg-hover disabled:cursor-default disabled:opacity-48"
                    disabled={!frame || state.busy}
                    onClick={() => frame && void send({ type: login ? "desktop" : "login" }, frame)}
                  >
                    {login ? <Monitor size={17} /> : <Globe2 size={17} />}
                    {login ? "返回 Desktop" : "登录窗口"}
                  </button>
                )}
              </>
            ) : (
              <>
                <Tool label="关闭远程浏览器" icon={X} onClick={onBack} />
                <Tool
                  label="上一页"
                  icon={ArrowLeft}
                  disabled={!frame || state.busy || favorites}
                  onClick={() => frame && void send({ type: "back" }, frame)}
                />
                <Tool
                  label="下一页"
                  icon={ArrowRight}
                  disabled={!frame || state.busy || favorites}
                  onClick={() => frame && void send({ type: "forward" }, frame)}
                />
                {tool === "claude" && (
                  <Tool
                    label="网页地址"
                    aria-pressed={showAddress}
                    icon={Globe2}
                    disabled={!frame}
                    onClick={() => {
                      setAddressNotice("");
                      setShowAddress(!showAddress);
                    }}
                  />
                )}
                {tool === "browser" && (
                  <Tool
                    label="收藏夹"
                    icon={BookOpen}
                    disabled={!frame}
                    aria-expanded={favorites}
                    onClick={() => {
                      gesture.current = null;
                      controls.current?.cancelScroll();
                      setFavorites(!favorites);
                    }}
                  />
                )}
                <button
                  type="button"
                  className="flex min-h-[44px] cursor-pointer items-center justify-center gap-[7px] rounded-sm border border-transparent bg-transparent px-3 text-[14px] font-[560] transition-colors hover:bg-hover disabled:cursor-default disabled:opacity-48"
                  disabled={!frame}
                  aria-pressed={reading}
                  onClick={() => {
                    const next = !reading;
                    setReading(next);
                    controls.current?.setWide(next);
                  }}
                >
                  {reading ? <Maximize size={17} /> : <Monitor size={17} />}
                  {reading ? "适应手机" : "宽屏桌面"}
                </button>
                <Tool
                  label="重新加载网页"
                  icon={RotateCw}
                  disabled={!frame || state.busy || favorites}
                  onClick={() => frame && void send({ type: "reload" }, frame)}
                />
              </>
            )}
            <Tool
              label="输入文字"
              icon={Keyboard}
              disabled={!focus || state.busy || favorites}
              onClick={() => flushSync(() => setKeyboard(focus))}
            />
          </m.nav>
        )}
      </AnimatePresence>
      {desktop && frame?.login_supported === false && (
        <p
          className="flex-none border-b border-ds-hairline bg-chrome px-[14px] py-2 text-[13px] leading-[1.4] text-muted [overflow-wrap:anywhere]"
          role="status"
        >
          请在电脑端完成登录
        </p>
      )}
    </section>
  );
}
