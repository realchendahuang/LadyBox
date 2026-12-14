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

export interface NativeBrowserStateEvent {
  type:
    | "focus"
    | "blur"
    | "zoom"
    | "fail-closed-blocked"
    | "loading"
    | "isolated-chrome-fallback"
    | "isolated-chrome-unavailable"
    | "isolated-chrome-error";
  zoom?: number;
  loading?: boolean;
  blocked?: boolean;
  url?: string;
  browserName?: string;
  reusedWindow?: boolean;
  message?: string;
}

export interface IsolatedBrowserEntry {
  id: string;
  name: string;
  engine: "chromium" | "firefox" | "";
  path: string;
}

export interface IsolatedChromeOpenResult {
  ok: boolean;
  account_id?: string;
  browser_name?: string;
  engine?: "chromium" | "firefox";
  url?: string;
  bridge_port?: number;
  reused_window?: boolean;
}

export interface IsolatedChromeStatus {
  available: boolean;
  browserName?: string;
  engine?: "chromium" | "firefox" | "";
  binaryPath?: string;
  running: boolean;
  installedBrowsers?: IsolatedBrowserEntry[];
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
  openInIsolatedChrome?: (url?: string) => Promise<IsolatedChromeOpenResult>;
  getIsolatedChromeStatus?: () => Promise<IsolatedChromeStatus>;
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

/** Launches the active account's managed isolated external browser for the given URL. */
export async function openUrlInIsolatedChrome(url?: string): Promise<IsolatedChromeOpenResult> {
  const bridge = getNativeBrowserBridge();
  if (!bridge?.openInIsolatedChrome) {
    throw new Error("当前运行环境不支持隔离外部浏览器通道");
  }
  return bridge.openInIsolatedChrome(url);
}

/** Queries which isolatable external browsers (Chrome/Brave/Edge/Firefox) are installed on host. */
export async function getIsolatedBrowserStatus(): Promise<IsolatedChromeStatus | null> {
  const bridge = getNativeBrowserBridge();
  if (!bridge?.getIsolatedChromeStatus) return null;
  try {
    return await bridge.getIsolatedChromeStatus();
  } catch {
    return null;
  }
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
