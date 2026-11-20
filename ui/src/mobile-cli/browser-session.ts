import { browserRequest, desktopRequest, type MobileRequestError } from "./transport";
import type { DisplayFrame, DisplayState, DisplayTool } from "./types";

export interface DisplayActionPayload {
  type: string;
  x?: number;
  y?: number;
  dx?: number;
  dy?: number;
  width?: number;
  height?: number;
  pixel_ratio?: number;
  url?: string;
  focus?: string;
  text?: string;
  key?: string;
  return_frame?: boolean;
  document?: string;
}

export interface FramePointResult {
  x: number;
  y: number;
  scale: number;
}

export interface ScrollInput {
  x: number;
  y: number;
  dx: number;
  dy: number;
}

export interface DisplaySession {
  send: (
    payload: DisplayActionPayload,
    expected: DisplayFrame | null | undefined,
    operation?: string,
  ) => Promise<boolean>;
  canSend: (expected: DisplayFrame | null | undefined, focus?: string) => boolean;
  scroll: (expected: DisplayFrame, input: ScrollInput) => void;
  cancelScroll: () => void;
  setWide: (enabled: boolean) => void;
  navigate: (url: string) => Promise<boolean>;
  offline: () => void;
  refresh: () => void;
  visibility: (active: boolean) => void;
  close: () => void;
}

interface QueuedScroll {
  expected: DisplayFrame;
  x: number;
  y: number;
  dx: number;
  dy: number;
}

interface PendingAddress {
  url: string;
  resolve: (value: boolean) => void;
}

const clamp = (value: number, low: number, high: number): number =>
  Math.max(low, Math.min(high, value));

export function viewportSize(element: Pick<HTMLElement, "clientWidth" | "clientHeight">): {
  width: number;
  height: number;
} {
  return {
    width: clamp(Math.round(element.clientWidth), 240, 1440),
    height: clamp(Math.round(element.clientHeight), 160, 1600),
  };
}

export function framePoint(
  rect: Pick<DOMRect, "left" | "top" | "width" | "height">,
  frame: Pick<DisplayFrame, "width" | "height" | "content_width" | "content_height">,
  x: number,
  y: number,
): FramePointResult | null {
  const width = frame.content_width || frame.width;
  const height = frame.content_height || frame.height;
  const scale = Math.min(rect.width / width, rect.height / height);
  if (!(scale > 0)) return null;
  const left = rect.left + (rect.width - width * scale) / 2;
  const top = rect.top + (rect.height - height * scale) / 2;
  const px = Math.floor((x - left) / scale);
  const py = Math.floor((y - top) / scale);
  return px >= 0 && px < width && py >= 0 && py < height ? { x: px, y: py, scale } : null;
}

