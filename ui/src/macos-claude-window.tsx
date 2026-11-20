import {
  type ForwardedRef,
  forwardRef,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { api, native, nativeAvailable } from "./api";
import { BrowserFavorites } from "./browser-favorites";
import { BrowserUploads, type UploadRequestItem } from "./browser-uploads";
import { type DesktopStatus, DesktopToolbar, useDesktopZoom } from "./claude-desktop";
import { sendFiles } from "./file-transfer";
import {
  type ClipboardContentPayload,
  type PreparedClipboardPaste,
  prepareClipboardPaste,
  sendImage,
} from "./image-transfer";
import { createMacFrameConnection, type MacFrameConnection } from "./macos-frame-connection";
import { MacOSLogin } from "./macos-login";
import { createMacWindowConnection, type MacWindowConnection } from "./macos-window-connection";
import {
  createMacWindowInput,
  type MacWindowFrame,
  type MacWindowInputController,
} from "./macos-window-input";
import { BTN_BASE } from "./panel-ui";
import {
  type CaretRectState,
  installRemoteInput,
  type ReceiveCopyPayload,
  type RemoteInputController,
  type RemoteInputTransport,
} from "./remote-input";
import { copyGuestText } from "./shared-clipboard";
import { type ConfirmDialogOptions, type ConfirmDialogResult, useWorkspaceStore } from "./stores";
import { useWindowVisibility } from "./window-visibility";

const messages: Record<string, string> = {
  requires_gui_login: "请先登录并解锁虚拟 Mac 的图形账户。",
  screen_recording_permission: "请在虚拟 Mac 的系统授权中，允许 Workspace Window 录制屏幕。",
  accessibility_permission: "要操作窗口，请允许虚拟 Mac 中的 Workspace Window 使用辅助功能。",
  not_running: "请打开虚拟 Mac 中的应用。",
  no_visible_window: "应用尚未显示窗口，请重新打开应用。",
  identity_error: "虚拟 Mac 中的应用未通过签名检查。",
  window_changed: "活动窗口已变化，请在新画面中重试。",
  unknown_action: "客机窗口输入组件需要更新，请在环境设置中更新组件后重试。",
  input_connection_required: "窗口输入需要重新连接，请恢复画面后重试。",
  input_owned_by_another_view: "另一个连接正在操作此窗口，请等待它释放按键或拖动。",
};

class MacWindowError extends Error {
  code?: string;

  constructor(message: string, code?: string) {
    super(message);
    this.code = code;
  }
}

interface MacWindowStatus extends DesktopStatus {
  error?: string;
  surface?: string;
  persistent?: boolean;
  screen?: boolean;
  input?: boolean;
  push_frames?: boolean;
}

interface MacWindowFrameImage {
  src: string;
  window?: number;
  pid?: number;
  geometry?: string;
  width?: number;
  height?: number;
  acknowledge?: () => void;
}

interface WindowFrameReply {
  error?: string;
  unchanged?: boolean;
  sequence?: string;
  src?: string;
  mime?: string;
  image?: string;
  window?: number;
  pid?: number;
  geometry?: string;
  contentWidth?: number;
  contentHeight?: number;
  acknowledge?: () => void;
}

interface PasteLease {
  target: MacWindowFrame | null | undefined;
  epoch: number;
  transport: MacWindowInputController;
}

type PreparedWithLease = PreparedClipboardPaste & { lease?: PasteLease };

type ReceiveContentInput =
  | ClipboardContentPayload
  | Promise<ClipboardContentPayload>
  | { files?: File[]; fileSelection?: string; kind?: string };

export interface MacOSAppWindowHandle {
  focus: () => void;
  edit: (command: string) => boolean;
  copy: () => Promise<void> | undefined;
  receiveCopy: (value: ReceiveCopyPayload) => Promise<void> | undefined;
  paste: () => Promise<unknown> | undefined;
  pasteText: (text: string) => void;
  transfer: () => void;
  closeNativeTab?: () => void;
}

export interface MacOSAppWindowProps {
  browser?: boolean;
  onOpenPage?: (url: string) => Promise<boolean | unknown> | boolean | unknown;
  visible: boolean;
  keyboard?: "mac" | "native";
  remoteRef?: ForwardedRef<MacOSAppWindowHandle>;
  sidebarCollapsed?: boolean;
  onExpand?: () => void;
  onConfirm?: (options: ConfirmDialogOptions) => Promise<ConfirmDialogResult | boolean>;
  uploads?: unknown[];
  onStatus?: (message: string) => void;
  onFallback?: (text: string, message: string) => void;
}

function errorMessage(error: unknown, fallback = "操作失败"): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error || fallback);
}

