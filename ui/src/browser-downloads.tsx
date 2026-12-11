import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDownToLine, File as FileIcon, FolderOpen, Save, X } from "lucide-react";
import {
  type RefObject,
  useCallback,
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
import {
  TONE_ICON_STROKE,
  ToneAlert,
  ToneBadge,
  type ToneBadgeTone,
  ToneButton,
  ToneEmptyState,
  ToneGlass,
  TonePortal,
  ToneProgressiveBlur,
} from "./components/tone";
import { isKeyboardModality } from "./focus-modality";
import { BTN_MENU_ITEM } from "./panel-ui";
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
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** When true, hide the toolbar trigger while there are no active or unread downloads. */
  hideTriggerWhenIdle?: boolean;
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
  open: controlledOpen,
  onOpenChange,
  hideTriggerWhenIdle = false,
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
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const isControlled = controlledOpen !== undefined;
  const open = isControlled ? controlledOpen : uncontrolledOpen;
  const setOpen = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      const resolved = typeof next === "function" ? next(open) : next;
      if (!isControlled) setUncontrolledOpen(resolved);
      onOpenChange?.(resolved);
    },
    [isControlled, onOpenChange, open],
  );
  const [seenLiveIds, setSeenLiveIds] = useState<string[]>([]);
  const [savingId, setSavingId] = useState("");
  const [retryingId, setRetryingId] = useState("");

  useNativeOverlayMask(open);

  useEffect(() => {
    if (!open || activeDownloads.length === 0) return;
    setSeenLiveIds((prev) => {
      const missing = activeDownloads.filter((item) => !prev.includes(item.id)).map((i) => i.id);
      return missing.length > 0 ? [...prev, ...missing] : prev;
    });
  }, [open, activeDownloads]);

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
    const restoreFocusOnCommand = () => {
      const topmost = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"]')].at(
        -1,
      );
      if (topmost === content) {
        closeWithFocus(isKeyboardModality());
      }
    };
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
  }, [open, anchorRef, setOpen]);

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
  const hasActiveTask = activeDownloads.some(
    (item) =>
      item.state === "downloading" ||
      item.state === "saving" ||
      item.state === "failed" ||
      Boolean(item.openError),
  );
  const hasUnreadLiveItem = activeDownloads.some((item) => !seenLiveIds.includes(item.id));
  const showTrigger = !hideTriggerWhenIdle || open || hasActiveTask || hasUnreadLiveItem;

  const labels: Record<string, string> = {
    downloading: "正在下载",
    saving: "正在保存到本机",
    saved: "已保存到本机",
    failed: "保存失败",
    canceled: "下载已取消",
  };
  const badgeToneFor = (item: DownloadItem): ToneBadgeTone => {
    if (item.localSaved || item.state === "saved") return "success";
    if (item.state === "failed" || item.openError) return "danger";
    if (item.state === "downloading" || item.state === "saving") return "info";
    return "neutral";
  };

  return (
    <>
      {showTrigger &&
        (menu ? (
          <button
            type="button"
            ref={trigger}
            className={`${BTN_MENU_ITEM} browser-menu-item browser-download-button flex-none`}
            role="menuitem"
            aria-label="浏览器下载"
            aria-haspopup="dialog"
            aria-expanded={open}
            aria-controls={open ? panelId : undefined}
            title={failed ? "有下载需要处理，点击查看" : "下载文件"}
            onClick={() => setOpen((value) => !value)}
          >
            <ArrowDownToLine size={16} strokeWidth={TONE_ICON_STROKE} />
            <span>下载</span>
          </button>
        ) : (
          <ToneButton
            ref={trigger}
            variant="ghost"
            size="icon-sm"
            className="browser-download-button relative h-[26px] w-[26px] flex-none rounded-[7px] text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)] aria-[expanded=true]:bg-[var(--tone-bg-active)] aria-[expanded=true]:text-[var(--tone-ink)]"
            aria-label="浏览器下载"
            aria-haspopup="dialog"
            aria-expanded={open}
            aria-controls={open ? panelId : undefined}
            title={failed ? "有下载需要处理，点击查看" : "下载文件"}
            onClick={() => setOpen((value) => !value)}
          >
            <ArrowDownToLine size={13.5} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
            {failed && (
              <span
                className="browser-download-warning absolute top-[3px] right-[3px] h-[5px] w-[5px] rounded-full bg-[var(--tone-danger)]"
                aria-hidden="true"
              />
            )}
          </ToneButton>
        ))}
      {open && (
        <TonePortal>
          <ToneGlass
            as="section"
            ref={panel}
            id={panelId}
            tabIndex={-1}
            tier="floating"
            rounded="xl"
            className="browser-download-panel tone-focus fixed top-11 right-2.5 z-40 flex w-[min(340px,calc(100vw-20px))] flex-col overflow-hidden"
            role="dialog"
            aria-label="下载文件"
            data-browser-dialog
          >
            <header className="browser-download-heading flex flex-none items-center justify-between border-b border-[var(--tone-border-subtle)] px-3 py-2 pr-2.5">
              <h2 className="m-0 text-[15px] font-semibold tracking-[-0.015em] text-[var(--tone-ink)]">
                下载
              </h2>
              <ToneButton
                variant="ghost"
                size="icon-sm"
                className="h-7 w-7 text-[var(--tone-ink-muted)]"
                aria-label="关闭面板"
                title="关闭下载"
                onClick={() => {
                  setOpen(false);
                  if (isKeyboardModality()) {
                    (anchorRef?.current || trigger.current)?.focus();
                  }
                }}
              >
                <X size={15} strokeWidth={TONE_ICON_STROKE} />
              </ToneButton>
            </header>
            <div className="browser-download-list tone-scrollbar relative max-h-[420px] min-h-0 space-y-0.5 overflow-auto overscroll-contain p-1.5">
              {!items.length && (
                <ToneEmptyState
                  compact
                  icon={
                    <ArrowDownToLine size={18} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                  }
                  title="暂无下载"
                  className="browser-download-empty bg-transparent py-6"
                />
              )}
              {items.map((item) => {
                const statusLabel = item.localSaved
                  ? "已保存到本机"
                  : (item.state && labels[item.state]) || "状态待确认";
                const percentSuffix =
                  item.state === "downloading" &&
                  typeof item.totalBytes === "number" &&
                  item.totalBytes > 0
                    ? ` · ${Math.min(100, Math.floor(((item.receivedBytes || 0) / item.totalBytes) * 100))}%`
                    : "";
                const alwaysShowActions = Boolean(
                  item.retryable ||
                  item.state === "failed" ||
                  item.openError ||
                  savingId === item.id ||
                  retryingId === item.id,
                );
                return (
                  <article
                    key={item.id}
                    className="browser-download-item group/dl-item relative flex gap-2.5 rounded-lg p-2 transition-colors duration-[var(--tone-dur-instant)] hover:bg-[var(--tone-bg-hover)]/65"
                  >
                    <FileIcon
                      size={16}
                      strokeWidth={TONE_ICON_STROKE}
                      className="browser-download-file-icon mt-0.5 flex-none text-[var(--tone-ink-muted)]"
                      aria-hidden="true"
                    />
                    <div className="browser-download-content min-w-0 flex-1 space-y-1">
                      <strong
                        className="block truncate text-sm font-medium text-[var(--tone-ink)]"
                        title={item.name}
                      >
                        {item.name}
                      </strong>
                      <div className="download-status flex flex-wrap items-center gap-1.5">
                        <ToneBadge
                          tone={badgeToneFor(item)}
                          variant="soft"
                          className="download-state flex-none"
                        >
                          {statusLabel}
                          {percentSuffix}
                        </ToneBadge>
                        {item.path && (
                          <span
                            className="download-path truncate font-mono text-xs text-[var(--tone-ink-faint)] select-text"
                            title={item.path}
                          >
                            {item.path}
                          </span>
                        )}
                      </div>
                      {item.state === "downloading" && (
                        <progress
                          className="my-1 block h-[4px] w-full overflow-hidden rounded-full accent-[var(--tone-accent)]"
                          aria-label={`${item.name} 下载进度`}
                          value={
                            item.totalBytes && item.totalBytes > 0 ? item.receivedBytes : undefined
                          }
                          max={item.totalBytes && item.totalBytes > 0 ? item.totalBytes : 1}
                        />
                      )}
                      {item.error && (
                        <ToneAlert tone="danger" role="status" className="px-2.5 py-1.5 text-xs">
                          {item.error}
                        </ToneAlert>
                      )}
                      {item.openError && (
                        <ToneAlert tone="danger" role="status" className="px-2.5 py-1.5 text-xs">
                          {item.openError}
                        </ToneAlert>
                      )}
                      {(item.state === "saved" || item.retryable) && (
                        <div
                          className={`download-actions mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 transition-opacity duration-[var(--tone-dur-instant)] ${
                            alwaysShowActions
                              ? "opacity-100"
                              : "opacity-0 group-focus-within/dl-item:opacity-100 group-hover/dl-item:opacity-100"
                          }`}
                        >
                          {(item.state === "saved" || item.target !== "desktop") && (
                            <ToneButton
                              variant="ghost"
                              size="xs"
                              className="download-text-action h-6 px-1.5 text-xs text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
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
                              <Save size={12.5} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                              {savingId === item.id ? "正在保存…" : "另存为…"}
                            </ToneButton>
                          )}
                          {nativeAvailable() &&
                            item.state === "saved" &&
                            (
                              [
                                ["open", "打开文件"],
                                ["reveal", "在文件夹中显示"],
                              ] as const
                            ).map(([operation, label]) =>
                              operation === "reveal" ? (
                                <ToneButton
                                  key={operation}
                                  variant="ghost"
                                  size="icon-sm"
                                  className="download-reveal ml-auto h-6 w-6 text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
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
                                  <FolderOpen
                                    size={14}
                                    strokeWidth={TONE_ICON_STROKE}
                                    aria-hidden="true"
                                  />
                                </ToneButton>
                              ) : (
                                <ToneButton
                                  key={operation}
                                  variant="ghost"
                                  size="xs"
                                  className="download-text-action h-6 px-1.5 text-xs text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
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
                                  {label}
                                </ToneButton>
                              ),
                            )}
                          {item.retryable && (
                            <ToneButton
                              variant="ghost"
                              size="xs"
                              className="download-text-action h-6 px-1.5 text-xs text-[var(--tone-ink)]"
                              disabled={!ready || Boolean(savingId || retryingId)}
                              onClick={() => retryMutation.mutate(item)}
                            >
                              {retryingId === item.id ? "正在重试…" : "重试保存"}
                            </ToneButton>
                          )}
                        </div>
                      )}
                    </div>
                  </article>
                );
              })}
              {items.length > 0 && (
                <ToneProgressiveBlur edge="bottom" height={16} intensity="subtle" sticky />
              )}
            </div>
          </ToneGlass>
        </TonePortal>
      )}
    </>
  );
}
