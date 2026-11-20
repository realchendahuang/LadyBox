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
import { createPortal } from "react-dom";
import { ApiError, api, native, nativeAvailable } from "./api";
import type { ControlDownloadsPayload } from "./api/control-ws";
import { queryKeys } from "./api/query-client";
import { BTN_ICON, BTN_MENU_ITEM } from "./panel-ui";
import {
  assertConnection,
  getClientContext,
  isRemoteClient,
  runtimeURL,
  useWorkspaceStore,
} from "./stores";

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

export interface DesktopUploadRequest {
  id: string;
  directory?: boolean;
  kind?: string;
  multiple?: boolean;
}

export interface DesktopOpenRequest {
  id: string;
}

export interface DesktopFilesState {
  uploads: DesktopUploadRequest[];
  downloads: DownloadItem[];
  opens?: DesktopOpenRequest[];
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

  useEffect(() => {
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
        onStatusRef.current(`“${item.name}”未能保存：${item.error || "请在下载列表中重试"}`);
      }
      if (
        item.target === "desktop" &&
        observed.current.has(item.id) &&
        previous.current.get(item.id)?.state !== item.state
      ) {
        if (item.state === "downloading") {
          onStatusRef.current(`正在下载“${item.name}”，可在浏览器右上角的下载列表查看`);
        }
        if (item.state === "saved") {
          onStatusRef.current(`“${item.name}”已保存到下载暂存目录`);
        }
      }
      if (item.openError && previous.current.get(item.id)?.openError !== item.openError) {
        onStatusRef.current(`“${item.name}”${item.openError}`);
      }
      if (
        nativeAvailable() &&
        !uploading &&
        observed.current.has(item.id) &&
        !prompted.current.has(item.id) &&
        (item.state === "saved" ||
          (item.target !== "desktop" && item.state === "failed" && item.retryable))
      ) {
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
  }, [downloads, uploading]);
}

// With the Lady Box window hidden nobody can answer a file request, and every poll
// makes the guest inspect its application windows. Downloads still arrive.
function desktopFilesPollDelay(failures: number, windowVisible: boolean): number {
  return Math.min((windowVisible ? 1500 : 4500) * 2 ** Math.min(failures, 4), 15000);
}