function errorStatus(error: unknown): number | undefined {
  if (typeof error === "object" && error !== null && "status" in error) {
    const status = (error as MobileRequestError).status;
    return typeof status === "number" ? status : undefined;
  }
  return undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Only frame reads repeat. One input or resize is followed by a fresh frame
// before the next input is accepted. A failed write is never replayed.
export function connectDisplay(
  stage: HTMLElement,
  update: (state: DisplayState) => void,
  id: string,
  start: boolean,
  tool: DisplayTool,
  initialURL: string,
): DisplaySession {
  const desktop = tool === "desktop";
  const request = desktop ? desktopRequest : browserRequest;
  const toolName = desktop ? "Claude Desktop" : "远程浏览器";
  let waitingSince = 0;
  let homeNotice = "";
  const base = `/${id}`;
  let alive = true;
  let visible = true;
  let opened = false;
  let opening = true;
  let writing = false;
  let wideMode = false;
  let frame: DisplayFrame | null = null;
  let read: AbortController | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let paused = false;
  let mayExist = false;
  let generation = 0;
  let actionFrame = false;
  let quietReads = 0;
  let writeType = "";
  let pixelRatioSupported = false;

  const displaySize = (): { width: number; height: number; pixel_ratio?: number } =>
    wideMode && !desktop
      ? { width: 1280, height: 800 }
      : {
          ...viewportSize(stage),
          ...(pixelRatioSupported
            ? { pixel_ratio: clamp(globalThis.window?.devicePixelRatio || 1, 1, 8) }
            : {}),
        };

  const needsResize = (size: { width: number; height: number; pixel_ratio?: number }): boolean =>
    Boolean(
      frame &&
        (frame.width !== size.width ||
          frame.height !== size.height ||
          (pixelRatioSupported && frame.requested_pixel_ratio !== size.pixel_ratio)),
    );

  let queuedScroll: QueuedScroll | null = null;
  let scrollTimer: ReturnType<typeof setTimeout> | null = null;

  // Only untransmitted displacement lives in this queue. A scroll is taken
  // out before sending; neither an interrupted write nor an old document replays it.
  function cancelScroll(): void {
    if (scrollTimer) {
      clearTimeout(scrollTimer);
      scrollTimer = null;
    }
    queuedScroll = null;
  }

  let awaitingResizeFrame = false;
  let pendingAddress: PendingAddress | null = null;
  const lifetime = new AbortController();

  function discardAddress(): void {
    awaitingResizeFrame = false;
    pendingAddress?.resolve(false);
    pendingAddress = null;
  }

  const closeRemote = (): void => {
    if (mayExist) void request(`${base}/close`, { body: {}, keepalive: true }).catch(() => {});
  };

  const publish = (state: DisplayState): void => {
    if (alive && visible) {
      update(homeNotice && state.frame ? { ...state, homeNotice } : state);
    }
  };

  const cancelRead = (): void => {
    clearTimeout(timer);
    read?.abort();
    read = null;
  };

  function failure(error: unknown, operation: string): void {
    discardAddress();
    cancelScroll();
    frame = null;
    paused = true;
    const status = errorStatus(error);
    if (!desktop && operation === "frame" && status === 503) {
      opened = false;
      mayExist = false;
    }
    const reopen =
      !opened ||
      status === 401 ||
      status === 404 ||
      status === 410 ||
      (status === 403 && operation !== "action");
    const message =
      status === 404 && !opened
        ? `这台电脑尚不支持${toolName}，请更新电脑端 Lady Box。`
        : errorMessage(error);
    publish({ error: message, uncertain: operation === "action" && !status, reopen });
  }

  const sameSurface = (first: DisplayFrame | null, second: DisplayFrame | null): boolean =>
    Boolean(
      first &&
        second &&
        first.document === second.document &&
        first.width === second.width &&
        first.height === second.height &&
        first.content_width === second.content_width &&
        first.content_height === second.content_height,
    );

  function finishFrame(changed: boolean, fromAction = false): void {
    awaitingResizeFrame = false;
    if (pendingAddress) {
      const { url, resolve } = pendingAddress;
      pendingAddress = null;
      void send({ type: "navigate", url }, frame).then(resolve);
      return;
    }
    if (changed || fromAction) publish({ frame, busy: false });
    const size = displaySize();
    if (needsResize(size)) {
      cancelScroll();
      timer = setTimeout(resize, 0);
      return;
    }
    if (queuedScroll && !sameSurface(queuedScroll.expected, frame)) cancelScroll();
    if (queuedScroll) {
      flushScroll();
      return;
    }
    quietReads = changed || fromAction ? 0 : Math.min(5, quietReads + 1);
    // The first follow-up catches delayed paint after an input. Stable pages
    // use conditional reads and progressively return to the idle cadence.
    const delays = [90, 180, 380, 800, 1500, 2500] as const;
    const delay = desktop ? 450 : (delays[quietReads] ?? 2500);
    timer = setTimeout(readFrame, delay);
  }

  async function decodeFrame(next: DisplayFrame, valid: () => boolean): Promise<boolean | null> {
    if (
      next?.id !== id ||
      typeof next.image !== "string" ||
      !next.image ||
      typeof next.document !== "string" ||
      !Number.isInteger(next.width) ||
      next.width <= 0 ||
      !Number.isInteger(next.height) ||
      next.height <= 0
    ) {
      throw new Error("主机返回的画面无效。");
    }
    if (
      (next.content_width !== undefined || next.content_height !== undefined) &&
      (!Number.isFinite(next.content_width) ||
        (next.content_width ?? 0) <= 0 ||
        !Number.isFinite(next.content_height) ||
        (next.content_height ?? 0) <= 0)
    ) {
      throw new Error("主机返回的画面尺寸无效。");
    }
    const src = `data:image/jpeg;base64,${next.image}`;
    const changed =
      frame?.image !== src ||
      !sameSurface(frame, next) ||
      frame.focus !== next.focus ||
      frame.url !== next.url ||
      frame.title !== next.title ||
      frame.password !== next.password ||
      frame.window !== next.window ||
      frame.shared !== next.shared ||
      frame.login_supported !== next.login_supported ||
      frame.content_width !== next.content_width ||
      frame.content_height !== next.content_height;

    if (frame?.image !== src) {
      const image = new Image();
      image.src = src;
      await image.decode();
    }
    if (!valid()) return null;
    if (next.url && next.url !== "about:blank") homeNotice = "";
    if (!desktop && next.action_frame === true) actionFrame = true;
    pixelRatioSupported = desktop && next.pixel_ratio_supported === true;
    waitingSince = 0;
    frame = { ...next, image: src };
    return changed;
  }

  async function readFrame(): Promise<void> {
    if (!alive || !visible || !opened || paused || writing || read) return;
    const controller = new AbortController();
    read = controller;
    const valid = () =>
      read === controller && !controller.signal.aborted && alive && visible && !paused;
    const known = frame;
    const tag =
      actionFrame && /^[a-f0-9]{32}$/.test(known?.frame_tag || "") ? known?.frame_tag || "" : "";
    try {
      const next = await request<DisplayFrame>(`${base}/frame${tag ? `?after=${tag}` : ""}`, {
        signal: controller.signal,
      });
      if (!valid()) return;
      let changed = false;
      if (next?.unchanged === true) {
        if (!tag || frame !== known || next.id !== id || next.frame_tag !== tag) {
          throw new Error("远程画面的版本不匹配，请重新读取。");
        }
      } else {
        const decoded = await decodeFrame(next, valid);
        if (decoded === null) return;
        changed = decoded;
      }
      read = null;
      finishFrame(changed);
    } catch (error) {
      if (valid()) {
        if (errorStatus(error) === 425 && (!waitingSince || Date.now() - waitingSince < 90000)) {
          waitingSince ||= Date.now();
          frame = null;
          publish({ waiting: true });
          timer = setTimeout(readFrame, 1000);
        } else {
          failure(error, "frame");
        }
      }
    } finally {
      if (read === controller) read = null;
    }
  }

  function canSend(expected: DisplayFrame | null | undefined, focus?: string): boolean {
    return Boolean(
      alive &&
        visible &&
        !writing &&
        !paused &&
        frame &&
        expected &&
        sameSurface(frame, expected) &&
        (!focus || focus === frame.focus),
    );
  }

  async function send(
    payload: DisplayActionPayload,
    expected: DisplayFrame | null | undefined,
    operation = "action",
  ): Promise<boolean> {
    if (!canSend(expected, payload.focus) || !expected) return false;
    if (["navigate", "back", "forward", "reload"].includes(payload.type)) homeNotice = "";
    if (payload.type !== "scroll") cancelScroll();
    cancelRead();
    const current = generation;
    const valid = () => alive && visible && !paused && current === generation;
    writing = true;
    writeType = payload.type;
    if (operation === "resize") awaitingResizeFrame = true;
    publish({ frame, busy: true });
    let feedback = false;
    try {
      const body: DisplayActionPayload = { ...payload, document: expected.document };
      if (actionFrame) body.return_frame = true;
      const result = await request<DisplayFrame>(`${base}/action`, {
        body,
        signal: lifetime.signal,
      });
      if (!valid()) return false;
      if (actionFrame && result?.image) {
        feedback = (await decodeFrame(result, valid)) !== null;
      } else {
        if (result?.id !== id) throw new Error("主机未确认这次操作，请重新读取画面。");
        frame = null;
      }
      return valid();
    } catch (error) {
      if (valid()) failure(error, operation);
      return false;
    } finally {
      writing = false;
      writeType = "";
      if (alive && visible && !paused) {
        if (feedback && valid()) finishFrame(true, true);
        else void readFrame();
      }
    }
  }

  function flushScroll(): void {
    if (scrollTimer) {
      clearTimeout(scrollTimer);
      scrollTimer = null;
    }
    if (!queuedScroll || writing || !frame || paused || !alive || !visible) return;
    const next = queuedScroll;
    if (!sameSurface(next.expected, frame)) {
      cancelScroll();
      return;
    }
    const dx = clamp(next.dx, -3200, 3200);
    const dy = clamp(next.dy, -3200, 3200);
    next.dx -= dx;
    next.dy -= dy;
    if (!next.dx && !next.dy) queuedScroll = null;
    void send({ type: "scroll", x: next.x, y: next.y, dx, dy }, frame);
  }

  function scroll(expected: DisplayFrame, { x, y, dx, dy }: ScrollInput): void {
    if (
      desktop ||
      !alive ||
      !visible ||
      paused ||
      !opened ||
      (!dx && !dy) ||
      (writing && writeType !== "scroll") ||
      (frame && !sameSurface(expected, frame))
    ) {
      return;
    }
    if (
      !queuedScroll ||
      queuedScroll.x !== x ||
      queuedScroll.y !== y ||
      !sameSurface(queuedScroll.expected, expected)
    ) {
      queuedScroll = { expected, x, y, dx: 0, dy: 0 };
    }
    queuedScroll.dx += dx;
    queuedScroll.dy += dy;
    if (!queuedScroll.dx && !queuedScroll.dy) {
      cancelScroll();
      return;
    }
    // Coalesce moves within one display tick. Ongoing writes drain the still
    // unsent movement once their next authenticated frame is available.
    if (!scrollTimer) {
      scrollTimer = setTimeout(() => {
        scrollTimer = null;
        flushScroll();
      }, 16);
    }
  }

  function resize(): void {
    if (!frame || !alive || !visible || writing || paused) return;
    const size = displaySize();
    if (needsResize(size)) {
      void send({ type: "resize", ...size }, frame, "resize");
    }
  }

  async function open(): Promise<void> {
    try {
      const body: Record<string, unknown> = { id, ...viewportSize(stage) };
      if (tool === "browser" && initialURL) body.url = initialURL;
      if (tool === "claude") body.url = "https://claude.ai/";
      const result = await request<DisplayFrame>("/open", { body });
      if (result?.id !== id) throw new Error("主机未确认这次画面连接。");
      if (tool === "browser" && typeof result.home_notice === "string") {
        homeNotice = result.home_notice;
      }
      actionFrame = !desktop && result.action_frame === true;
      opened = true;
      mayExist = true;
      void readFrame();
    } catch (error) {
      const status = errorStatus(error);
      mayExist = !status || status >= 500;
      if (alive) failure(error, "open");
    } finally {
      opening = false;
      if (!alive) void closeRemote();
    }
  }

  const observer = new ResizeObserver(() => {
    // Rotation/keyboard animations can report several intermediate sizes.
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(resize, 160);
  });
  let resizeTimer: ReturnType<typeof setTimeout> | undefined;
  observer.observe(stage);

  if (start) {
    void open();
  } else {
    // History navigation or a page reload resumes the known session by read.
    // A new host browser always requires another explicit open gesture.
    opened = true;
    opening = false;
    mayExist = true;
    void readFrame();
  }

  return {
    send,
    canSend,
    scroll,
    cancelScroll,
    setWide(enabled: boolean) {
      wideMode = Boolean(enabled);
      resize();
    },
    async navigate(url: string) {
      if (!alive || !visible || !opened || paused) {
        throw new Error("请先恢复远程画面，再前往网址。");
      }
      if (awaitingResizeFrame && !pendingAddress) {
        return new Promise((resolve) => {
          pendingAddress = { url, resolve };
        });
      }
      if (writing || !frame || pendingAddress) {
        throw new Error("上一项操作尚未完成，请稍后再次前往。");
      }
      return send({ type: "navigate", url }, frame);
    },
    offline() {
      if (!alive) return;
      generation++;
      cancelRead();
      clearTimeout(resizeTimer);
      failure(
        new Error("网络已断开，恢复后请重新读取画面。"),
        writing && writeType !== "resize" ? "action" : "frame",
      );
    },
    refresh() {
      if (!opened || !alive || !visible) return;
      paused = false;
      waitingSince = 0;
      publish({});
      void readFrame();
    },
    visibility(active: boolean) {
      if (active === visible) return;
      visible = active;
      if (!visible) {
        generation++;
        cancelScroll();
        discardAddress();
        cancelRead();
        clearTimeout(resizeTimer);
        frame = null;
        if (alive) update({});
      } else if (alive) {
        if (!opened && !opening) publish({ error: "远程画面未连接。", reopen: true });
        else if (paused) publish({ error: "请重新读取远程画面。", reopen: !opened });
        else void readFrame();
      }
    },
    close() {
      if (!alive) return;
      alive = false;
      generation++;
      cancelScroll();
      discardAddress();
      cancelRead();
      clearTimeout(resizeTimer);
      observer.disconnect();
      frame = null;
      lifetime.abort();
      // If opening is still in flight, its finally sends close after the
      // server has processed open. An early close could miss the new session.
      if (!opening) void closeRemote();
    },
  };
}
