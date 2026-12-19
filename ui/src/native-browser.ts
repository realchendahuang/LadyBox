export interface NativeBrowserRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface NativeBrowserBounds extends NativeBrowserRect {
  slot?: "main" | "ide-drawer";
  borderRadius?: number;
  split?: {
    left: NativeBrowserRect;
    right: NativeBrowserRect;
  };
}

export interface NativeBrowserMaskOptions {
  captureSnapshot?: boolean;
}

export interface NativeBrowserMaskResult {
  ok: boolean;
  snapshot?: string | null;
}

export interface NativeBrowserFindOptions {
  forward?: boolean;
  findNext?: boolean;
  matchCase?: boolean;
}

export type SecureLoginRecommendReason =
  | "google_oauth_popup"
  | "google_signin_rejected"
  | (string & {});

export type FailClosedBlockReason =
  | "gate_closed"
  | "host_port_blocked"
  | "private_network_blocked"
  | "proxy_apply_failed"
  | "wake_recheck"
  | "scheme_blocked"
  | (string & {});

export interface FailClosedBlockState {
  blocked: boolean;
  reason?: FailClosedBlockReason;
  url?: string;
}

export interface FailClosedReasonDisplay {
  message: string;
  tone: "warning" | "destructive";
  actionKind: "proxy_or_safety" | "safety" | "dismiss";
}

/** Maps a canonical Electron fail-closed block reason to concise minimalist UI copy. */
export function formatFailClosedReasonCopy(
  reason?: FailClosedBlockReason,
): FailClosedReasonDisplay {
  switch (reason) {
    case "wake_recheck":
      return {
        message: "系统唤醒复检中，外网暂保持隔离保护",
        tone: "warning",
        actionKind: "safety",
      };
    case "host_port_blocked":
      return {
        message: "已拦截对宿主机本地端口的访问",
        tone: "warning",
        actionKind: "dismiss",
      };
    case "private_network_blocked":
      return {
        message: "已拦截内网或未授权本地地址访问",
        tone: "warning",
        actionKind: "dismiss",
      };
    case "proxy_apply_failed":
      return {
        message: "隔离代理规则应用异常，已自动断网保护",
        tone: "destructive",
        actionKind: "safety",
      };
    case "scheme_blocked":
      return {
        message: "已拦截非 HTTP(S) 外部协议跳转，防止唤起宿主机应用",
        tone: "warning",
        actionKind: "dismiss",
      };
    default:
      return {
        message: "外网直连已阻断，当前页面需要通过代理隧道访问",
        tone: "warning",
        actionKind: "proxy_or_safety",
      };
  }
}

export interface NativeBrowserStateEvent {
  type:
    | "focus"
    | "blur"
    | "zoom"
    | "fail-closed-blocked"
    | "loading"
    | "secure-login-recommended"
    | "background-account-tab-opened"
    | "host-resume-recheck";
  zoom?: number;
  loading?: boolean;
  blocked?: boolean;
  url?: string;
  accountId?: string;
  tabId?: string;
  suspendedMs?: number;
  reason?: SecureLoginRecommendReason | FailClosedBlockReason;
  message?: string;
}

export interface LadyboxBrowserBridge {
  readonly available: boolean;
  setBounds: (rect: NativeBrowserBounds) => Promise<void> | void;
  setVisible: (visible: boolean) => Promise<void> | void;
  setMasked: (masked: boolean, opts?: NativeBrowserMaskOptions) => Promise<NativeBrowserMaskResult>;
  captureSnapshot: () => Promise<string | null>;
  focus: () => Promise<void> | void;
  blur: () => Promise<void> | void;
  setZoom: (factor: number) => Promise<void> | void;
  getZoom: () => Promise<number>;
  openDevTools: (mode?: string) => Promise<void> | void;
  findInPage: (text: string, opts?: NativeBrowserFindOptions) => Promise<void> | void;
  stopFindInPage: () => Promise<void> | void;
  onStateChange: (cb: (evt: NativeBrowserStateEvent) => void) => () => void;
}

declare global {
  interface Window {
    ladyboxBrowser?: LadyboxBrowserBridge;
    cageNativeVibrancy?: boolean;
    cageFullScreen?: boolean;
  }
}

/** Returns the Electron host-embedded browser bridge when running inside the Electron shell. */
export function getNativeBrowserBridge(): LadyboxBrowserBridge | null {
  if (typeof globalThis.window === "undefined") return null;
  const bridge = globalThis.window.ladyboxBrowser;
  return bridge?.available === true ? bridge : null;
}

/** True when the Electron WebContentsView preload IPC bridge is active in this window. */
export function isNativeBrowserAvailable(): boolean {
  return getNativeBrowserBridge() !== null;
}

/**
 * True when either the Electron native bridge is active OR the backend reports `host-native` mode.
 * Use this for gating VNC-only settings and UI copy.
 */
export function isHostNativeBrowserMode(
  status?: { browser_mode?: string } | null,
  capabilities?: { mode?: string } | null,
): boolean {
  return (
    isNativeBrowserAvailable() ||
    status?.browser_mode === "host-native" ||
    capabilities?.mode === "host-native"
  );
}

/** Clamps and rounds a DOMRect into clean integer DIP bounds for Electron WebContentsView. */
export function normalizeNativeBounds(
  rect: Pick<DOMRectReadOnly, "left" | "top" | "width" | "height"> | NativeBrowserRect,
  viewport?: { width: number; height: number },
): NativeBrowserRect {
  const rawX = "x" in rect ? rect.x : rect.left;
  const rawY = "y" in rect ? rect.y : rect.top;
  const maxWidth =
    viewport?.width ??
    (typeof globalThis.window !== "undefined" ? globalThis.window.innerWidth : 0);
  const maxHeight =
    viewport?.height ??
    (typeof globalThis.window !== "undefined" ? globalThis.window.innerHeight : 0);

  const left = Math.max(0, Math.round(Number.isFinite(rawX) ? rawX : 0));
  const top = Math.max(0, Math.round(Number.isFinite(rawY) ? rawY : 0));
  const rawRight = rawX + (Number.isFinite(rect.width) ? rect.width : 0);
  const rawBottom = rawY + (Number.isFinite(rect.height) ? rect.height : 0);
  const clampedRight =
    maxWidth > 0 ? Math.min(Math.round(maxWidth), Math.round(rawRight)) : Math.round(rawRight);
  const clampedBottom =
    maxHeight > 0 ? Math.min(Math.round(maxHeight), Math.round(rawBottom)) : Math.round(rawBottom);

  return {
    x: left,
    y: top,
    width: Math.max(0, clampedRight - left),
    height: Math.max(0, clampedBottom - top),
  };
}

/** Returns true if two screen-space rectangles overlap (with optional margin padding). */
export function rectsIntersect(a: NativeBrowserRect, b: NativeBrowserRect, padding = 0): boolean {
  if (a.width <= 0 || a.height <= 0 || b.width <= 0 || b.height <= 0) return false;
  return (
    a.x - padding < b.x + b.width &&
    a.x + a.width + padding > b.x &&
    a.y - padding < b.y + b.height &&
    a.y + a.height + padding > b.y
  );
}

/** True when two rounded native browser rects represent identical coordinates. */
export function boundsEqual(
  a: NativeBrowserRect | null | undefined,
  b: NativeBrowserRect | null | undefined,
): boolean {
  if (!a || !b) return a === b;
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}