export function useDesktopFiles(
  ready: boolean,
  onStatus: (message: string) => void,
  desktopVisible: boolean,
  windowVisible = true,
): { uploads: DesktopUploadRequest[]; downloads: DownloadItem[] } {
  const queryClient = useQueryClient();
  const connection = getClientContext().connection_id;
  const windowShown = useRef(windowVisible);
  windowShown.current = windowVisible;
  const viewVisible = useRef(desktopVisible);
  viewVisible.current = desktopVisible;
  const status = useRef(onStatus);
  status.current = onStatus;
  const failures = useRef(0);
  const handled = useRef(new Set<string>());
  const [files, setFiles] = useState<{
    uploads: DesktopUploadRequest[];
    downloads: DownloadItem[];
  }>({
    uploads: [],
    downloads: [],
  });

  const desktopQueryKey = [
    ...queryKeys.browser.downloads(),
    "desktop-requests",
    connection,
  ] as const;

  const { data: queryData, refetch } = useQuery<DesktopFilesState | null>({
    queryKey: desktopQueryKey,
    enabled: ready,
    staleTime: 0,
    retry: false,
    refetchInterval: () =>
      ready ? desktopFilesPollDelay(failures.current, windowShown.current) : false,
    queryFn: async () => {
      try {
        const value = await api<DesktopFilesState>("/input/files/desktop/requests");
        failures.current = 0;
        return {
          uploads: value.uploads || [],
          downloads: value.downloads || [],
          opens: value.opens || [],
        };
      } catch (error) {
        setFiles((previous) => ({ ...previous, uploads: [] }));
        if (failures.current === 0 && !(error instanceof ApiError && error.status === 409)) {
          status.current?.(error instanceof Error ? error.message : String(error));
        }
        failures.current++;
        return null;
      }
    },
  });

  // React immediately when Control WS delivers a `downloads` event for desktop or all targets.
  useEffect(() => {
    if (!ready) return undefined;
    const downloadsKey = JSON.stringify(queryKeys.browser.downloads());
    const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
      if (event.type !== "updated" || event.action.type !== "success") return;
      if (JSON.stringify(event.query.queryKey) !== downloadsKey) return;
      const payload = event.query.state.data as ControlDownloadsPayload | undefined;
      if (payload && (payload.target === "desktop" || payload.target === "all")) {
        void refetch();
      }
    });
    return unsubscribe;
  }, [ready, queryClient, refetch]);

  useEffect(() => {
    // A request raised while hidden should not wait out the slow interval.
    if (ready && windowVisible) {
      void refetch();
    }
  }, [ready, windowVisible, refetch]);

  useEffect(() => {
    if (!ready) {
      failures.current = 0;
      handled.current.clear();
      setFiles({ uploads: [], downloads: [] });
    }
  }, [ready]);

  useEffect(() => {
    if (!ready || !queryData) return undefined;
    let disposed = false;
    setFiles({
      uploads: queryData.uploads,
      downloads: queryData.downloads,
    });

    const processRequests = async () => {
      for (const request of queryData.uploads) {
        if (disposed || !viewVisible.current || !nativeAvailable()) break;
        if (
          request.directory ||
          (request.kind && request.kind !== "chooser") ||
          handled.current.has(request.id)
        ) {
          continue;
        }
        handled.current.add(request.id);
        const body = { target: "desktop", id: request.id };
        try {
          assertConnection(connection);
          const selection = await native<{ canceled?: boolean; fileSelection?: unknown }>(
            "chooseUploadFiles",
            { multiple: request.multiple },
          );
          assertConnection(connection);
          if (selection.canceled) {
            await api("/input/files/cancel", body);
          } else {
            await native("uploadHostFiles", { ...body, selection: selection.fileSelection });
            await api("/input/files/finish", body);
            status.current?.("所选文件已交给 Claude Desktop");
          }
        } catch (error) {
          try {
            assertConnection(connection);
            await api("/input/files/cancel", body);
          } catch {
            // Ignore secondary cancel failures when connection changed.
          }
          status.current?.(error instanceof Error ? error.message : String(error));
        }
      }

      for (const request of queryData.opens || []) {
        if (disposed || handled.current.has(request.id)) continue;
        handled.current.add(request.id);
        try {
          assertConnection(connection);
          if (!nativeAvailable()) {
            await api("/input/files/desktop/open", {
              id: request.id,
              stage: "complete",
              error: "请在 Lady Box 桌面应用中打开文件",
            });
            throw new Error("请在 Lady Box 桌面应用中打开文件，或从下载列表保存文件");
          }
          await native("desktopFileAction", { id: request.id });
        } catch (error) {
          if (!disposed) {
            status.current?.(error instanceof Error ? error.message : String(error));
          }
        }
      }
    };

    void processRequests();
    return () => {
      disposed = true;
    };
  }, [ready, queryData, connection]);

  return files;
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
    downloads ??
    (wsDownloadItems && wsDownloadItems.length > 0 ? wsDownloadItems : storeDownloads) ??
    wsDownloadItems ??
    [];

  const remote = isRemoteClient();
  const panelId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLElement>(null);
  const [open, setOpen] = useState(false);
  const [retrying, setRetrying] = useState("");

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
    const restoreFocus = () => {
      setOpen(false);
      anchor?.focus();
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
    content.querySelector("button")?.focus();
    const dismiss = (event: Event) => {
      const target = event.target instanceof Node ? event.target : null;
      if (!content.contains(target) && !anchor?.contains(target)) {
        setOpen(false);
      }
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      restoreFocus();
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("focusin", dismiss);
    document.addEventListener("keydown", key, true);
    document.addEventListener("cage-close-modal", restoreFocus);
    window.addEventListener("resize", position);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("focusin", dismiss);
      document.removeEventListener("keydown", key, true);
      document.removeEventListener("cage-close-modal", restoreFocus);
      window.removeEventListener("resize", position);
    };
  }, [open, anchorRef]);

  const retryMutation = useMutation({
    mutationFn: (item: DownloadItem) =>
      api(item.target === "desktop" ? "/input/files/download-retry" : "/browser/download-retry", {
        id: item.id,
        ...(item.target === "desktop" ? { target: "desktop" } : {}),
      }),
    onMutate: (item) => setRetrying(item.id),
    onError: (err) => onStatus(err instanceof Error ? err.message : String(err)),
    onSettled: () => setRetrying(""),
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
    saving: remote ? "正在保存到云端" : "正在保存到本机",
    saved: remote ? "已保存到云端" : "已保存到本机",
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
            : `${BTN_ICON} browser-download-button relative flex-none aria-[expanded=true]:bg-selected`
        }
        role={menu ? "menuitem" : undefined}
        aria-label="浏览器下载"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        title={failed ? "有下载需要处理，点击查看" : "下载文件"}
        onClick={() => setOpen((value) => !value)}
      >
        <ArrowDownToLine size={16} />
        {failed && !menu && (
          <span
            className="browser-download-warning absolute top-[3px] right-[3px] w-[5px] h-[5px] rounded-full bg-danger"
            aria-hidden="true"
          />
        )}
        {menu && <span>下载</span>}
      </button>
      {open &&
        createPortal(
          <section
            ref={panel}
            id={panelId}
            className="browser-download-panel fixed z-[36] top-11 right-2.5 flex flex-col w-[min(340px,calc(100vw-20px))] border border-line rounded-lg bg-paper text-ink shadow-popover overflow-hidden"
            role="dialog"
            aria-label="下载文件"
            data-browser-dialog
          >
            <header className="browser-download-heading flex items-center justify-between flex-none px-3 py-2 pr-2.5 border-b border-line">
              <h2 className="m-0 text-md font-semibold text-strong">下载</h2>
              <button
                type="button"
                className={BTN_ICON}
                aria-label="关闭面板"
                title="关闭下载"
                onClick={() => {
                  setOpen(false);
                  (anchorRef?.current || trigger.current)?.focus();
                }}
              >
                <X size={15} />
              </button>
            </header>
            <div className="browser-download-list max-h-[420px] min-h-0 overflow-auto overscroll-contain px-1.5 py-1">
              {!items.length && (
                <div className="browser-download-empty grid justify-items-center gap-1.5 px-3.5 py-6 text-muted">
                  <ArrowDownToLine size={20} />
                  <strong className="text-strong text-sm font-medium">暂无下载</strong>
                </div>
              )}
              {items.map((item) => (
                <article
                  key={item.id}
                  className="browser-download-item relative flex gap-2.5 p-2 border-b border-line last:border-b-0 [&_p]:my-0.5 [&_p]:text-xs [&_p]:text-muted [&_p]:break-words"
                >
                  <FileIcon
                    size={16}
                    className="browser-download-file-icon flex-none mt-0.5 text-muted"
                    aria-hidden="true"
                  />
                  <div className="browser-download-content flex-1 min-w-0">
                    <strong
                      className="block truncate text-sm font-medium text-strong"
                      title={item.name}
                    >
                      {item.name}
                    </strong>
                    <p className="download-status flex items-baseline gap-1.5">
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
                          {remote ? (item.localSaved ? "本机：" : "云端：") : ""}
                          {item.path}
                        </span>
                      )}
                    </p>
                    {item.state === "downloading" && (
                      <progress
                        className="block w-full h-[3px] my-1.5 accent-accent"
                        aria-label={`${item.name} 下载进度`}
                        value={
                          item.totalBytes && item.totalBytes > 0 ? item.receivedBytes : undefined
                        }
                        max={item.totalBytes && item.totalBytes > 0 ? item.totalBytes : 1}
                      />
                    )}
                    {item.error && (
                      <p role="status" className="!text-danger">
                        {item.error}
                      </p>
                    )}
                    {item.openError && (
                      <p role="status" className="!text-danger">
                        {item.openError}
                      </p>
                    )}
                    {(item.state === "saved" || item.retryable) && (
                      <div className="download-actions flex items-center flex-wrap gap-x-2.5 gap-y-1 mt-1">
                        {(item.state === "saved" || item.target !== "desktop") && (
                          <button
                            type="button"
                            className="download-text-action inline-flex items-center gap-1 py-0.5 px-0 min-h-5 border-0 bg-transparent text-strong text-xs cursor-[var(--control-cursor,default)] hover:underline disabled:opacity-45"
                            disabled={Boolean(retrying)}
                            onClick={async () => {
                              setRetrying(item.id);
                              try {
                                await saveDownload(item);
                              } catch (err) {
                                onStatus(err instanceof Error ? err.message : String(err));
                              } finally {
                                setRetrying("");
                              }
                            }}
                          >
                            <Save size={13} />
                            {retrying === item.id ? "正在保存…" : "另存为…"}
                          </button>
                        )}
                        {nativeAvailable() &&
                          item.state === "saved" &&
                          (!remote || item.localSaved) &&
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
                              {operation === "reveal" ? <FolderOpen size={16} /> : label}
                            </button>
                          ))}
                        {item.retryable && (
                          <button
                            type="button"
                            className="download-text-action inline-flex items-center gap-1 py-0.5 px-0 min-h-5 border-0 bg-transparent text-strong text-xs cursor-[var(--control-cursor,default)] hover:underline disabled:opacity-45"
                            disabled={!ready || Boolean(retrying)}
                            onClick={() => retryMutation.mutate(item)}
                          >
                            {retrying === item.id ? "正在重试…" : "重试保存"}
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                </article>
              ))}
            </div>
          </section>,
          document.body,
        )}
    </>
  );
}
