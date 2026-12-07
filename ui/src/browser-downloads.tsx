import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDownToLine, File as FileIcon, FolderOpen, Save, X } from "lucide-react";
import {
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { api, native, nativeAvailable } from "./api";
import type { ControlDownloadsPayload } from "./api/control-ws";
import { queryKeys } from "./api/query-client";
import { ToneGlassSurface, TonePortal, ToneProgressiveBlur } from "./components/tone";
import { isKeyboardModality } from "./focus-modality";
import { BTN_ICON, BTN_MENU_ITEM, GLASS_ELEVATED } from "./panel-ui";
import { runtimeURL, useNativeOverlayMask, useWorkspaceStore } from "./stores";

export interface DownloadItem {
  id: string;
  name: string;
  target?: string;
  state?: string;
  startedAt?: string;
  error?: string;
  openError?: string;
  retryable?: boolean;
  path?: string;
  totalBytes?: number;
  receivedBytes?: number;
  localSaved?: boolean;
}

export interface BrowserDownloadsProps {
  downloads?: DownloadItem[];
  ready?: boolean;
  onStatus: (message: string) => void;
  menu?: boolean;
  anchorRef?: RefObject<HTMLButtonElement | null>;
}

async function saveDownload(item: DownloadItem): Promise<unknown> {
  if (!nativeAvailable()) {
    const link = document.createElement("a");
    link.href = runtimeURL(`/browser/files/downloads/${encodeURIComponent(item.id)}/content`);
    link.download = item.name;
    link.click();
    return undefined;
  }
  const result = await native<{ path?: string }>("saveBrowserDownload", {
    id: item.id,
    name: item.name,
  });
  if (result?.path) {
    window.dispatchEvent(new CustomEvent("cage-download-saved", { detail: result }));
  }
  return result;
}

function isWindowActiveForAutoSave(): boolean {
  if (typeof document !== "undefined" && document.visibilityState === "hidden") {
    return false;
  }
  const cageVisible =
    typeof window !== "undefined"
      ? (window as { cageWindowVisible?: boolean }).cageWindowVisible
      : undefined;
  if (cageVisible === false) {
    return false;
  }
  if (cageVisible === true) {
    // Single-window native desktop shells explicitly report visibility via cageWindowVisible.
    // While CageNativeInput (VNC canvas) holds firstResponder, document.hasFocus() is false
    // even though the user is actively interacting with the window.
    return true;
  }
  if (typeof document !== "undefined" && typeof document.hasFocus === "function") {
    return document.hasFocus();
  }
  return true;
}

export function useDownloadNotifications(
  downloads: DownloadItem[] = [],
  onStatus: (message: string) => void,
  uploading = false,
): void {
  const previous = useRef(new Map<string, { state?: string; openError?: string }>());
  const mountedAt = useRef(Date.now());
  const observed = useRef(new Set<string>());
  const prompted = useRef(new Set<string>());
  const queue = useRef(Promise.resolve());
  const onStatusRef = useRef(onStatus);
  onStatusRef.current = onStatus;
  const [activationTick, setActivationTick] = useState(0);

  useEffect(() => {
    const onActivate = () => {
      if (isWindowActiveForAutoSave()) {
        setActivationTick((value) => value + 1);
      }
    };
    window.addEventListener("focus", onActivate);
    window.addEventListener("cage-window-visibility", onActivate);
    document.addEventListener("visibilitychange", onActivate);
    return () => {
      window.removeEventListener("focus", onActivate);
      window.removeEventListener("cage-window-visibility", onActivate);
      document.removeEventListener("visibilitychange", onActivate);
    };
  }, []);

  useEffect(() => {
    void activationTick;
    for (const item of downloads) {
      if (
        (item.state && ["downloading", "saving"].includes(item.state)) ||
        (item.target === "desktop" &&
          item.startedAt &&
          Date.parse(item.startedAt) >= mountedAt.current)
      ) {
        observed.current.add(item.id);
      }
      if (item.state === "failed" && previous.current.get(item.id)?.state !== "failed") {
        onStatusRef.current(`「${item.name}」未能保存：${item.error || "请在下载列表中重试"}`);
      }
      if (
        item.target === "desktop" &&
        observed.current.has(item.id) &&
        previous.current.get(item.id)?.state !== item.state
      ) {
        if (item.state === "downloading") {
          onStatusRef.current(`正在下载「${item.name}」`);
        }
        if (item.state === "saved") {
          onStatusRef.current(`「${item.name}」已保存到下载暂存目录`);
        }
      }
      if (item.openError && previous.current.get(item.id)?.openError !== item.openError) {
        onStatusRef.current(`「${item.name}」${item.openError}`);
      }
      if (
        nativeAvailable() &&
        !uploading &&
        observed.current.has(item.id) &&
        !prompted.current.has(item.id) &&
        (item.state === "saved" ||
          (item.target !== "desktop" && item.state === "failed" && item.retryable))
      ) {
        if (!isWindowActiveForAutoSave()) {
          continue;
        }
        prompted.current.add(item.id);
        queue.current = queue.current
          .then(() => saveDownload(item))
          .catch((error) => {
            onStatusRef.current(error instanceof Error ? error.message : String(error));
          }) as Promise<void>;
      }
    }
    previous.current = new Map(
      downloads.map((item) => [item.id, { state: item.state, openError: item.openError }]),
    );
  }, [downloads, uploading, activationTick]);
}

export function BrowserDownloads({
  downloads,
  ready = false,
  onStatus,
  menu = false,
  anchorRef,
}: BrowserDownloadsProps) {
  const queryClient = useQueryClient();
  const { data: wsDownloads } = useQuery<ControlDownloadsPayload>({
    queryKey: queryKeys.browser.downloads(),
    queryFn: () => ({}),
    enabled: false,
  });
  const storeDownloads = useWorkspaceStore((state) => state.browser.downloads) as
    | DownloadItem[]
    | undefined;
  const wsDownloadItems = Array.isArray(wsDownloads?.downloads)
    ? (wsDownloads.downloads as DownloadItem[])
    : undefined;
  const activeDownloads =
    downloads ?? (wsDownloadItems !== undefined ? wsDownloadItems : storeDownloads) ?? [];

  const panelId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLElement>(null);
  const [open, setOpen] = useState(false);
  const [savingId, setSavingId] = useState("");
  const [retryingId, setRetryingId] = useState("");

  useNativeOverlayMask(open);

  const savedQueryKey = useMemo(() => [...queryKeys.browser.downloads(), "saved"] as const, []);
  const { data: saved = [] } = useQuery<DownloadItem[]>({
    queryKey: savedQueryKey,
    queryFn: async () => {
      try {
        const value = await api<unknown>("/browser/files/saved");
        return Array.isArray(value) ? (value as DownloadItem[]) : [];
      } catch {
        return [];
      }
    },
    staleTime: 0,
    retry: false,
  });

  useEffect(() => {
    void open;
    void queryClient.invalidateQueries({ queryKey: savedQueryKey });
    const refresh = () => {
      void queryClient.invalidateQueries({ queryKey: savedQueryKey });
    };
    window.addEventListener("cage-download-saved", refresh);
    return () => window.removeEventListener("cage-download-saved", refresh);
  }, [open, queryClient, savedQueryKey]);

  useLayoutEffect(() => {
    if (!open) return undefined;
    const content = panel.current;
    if (!content) return undefined;
    const anchor = anchorRef?.current || trigger.current;
    const closeWithFocus = (restoreFocus: boolean) => {
      setOpen(false);
      if (restoreFocus) anchor?.focus();
    };
    const restoreFocusOnCommand = () => closeWithFocus(isKeyboardModality());
    const position = () => {
      const toolbar = anchor?.closest(".navigation-row");
      const bounds = toolbar?.getBoundingClientRect();
      const width = content.getBoundingClientRect().width;
      const top = Math.min(bounds ? bounds.bottom + 8 : 56, Math.max(12, window.innerHeight - 160));
      content.style.top = `${top}px`;
      content.style.left = `${Math.max(12, Math.min((bounds?.right || window.innerWidth) - width - 12, window.innerWidth - width - 12))}px`;
      content.style.maxHeight = `${Math.max(0, window.innerHeight - top - 12)}px`;
    };
    position();
    if (isKeyboardModality()) {
      (content.querySelector("button") ?? content).focus();
    } else {
      content.focus();
    }
    const dismiss = (event: Event) => {
      const target = event.target instanceof Node ? event.target : null;
      if (!content.contains(target) && !anchor?.contains(target)) {
        setOpen(false);
      }
    };
    const key = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      closeWithFocus(true);
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("focusin", dismiss);
    document.addEventListener("keydown", key, true);
    document.addEventListener("cage-close-modal", restoreFocusOnCommand);
    window.addEventListener("resize", position);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("focusin", dismiss);
      document.removeEventListener("keydown", key, true);
      document.removeEventListener("cage-close-modal", restoreFocusOnCommand);
      window.removeEventListener("resize", position);
    };
  }, [open, anchorRef]);

  const retryMutation = useMutation({
    mutationFn: (item: DownloadItem) =>
      api(item.target === "desktop" ? "/input/files/download-retry" : "/browser/download-retry", {
        id: item.id,
        ...(item.target === "desktop" ? { target: "desktop" } : {}),
      }),
    onMutate: (item) => setRetryingId(item.id),
    onError: (err) => onStatus(err instanceof Error ? err.message : String(err)),
    onSettled: () => setRetryingId(""),
  });

  const items: DownloadItem[] = activeDownloads.map((item) => {
    const local = saved.find((entry) => entry.id === item.id);
    return local
      ? {
          ...item,
          ...local,
          localSaved: true,
          state: "saved",
          retryable: false,
          error: "",
        }
      : item;
  });
  for (const item of saved) {
    if (!items.some((entry) => entry.id === item.id)) {
      items.push({ ...item, localSaved: true, state: "saved" });
    }
  }
  const failed = items.some((item) => item.state === "failed" || item.openError);
  const labels: Record<string, string> = {
    downloading: "正在下载",
    saving: "正在保存到本机",
    saved: "已保存到本机",
    failed: "保存失败",
    canceled: "下载已取消",
  };

  return (
    <>
      <button
        type="button"
        ref={trigger}
        className={
          menu
            ? `${BTN_MENU_ITEM} browser-menu-item browser-download-button flex-none`
            : `${BTN_ICON} browser-download-button relative flex-none aria-[expanded=true]:bg-[var(--tone-bg-selected)]`
        }
        role={menu ? "menuitem" : undefined}
        aria-label="浏览器下载"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        title={failed ? "有下载需要处理，点击查看" : "下载文件"}
        onClick={() => setOpen((value) => !value)}
      >
        <ArrowDownToLine size={16} strokeWidth={1.5} />
        {failed && !menu && (
          <span
            className="browser-download-warning absolute top-[3px] right-[3px] w-[5px] h-[5px] rounded-full bg-[var(--tone-danger)]"
            aria-hidden="true"
          />
        )}
        {menu && <span>下载</span>}
      </button>
      {open && (
        <TonePortal>
          <ToneGlassSurface
            as="section"
            ref={panel}
            id={panelId}
            tabIndex={-1}
            variant="elevated"
            rounded="xl"
            className={`browser-download-panel ${GLASS_ELEVATED} fixed z-40 top-11 right-2.5 flex flex-col w-[min(340px,calc(100vw-20px))] border-[var(--tone-border-strong)] overflow-hidden focus:outline-none`}
            role="dialog"
            aria-label="下载文件"
            data-browser-dialog
          >
            <header className="browser-download-heading flex items-center justify-between flex-none px-3 py-2 pr-2.5 border-b border-[var(--tone-border)]">
              <h2 className="m-0 text-[15px] font-semibold tracking-[-0.015em] text-[var(--tone-ink)]">
                下载
              </h2>
              <button
                type="button"
                className={BTN_ICON}
                aria-label="关闭面板"
                title="关闭下载"
                onClick={() => {
                  setOpen(false);
                  if (isKeyboardModality()) {
                    (anchorRef?.current || trigger.current)?.focus();
                  }
                }}
              >
                <X size={15} strokeWidth={1.5} />
              </button>
            </header>
            <div className="browser-download-list relative max-h-[420px] min-h-0 overflow-auto dh-overscroll-contain px-1.5 py-1">
              {!items.length && (
                <div className="browser-download-empty grid justify-items-center gap-1.5 px-3.5 py-6 text-[var(--tone-ink-muted)]">
                  <ArrowDownToLine size={20} strokeWidth={1.5} />
                  <strong className="text-[var(--tone-ink)] text-sm font-medium">暂无下载</strong>
                </div>
              )}
              {items.map((item) => (
                <article
                  key={item.id}
                  className="browser-download-item relative flex gap-2.5 p-2 border-b border-[var(--tone-border-subtle)] last:border-b-0 [&_p]:my-0.5 [&_p]:text-xs [&_p]:text-[var(--tone-ink-muted)] [&_p]:break-words"
                >
                  <FileIcon
                    size={16}
                    strokeWidth={1.5}
                    className="browser-download-file-icon flex-none mt-0.5 text-[var(--tone-ink-muted)]"
                    aria-hidden="true"
                  />
                  <div className="browser-download-content flex-1 min-w-0">
                    <strong
                      className="block truncate text-sm font-medium text-[var(--tone-ink)]"
                      title={item.name}
                    >
                      {item.name}
                    </strong>
                    <p className="download-status flex items-baseline gap-1.5 font-sans tone-tabular tabular-nums">
                      <span className="download-state flex-none">
                        {item.localSaved
                          ? "已保存到本机"
                          : (item.state && labels[item.state]) || "状态待确认"}
                        {item.state === "downloading" &&
                          typeof item.totalBytes === "number" &&
                          item.totalBytes > 0 &&
                          ` · ${Math.min(100, Math.floor(((item.receivedBytes || 0) / item.totalBytes) * 100))}%`}
                      </span>
                      {item.path && (
                        <span
                          className="download-path truncate select-text text-2xs"
                          title={item.path}
                        >
                          {item.path}
                        </span>
                      )}
                    </p>
                    {item.state === "downloading" && (
                      <progress
                        className="block w-full h-[3px] my-1.5 accent-[var(--tone-accent)]"
                        aria-label={`${item.name} 下载进度`}
                        value={
                          item.totalBytes && item.totalBytes > 0 ? item.receivedBytes : undefined
                        }
                        max={item.totalBytes && item.totalBytes > 0 ? item.totalBytes : 1}
                      />
                    )}
                    {item.error && (
                      <p role="status" className="!text-[var(--tone-danger-ink)]">
                        {item.error}
                      </p>
                    )}
                    {item.openError && (
                      <p role="status" className="!text-[var(--tone-danger-ink)]">
                        {item.openError}
                      </p>
                    )}
                    {(item.state === "saved" || item.retryable) && (
                      <div className="download-actions flex items-center flex-wrap gap-x-2.5 gap-y-1 mt-1">
                        {(item.state === "saved" || item.target !== "desktop") && (
                          <button
                            type="button"
                            className="download-text-action inline-flex items-center gap-1 py-0.5 px-0 min-h-5 border-0 bg-transparent text-strong text-xs cursor-[var(--control-cursor,default)] hover:underline disabled:opacity-45"
                            disabled={Boolean(savingId || retryingId)}
                            onClick={async () => {
                              setSavingId(item.id);
                              try {
                                await saveDownload(item);
                              } catch (err) {
                                onStatus(err instanceof Error ? err.message : String(err));
                              } finally {
                                setSavingId("");
                              }
                            }}
                          >
                            <Save size={13} strokeWidth={1.5} />
                            {savingId === item.id ? "正在保存…" : "另存为…"}
                          </button>
                        )}
                        {nativeAvailable() &&
                          item.state === "saved" &&
                          (
                            [
                              ["open", "打开文件"],
                              ["reveal", "在文件夹中显示"],
                            ] as const
                          ).map(([operation, label]) => (
                            <button
                              type="button"
                              className={
                                operation === "open"
                                  ? "download-text-action inline-flex items-center gap-1 py-0.5 px-0 min-h-5 border-0 bg-transparent text-strong text-xs cursor-[var(--control-cursor,default)] hover:underline"
                                  : `${BTN_ICON} download-reveal !w-[22px] !h-[22px] !min-h-[22px] ml-auto`
                              }
                              key={operation}
                              aria-label={label}
                              title={label}
                              onClick={async () => {
                                try {
                                  await native("browserDownloadAction", {
                                    operation,
                                    id: item.id,
                                  });
                                } catch (err) {
                                  onStatus(err instanceof Error ? err.message : String(err));
                                }
                              }}
                            >
                              {operation === "reveal" ? (
                                <FolderOpen size={16} strokeWidth={1.5} />
                              ) : (
                                label
                              )}
                            </button>
                          ))}
                        {item.retryable && (
                          <button
                            type="button"
                            className="download-text-action inline-flex items-center gap-1 py-0.5 px-0 min-h-5 border-0 bg-transparent text-strong text-xs cursor-[var(--control-cursor,default)] hover:underline disabled:opacity-45"
                            disabled={!ready || Boolean(savingId || retryingId)}
                            onClick={() => retryMutation.mutate(item)}
                          >
                            {retryingId === item.id ? "正在重试…" : "重试保存"}
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                </article>
              ))}
              {items.length > 0 && (
                <ToneProgressiveBlur edge="bottom" height={16} intensity="subtle" sticky />
              )}
            </div>
          </ToneGlassSurface>
        </TonePortal>
      )}
    </>
  );
}