async function windowRequest<T extends { error?: string } = WindowFrameReply>(
  base: string,
  action: string,
  fields: Record<string, unknown> = {},
  connection: MacWindowConnection | null = null,
): Promise<T> {
  const result = connection
    ? await connection.request<T>(action, fields)
    : await api<T>(`${base}/window`, { action, ...fields });
  if (result.error) {
    throw new MacWindowError(
      messages[result.error] || "未能读取或操作虚拟 Mac 中的应用窗口。",
      result.error,
    );
  }
  return result;
}

// Fixed-size native sign-in sheets stay at their real text size. Extend a
// uniform window background across the pane without scaling those pixels.
function matchWindowBackground(
  img: HTMLImageElement,
  pane: HTMLDivElement | null,
  canvasRef: { current: HTMLCanvasElement | null },
) {
  if (!pane) return;
  if (img.clientWidth >= pane.clientWidth - 1 && img.clientHeight >= pane.clientHeight - 1) return;
  if (!canvasRef.current) {
    canvasRef.current = document.createElement("canvas");
    canvasRef.current.width = 4;
    canvasRef.current.height = 1;
  }
  const canvas = canvasRef.current;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return;
  const w = img.naturalWidth;
  const h = img.naturalHeight;
  if (w < 16 || h < 16) return;
  (
    [
      [8, 8],
      [w - 9, 8],
      [8, h - 9],
      [w - 9, h - 9],
    ] as const
  ).forEach(([x, y], i) => {
    ctx.drawImage(img, x, y, 1, 1, i, 0, 1, 1);
  });
  const pixels = ctx.getImageData(0, 0, 4, 1).data;
  const uniform = pixels.every((value, index) => Math.abs(value - (pixels[index % 4] ?? 0)) <= 4);
  pane.style.backgroundColor =
    uniform && pixels[3] === 255 ? `rgb(${pixels[0]}, ${pixels[1]}, ${pixels[2]})` : "";
}

function MacOSAppWindowInner(
  {
    browser = false,
    onOpenPage,
    visible,
    keyboard = "mac",
    remoteRef,
    sidebarCollapsed = false,
    onExpand,
    onConfirm = async () => false,
    uploads,
    onStatus = () => {},
    onFallback = () => {},
  }: MacOSAppWindowProps,
  forwardedRef: ForwardedRef<MacOSAppWindowHandle>,
) {
  const storeUploads = useWorkspaceStore((storeState) => storeState.browser.uploads) as
    | UploadRequestItem[]
    | undefined;
  const normalizedUploads: UploadRequestItem[] | undefined = uploads?.filter(
    (item): item is UploadRequestItem =>
      Boolean(item && typeof item === "object" && "id" in item && typeof item.id === "string"),
  );
  const activeUploads = normalizedUploads ?? storeUploads ?? [];

  const appName = browser ? "Google Chrome" : "Claude Desktop";
  const base = browser ? "/macos-browser" : "/macos/claude";
  const windowVisible = useWindowVisibility();
  const screenVisible = visible && windowVisible;

  const connection = useRef<MacWindowConnection | null>(null);
  const [inputChannel, setInputChannel] = useState<MacWindowConnection | null>(null);
  const frameConnection = useRef<MacFrameConnection | null>(null);
  const [zoom, setZoom] = useDesktopZoom();
  const [state, setState] = useState<MacWindowStatus | null>(null);
  const [error, setError] = useState("");
  const [fileError, setFileError] = useState("");
  const [transferring, setTransferring] = useState(false);
  const [revision, refresh] = useState(0);
  const [image, setImage] = useState<MacWindowFrameImage | null>(null);

  const frame = useRef<MacWindowFrame | null>(null);
  const surface = useRef<HTMLImageElement | null>(null);
  const controls = useRef<{
    transport: MacWindowInputController;
    input: RemoteInputController;
  } | null>(null);
  const current = useRef({
    screenVisible,
    keyboard,
    input: state?.input,
    onStatus,
    onFallback,
    appName,
  });
  current.current = {
    screenVisible,
    keyboard,
    input: state?.input,
    onStatus,
    onFallback,
    appName,
  };
  const pane = useRef<HTMLDivElement | null>(null);
  const backgroundSample = useRef<HTMLCanvasElement | null>(null);
  const viewport = useRef<{ width: number; height: number } | null>(null);
  const picker = useRef<HTMLInputElement | null>(null);
  const pickerTarget = useRef<PasteLease | null>(null);
  const generation = useRef(0);
  const launched = useRef(false);

  const request = (actionName: string, fields: Record<string, unknown> = {}) =>
    windowRequest(base, actionName, fields, connection.current);
  const requestRef = useRef(request);
  requestRef.current = request;

  useLayoutEffect(() => {
    const element = pane.current;
    if (!visible || !element) return undefined;
    const zoomFactor = typeof zoom === "number" ? zoom : 1;
    const measure = () => {
      const { width, height } = element.getBoundingClientRect();
      viewport.current =
        width > 0 && height > 0
          ? {
              width: Math.min(2560, Math.max(320, Math.round(width / zoomFactor))),
              height: Math.min(1600, Math.max(240, Math.round(height / zoomFactor))),
            }
          : null;
      frameConnection.current?.resize(viewport.current);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => {
      observer.disconnect();
      viewport.current = null;
    };
  }, [visible, zoom]);

  useEffect(() => {
    void revision;
    if (!screenVisible) return undefined;
    if (browser) launched.current = false;
    const epoch = ++generation.current;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let currentStatus: MacWindowStatus | null = null;
    let nextStatus = 0;
    let after = "";
    let captureSize = "";
    let checkFrame = true;
    const live = () => generation.current === epoch;

    function receiveFrame(next: WindowFrameReply) {
      if (!live()) return;
      if (
        frame.current?.window !== next.window ||
        frame.current?.pid !== next.pid ||
        frame.current?.geometry !== next.geometry
      ) {
        frame.current = null;
      }
      setImage({
        src:
          next.src ||
          `data:${next.mime === "image/jpeg" ? "image/jpeg" : "image/png"};base64,${next.image || ""}`,
        window: next.window,
        pid: next.pid,
        geometry: next.geometry,
        width: next.contentWidth,
        height: next.contentHeight,
        acknowledge: next.acknowledge,
      });
      setError("");
    }

    async function poll() {
      let delay = 2200;
      try {
        if (!currentStatus || Date.now() >= nextStatus) {
          currentStatus = await windowRequest<MacWindowStatus>(
            base,
            "status",
            {},
            connection.current,
          );
          if (browser && currentStatus.surface !== "browser") {
            throw new Error("请更新 macOS 环境组件以显示 Chrome 窗口。");
          }
          checkFrame = true;
          nextStatus = Date.now() + 2200;
          if (live() && currentStatus.persistent && !connection.current) {
            connection.current = createMacWindowConnection(base);
            setInputChannel(connection.current);
          }
        }
        if (!live()) return;
        setState(currentStatus);
        // Opening this tab focuses the signed guest application. A background
        // Electron window can still be captured but cannot receive targeted input.
        if (currentStatus.installed && !launched.current) {
          launched.current = true;
          await windowRequest(base, "launch", {}, connection.current);
          nextStatus = 0;
          delay = 100;
          return;
        }
        if (currentStatus.running && currentStatus.screen) {
          if (currentStatus.push_frames && viewport.current) {
            if (!frameConnection.current) {
              frameConnection.current = createMacFrameConnection(
                receiveFrame,
                (reason) => {
                  if (!live()) return;
                  frameConnection.current = null;
                  nextStatus = 0;
                  frame.current = null;
                  setImage(null);
                  setError(
                    (reason && messages[reason]) || "未能读取虚拟 Mac 的窗口画面，请重新连接。",
                  );
                },
                base,
              );
            }
            frameConnection.current.resize(viewport.current);
            return;
          }
          const nextSize = JSON.stringify(viewport.current);
          if (nextSize !== captureSize) {
            after = "";
            captureSize = nextSize;
          }
          const next = await windowRequest<WindowFrameReply>(
            base,
            "frame",
            viewport.current
              ? {
                  after,
                  refresh: checkFrame,
                  ...viewport.current,
                  scale: Math.max(1, Math.min(2, window.devicePixelRatio || 1)),
                }
              : {},
            connection.current,
          );
          if (!live()) return;
          checkFrame = false;
          delay = currentStatus.persistent ? 50 : 350;
          if (next.unchanged) return;
          after = next.sequence || "";
          receiveFrame(next);
        } else {
          frameConnection.current?.close();
          frameConnection.current = null;
          frame.current = null;
          setImage(null);
        }
        setError("");
      } catch (caught) {
        if (!live()) return;
        connection.current?.close();
        connection.current = null;
        setInputChannel(null);
        frameConnection.current?.close();
        frameConnection.current = null;
        currentStatus = null;
        after = "";
        if (live()) {
          frame.current = null;
          setImage(null);
          setError(errorMessage(caught));
        }
      } finally {
        if (live()) timer = setTimeout(() => void poll(), delay);
      }
    }

    void poll();
    return () => {
      generation.current++;
      if (timer) clearTimeout(timer);
      frame.current = null;
      connection.current?.close();
      connection.current = null;
      setInputChannel(null);
      frameConnection.current?.close();
      frameConnection.current = null;
    };
  }, [screenVisible, revision, base, browser]);

  async function action(name: string) {
    try {
      if (name === "stop") launched.current = true;
      await request(name);
      setError("");
      refresh((count) => count + 1);
    } catch (caught) {
      setError(errorMessage(caught));
    }
  }

  useImperativeHandle(remoteRef ?? forwardedRef, () => ({
    focus: () => controls.current?.transport.focus(),
    closeNativeTab: () => {
      void controls.current?.transport
        .runKeyAction(async (send) => {
          for (const [symbol, code, down] of [
            [0xffeb, "MetaLeft", true],
            [119, "KeyW", true],
            [119, "KeyW", false],
            [0xffeb, "MetaLeft", false],
          ] as const) {
            await send(symbol, code, down);
          }
        })
        .catch((caught) => setError(errorMessage(caught)));
    },
    edit: (command: string) =>
      controls.current?.input.focused() ? controls.current.input.edit(command) : false,
    copy: () => controls.current?.input.copy(),
    receiveCopy: (_value: ReceiveCopyPayload) => undefined,
    paste: () => controls.current?.input.readAndPaste(),
    pasteText: (text: string) => controls.current?.input.paste(text),
    transfer: () => current.current.onFallback("", "可在此使用本机复制、粘贴。"),
  }));

  const receive = (
    content: ReceiveContentInput,
    lease?: PasteLease,
    prepared?: PreparedWithLease,
  ): Promise<unknown> => {
    const target = lease?.target || frame.current;
    const epoch = lease?.epoch ?? generation.current;
    const transport = lease?.transport || controls.current?.transport;
    const valid = () => Boolean(target && epoch === generation.current && transport?.valid(target));
    const readyPromise = Promise.resolve(content as ClipboardContentPayload).then(
      (value) => ({ value, error: undefined as unknown }),
      (err: unknown) => ({ value: undefined, error: err }),
    );
    if (!transport) {
      prepared?.dispose();
      return Promise.reject(new Error("窗口尚未连接，请稍后重试"));
    }
    return transport
      .run(async () => {
        const { value, error: resolvedError } = await readyPromise;
        if (resolvedError) throw resolvedError;
        if (!valid()) throw new Error("窗口已切换，请回到原窗口重新粘贴");
        const typedValue = (value || {}) as ClipboardContentPayload & { files?: File[] };
        setFileError("");
        setTransferring(true);
        if (typedValue.files || typedValue.fileSelection) {
          await sendFiles(typedValue, "desktop", "", {
            valid,
            windowTarget: target,
            onProgress: (loaded, total) =>
              current.current.onStatus(
                total ? `正在传递附件 · ${Math.floor((loaded * 100) / total)}%` : "正在传递附件…",
              ),
          });
        } else if (typedValue.png) {
          await sendImage(typedValue, "desktop", "", { prepared });
        } else if (typedValue.text) {
          await requestRef.current("text", { ...target, text: typedValue.text });
        }
        if (valid()) {
          current.current.onStatus(
            typedValue.text
              ? "已粘贴"
              : `附件已交给 ${current.current.appName}，请在应用中确认上传结果`,
          );
        }
      })
      .finally(() => {
        prepared?.dispose();
        setTransferring(false);
      });
  };
  const receiveRef = useRef(receive);
  receiveRef.current = receive;

  const hasWindowImage = Boolean(image);
  useEffect(() => {
    void hasWindowImage;
    void image?.geometry;
    void image?.pid;
    void image?.window;
    if (
      !screenVisible ||
      !state?.input ||
      !surface.current ||
      !pane.current ||
      (state.persistent && !inputChannel)
    ) {
      return undefined;
    }
    const inputRequest = (actionName: string, fields: Record<string, unknown> = {}) =>
      windowRequest(base, actionName, fields, inputChannel);
    const transport = createMacWindowInput({
      element: surface.current,
      frame: () => frame.current,
      active: () =>
        Boolean(current.current.screenVisible && current.current.input && frame.current),
      request: inputRequest,
      onError: setError,
    });
    const preparePaste = (): PreparedWithLease => {
      const lease: PasteLease = {
        target: transport.target(),
        epoch: generation.current,
        transport,
      };
      return Object.assign(
        prepareClipboardPaste("desktop", "", {
          windowTarget: lease.target,
          valid: () => transport.valid(lease.target),
        }),
        { lease },
      );
    };
    const remoteTransport: RemoteInputTransport = {
      events: transport.events,
      setKeyboardTarget: (target) => transport.setKeyboardTarget(target),
      sendKey: (keysym, code, down = true) => transport.sendKey(keysym, code, down),
      focus: () => transport.focus(),
      pasteText: (text) => transport.pasteText(text),
      runKeyAction: (fn) => transport.runKeyAction((sendKey) => fn(sendKey)),
    };
    const input = installRemoteInput(remoteTransport, pane.current, {
      mode: () => current.current.keyboard,
      guestPlatform: () => "darwin",
      systemClipboard: () => true,
      copyText: (sendCopy, valid) =>
        copyGuestText({
          request: (value) => api("/clipboard/copy", value),
          sendCopy,
          valid,
        }),
      surface: () => surface.current,
      inputLabel: `向 ${current.current.appName} 输入`,
      tabId: () =>
        frame.current
          ? `${frame.current.pid}:${frame.current.window}:${frame.current.geometry}`
          : "",
      isActive: () =>
        Boolean(current.current.screenVisible && current.current.input && frame.current),
      onStatus: (text) => current.current.onStatus(text),
      onFallback: (...values) => current.current.onFallback(...values),
      insertText: (text) => transport.send("text", { text }),
      caretRect: (session) =>
        windowRequest<CaretRectState & { error?: string }>(
          base,
          "ime",
          { ...frame.current, mode: "status", session },
          inputChannel,
        ).catch((caught) => {
          if (caught instanceof MacWindowError && caught.code === "unknown_action") {
            setError(caught.message);
          }
          return { available: false };
        }),
      insertComposition: (_, value) =>
        transport.send<{ available?: boolean }>("ime", { ...value }).then((result) => {
          if (value.mode !== "cancel" && !result.available) {
            throw new Error("输入位置已变化，请重新输入");
          }
          return result;
        }),
      preparePaste,
      pasteContent: (content, prepared) =>
        receiveRef.current(
          content,
          (prepared as PreparedWithLease | undefined)?.lease || {
            target: transport.target(),
            epoch: generation.current,
            transport,
          },
          prepared as PreparedWithLease | undefined,
        ),
    });
    controls.current = { transport, input };
    return () => {
      input.dispose();
      transport.dispose();
      if (controls.current?.transport === transport) controls.current = null;
    };
  }, [
    base,
    screenVisible,
    state?.input,
    state?.persistent,
    inputChannel,
    hasWindowImage,
    image?.geometry,
    image?.pid,
    image?.window,
  ]);

  const fileFailure = (caught: unknown) => {
    const message = errorMessage(caught);
    setFileError(message);
    onStatus(message);
  };

  async function chooseFiles() {
    if (!controls.current?.transport) {
      fileFailure(new Error("窗口尚未连接，请稍后重试"));
      return;
    }
    const lease: PasteLease = {
      target: frame.current,
      epoch: generation.current,
      transport: controls.current.transport,
    };
    if (!nativeAvailable()) {
      pickerTarget.current = lease;
      picker.current?.click();
      return;
    }
    try {
      const selected = await native<{ canceled?: boolean; fileSelection?: string }>(
        "chooseUploadFiles",
        { multiple: true },
      );
      if (!selected.canceled) {
        await receive({ fileSelection: selected.fileSelection, kind: "paste" }, lease);
      }
    } catch (caught) {
      fileFailure(caught);
    }
  }

  if (!visible) return null;

  return (
    <section
      className="claude-desktop-view mac-claude h-full flex flex-col min-h-0"
      aria-label={`虚拟 Mac 中的 ${appName}`}
    >
      {(browser || !nativeAvailable()) && (
        <BrowserUploads requests={activeUploads} onStatus={onStatus} />
      )}
      <DesktopToolbar
        title={appName}
        desktop={state}
        platform="macOS"
        zoom={zoom}
        setZoom={setZoom}
        onConfirm={onConfirm}
        onStop={browser ? undefined : () => void action("stop")}
        refresh={() => refresh((n) => n + 1)}
        sidebarCollapsed={sidebarCollapsed}
        onExpand={onExpand}
      >
        {browser && (
          <BrowserFavorites
            ready={Boolean(state?.installed)}
            onOpen={onOpenPage || (() => false)}
          />
        )}
        <MacOSLogin />
        {!browser && (
          <button
            type="button"
            className={BTN_BASE}
            disabled={!state?.input || !image || transferring}
            onClick={() => void chooseFiles()}
          >
            添加附件
          </button>
        )}
        {!browser && (
          <input
            ref={picker}
            type="file"
            multiple
            hidden
            aria-label="选择 Claude 附件"
            onChange={(event) => {
              const files = Array.from(event.target.files || []);
              event.target.value = "";
              if (files.length) {
                void receive({ files, kind: "paste" }, pickerTarget.current || undefined).catch(
                  fileFailure,
                );
              }
            }}
          />
        )}
        {(!state?.running || error) && (
          <button
            type="button"
            className={BTN_BASE}
            onClick={() => void action("launch")}
            disabled={!state?.installed}
          >
            {state?.running ? "重新连接应用" : "打开应用"}
          </button>
        )}
        {state?.installed && !state.screen && (
          <button type="button" className={BTN_BASE} onClick={() => void action("request-screen")}>
            授权窗口画面
          </button>
        )}
        {state?.installed && !state.input && (
          <button type="button" className={BTN_BASE} onClick={() => void action("request-input")}>
            授权键鼠
          </button>
        )}
      </DesktopToolbar>
      {error && (
        <p
          className="mac-claude-banner m-0 px-3 py-[5px] text-sm text-danger bg-chrome border-b border-line"
          role="alert"
        >
          {error}
        </p>
      )}
      {fileError && (
        <p
          className="mac-claude-banner m-0 px-3 py-[5px] text-sm text-danger bg-chrome border-b border-line"
          role="alert"
        >
          {fileError}
        </p>
      )}
      {state && !state.installed && (
        <p className="mac-claude-banner m-0 px-3 py-[5px] text-sm text-muted bg-chrome border-b border-line">
          此虚拟 Mac 尚未安装 {appName}。
        </p>
      )}
      {state?.running && !state.screen && (
        <p className="mac-claude-banner m-0 px-3 py-[5px] text-sm text-muted bg-chrome border-b border-line">
          {messages.screen_recording_permission}
        </p>
      )}
      {state?.running && state.screen && !state.input && (
        <p className="mac-claude-banner m-0 px-3 py-[5px] text-sm text-muted bg-chrome border-b border-line">
          {messages.accessibility_permission}
        </p>
      )}
      <div
        ref={pane}
        className="mac-claude-frame flex-1 min-h-0 min-w-0 overflow-hidden bg-paper flex items-center justify-center relative [container-type:size] [&_.mac-claude-typing]:absolute [&_.mac-claude-typing]:w-px [&_.mac-claude-typing]:h-px [&_.mac-claude-typing]:bottom-0 [&_.mac-claude-typing]:left-0 [&_.mac-claude-typing]:opacity-0"
        style={{ ["--desktop-zoom" as string]: zoom }}
      >
        {image && (
          <img
            ref={surface}
            key={image.geometry || `${image.pid}-${image.window}`}
            alt={`${appName} 客机窗口`}
            src={image.src}
            draggable={false}
            className="block max-w-full max-h-full w-[min(100%,calc(var(--frame-width,600px)*var(--desktop-zoom,1)),calc(100cqh*var(--frame-aspect,1)))] h-auto object-contain select-none"
            onLoad={(event) => {
              const img = event.currentTarget;
              const width = image.width || img.naturalWidth;
              const height = image.height || img.naturalHeight;
              img.style.setProperty("--frame-width", `${width}px`);
              img.style.setProperty("--frame-aspect", String(width / height));
              frame.current = {
                window: image.window || 0,
                pid: image.pid || 0,
                geometry: image.geometry,
                surface: browser ? "browser" : undefined,
              };
              matchWindowBackground(img, pane.current, backgroundSample);
              image.acknowledge?.();
            }}
            onError={() => {
              frameConnection.current?.close();
              frameConnection.current = null;
              frame.current = null;
              setImage(null);
              setError("窗口画面无法解码，请重新连接。");
            }}
          />
        )}
      </div>
    </section>
  );
}

export const MacOSAppWindow = forwardRef<MacOSAppWindowHandle, MacOSAppWindowProps>(
  MacOSAppWindowInner,
);
