import { useMutation, useQuery } from "@tanstack/react-query";
import {
  ChevronDown,
  ChevronUp,
  Download,
  Monitor,
  PanelLeftOpen,
  Power,
  RefreshCw,
} from "lucide-react";
import { type ReactNode, type Ref, useEffect, useRef, useState } from "react";
import { api, nativeAvailable } from "./api";
import { queryKeys } from "./api/query-client";
import { BrowserUploads } from "./browser-uploads";
import { DeviceCheckButton } from "./device-checks";
import { type GuestCapabilityStatus, guestCapability } from "./guest-capabilities";
import { InlineSelect } from "./inline-select";
import { BTN_ICON, BTN_PRIMARY, BTN_QUIET, BTN_TEXT, useActiveQueryClient } from "./panel-helpers";
import { ProjectDialog } from "./project-dialog";
import { SafetyMessage } from "./safety-message";
import type { ConfirmDialogOptions, ConfirmDialogResult } from "./stores";
import { RemoteView, type RemoteViewHandle } from "./views";
import { useWindowVisibility } from "./window-visibility";

const DESKTOP_ZOOMS = [0.75, 0.9, 1, 1.1, 1.25, 1.5] as const;

export type DesktopZoom = number | "auto";

export interface DesktopStatus {
  installed: boolean;
  version?: string;
  running: boolean;
  failed: boolean;
  managed: boolean;
  native_user_session?: boolean;
  display_scale?: number;
  failure_reason?: string;
}

export interface DesktopUploadRequest {
  id: string;
  directory?: boolean;
  [key: string]: unknown;
}

export interface ClaudeDesktopStatus extends GuestCapabilityStatus {
  vm_running?: boolean;
  ready?: boolean;
  keyboard?: "mac" | "native";
  workspace?: string;
  job?: {
    id?: string;
    kind?: string;
    running?: boolean;
    message?: string;
    error?: string;
  };
  [key: string]: unknown;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Reads and persists the zoom factor for the embedded Claude Desktop display. */
export function useDesktopZoom(automatic = false): [DesktopZoom, (zoom: DesktopZoom) => void] {
  const [zoom, setZoom] = useState<DesktopZoom>(() => {
    try {
      const stored = localStorage.getItem(
        automatic ? "cage-windows-desktop-zoom" : "cage-desktop-zoom",
      );
      if (automatic && (stored === null || stored === "auto")) return "auto";
      const value = Number(stored);
      return (DESKTOP_ZOOMS as readonly number[]).includes(value) ? value : automatic ? "auto" : 1;
    } catch {
      return automatic ? "auto" : 1;
    }
  });
  return [zoom, setZoom];
}

export interface DesktopToolbarProps {
  desktop?: DesktopStatus | null;
  platform: string;
  title?: string;
  zoom: DesktopZoom;
  setZoom: (zoom: DesktopZoom) => void;
  onConfirm: (options: ConfirmDialogOptions) => Promise<ConfirmDialogResult | boolean>;
  onStop?: () => void;
  busy?: boolean;
  refresh: () => void;
  sidebarCollapsed?: boolean;
  onExpand?: () => void;
  children?: ReactNode;
  automatic?: boolean;
}

/** Top toolbar for Claude Desktop controls, display scaling, device checks, and lifecycle actions. */
export function DesktopToolbar({
  desktop,
  platform,
  title = "Claude Desktop",
  zoom,
  setZoom,
  onConfirm,
  onStop,
  busy = false,
  refresh,
  sidebarCollapsed = false,
  onExpand,
  children,
  automatic = false,
}: DesktopToolbarProps) {
  const [hidden, setHidden] = useState<boolean>(() => {
    try {
      return localStorage.getItem("cage-desktop-toolbar-hidden") === "true";
    } catch {
      return false;
    }
  });

  const toggleToolbar = (value: boolean) => {
    setHidden(value);
    try {
      localStorage.setItem("cage-desktop-toolbar-hidden", String(value));
    } catch {
      /* Keep the preference for this session. */
    }
  };

  if (hidden && desktop?.running) {
    return (
      <div className="desktop-toolbar-reveal absolute top-0 left-1/2 -translate-x-1/2 z-[5] flex bg-toolbar text-toolbar-ink border border-line border-t-0 rounded-b-sm opacity-70 hover:opacity-100 focus-within:opacity-100">
        {sidebarCollapsed && (
          <button
            type="button"
            className={`${BTN_ICON} min-w-6 min-h-5 h-5 px-[5px] py-0.5`}
            aria-label="展开侧栏"
            title="展开侧栏"
            onClick={onExpand}
          >
            <PanelLeftOpen size={14} />
          </button>
        )}
        <button
          type="button"
          className={`${BTN_ICON} min-w-6 min-h-5 h-5 px-[5px] py-0.5`}
          aria-label="显示 Desktop 工具栏"
          title="显示 Desktop 工具栏"
          onClick={() => toggleToolbar(false)}
        >
          <ChevronDown size={14} />
        </button>
      </div>
    );
  }

  return (
    <header className="claude-desktop-toolbar flex items-center flex-wrap gap-x-1.5 gap-y-1 px-3 border-b border-ds-hairline bg-toolbar text-toolbar-ink min-h-workbench-header">
      {sidebarCollapsed && (
        <button
          type="button"
          className={BTN_ICON}
          aria-label="展开侧栏"
          title="展开侧栏"
          onClick={onExpand}
        >
          <PanelLeftOpen size={15} />
        </button>
      )}
      <Monitor size={14} className="desktop-toolbar-icon text-muted" />
      <strong className="text-sm font-semibold">{title}</strong>
      <span className="desktop-version text-muted text-xs">
        {desktop?.version ? `v${desktop.version}` : platform}
      </span>
      <span className="desktop-toolbar-spacer flex-1" />
      {children}
      <DeviceCheckButton target="desktop" disabled={busy || !desktop?.running} />
      {desktop?.running && (
        <div className="desktop-display-size flex items-center gap-[5px] text-muted text-[0px] min-[901px]:text-xs">
          <span>显示大小</span>
          <InlineSelect
            aria-label="Desktop 显示大小"
            value={zoom}
            className="relative w-[10.5em] text-xs [&_.inline-select-trigger]:w-auto [&_.inline-select-trigger]:min-h-control-xs [&_.inline-select-trigger]:h-6 [&_.inline-select-trigger]:px-1.5 [&_.inline-select-trigger]:py-0.5 [&_.inline-select-trigger]:border-line [&_.inline-select-trigger]:rounded-xs [&_.inline-select-trigger]:bg-paper [&_.inline-select-trigger]:text-ink [&_.inline-select-trigger]:text-xs"
            onValueChange={(next) => {
              const value: DesktopZoom = next === "auto" ? "auto" : Number(next);
              setZoom(value);
              try {
                localStorage.setItem(
                  automatic ? "cage-windows-desktop-zoom" : "cage-desktop-zoom",
                  String(value),
                );
              } catch {
                /* Session-only preference. */
              }
            }}
          >
            {automatic && <option value="auto">自适应（推荐）</option>}
            {DESKTOP_ZOOMS.map((value) => (
              <option key={value} value={value}>
                {Math.round(value * 100)}%{value === 1 ? "（默认）" : ""}
              </option>
            ))}
          </InlineSelect>
        </div>
      )}
      {desktop?.running && onStop && (
        <button
          type="button"
          className={BTN_QUIET}
          disabled={busy}
          onClick={async () => {
            if (
              await onConfirm({
                title: "关闭 Claude Desktop？",
                body: "请先保存应用内的工作。浏览器和 Lady Box 终端会继续运行。",
                confirm: "关闭应用",
              })
            ) {
              onStop();
            }
          }}
        >
          <Power size={13} />
          关闭应用
        </button>
      )}
      <button
        type="button"
        className={BTN_ICON}
        aria-label={`刷新 ${title} 状态`}
        title={`刷新 ${title} 状态`}
        disabled={busy}
        onClick={refresh}
      >
        <RefreshCw size={13} />
      </button>
      {desktop?.running && (
        <button
          type="button"
          className={BTN_ICON}
          aria-label="隐藏 Desktop 工具栏"
          title="隐藏 Desktop 工具栏"
          onClick={() => toggleToolbar(true)}
        >
          <ChevronUp size={14} />
        </button>
      )}
    </header>
  );
}

export interface ClaudeDesktopProps {
  uploads?: DesktopUploadRequest[];
  status: ClaudeDesktopStatus;
  onProjectOpened: (workspace: string) => Promise<void> | void;
  visible: boolean;
  remoteRef?: Ref<RemoteViewHandle>;
  onStatus: (message: string) => void;
  onFallback?: (text: string, message: string) => void;
  onConfirm: (options: ConfirmDialogOptions) => Promise<ConfirmDialogResult | boolean>;
  onDetails: () => void;
  onExpand?: () => void;
  sidebarCollapsed?: boolean;
}

/** Displays and manages the embedded Claude Desktop guest session and VNC surface. */
export function ClaudeDesktop({
  uploads = [],
  status,
  onProjectOpened,
  visible,
  remoteRef,
  onStatus,
  onFallback,
  onConfirm,
  onDetails,
  onExpand,
  sidebarCollapsed = false,
}: ClaudeDesktopProps) {
  const activeQueryClient = useActiveQueryClient();
  const [closedChooser, setClosedChooser] = useState("");
  const directoryRequest = uploads.find((item) => item.directory && item.id !== closedChooser);
  const automatic = Boolean(status.guest_system?.startsWith("windows"));
  const available = guestCapability(status, "desktop");
  const [zoom, setZoom] = useDesktopZoom(automatic);
  const windowVisible = useWindowVisibility();
  const screenVisible = visible && windowVisible;

  const [error, setError] = useState("");
  const [jobID, setJobID] = useState("");
  const opened = useRef(false);
  const ownJob = Boolean(status.job?.kind?.startsWith("claude-desktop-"));
  const canPoll = Boolean(available && screenVisible && status.vm_running && !status.job?.running);

  const desktopQuery = useQuery<DesktopStatus>(
    {
      queryKey: queryKeys.environment.desktopStatus(),
      enabled: canPoll,
      queryFn: ({ signal }) =>
        api<DesktopStatus>("/claude-desktop", undefined, undefined, {}, { signal }),
      refetchInterval: canPoll ? 5000 : false,
    },
    activeQueryClient,
  );

  const actionMutation = useMutation<
    { id?: string },
    Error,
    "start" | "stop" | "install" | "update"
  >(
    {
      mutationFn: (action) => api<{ id?: string }>(`/claude-desktop/${action}`, {}),
      onMutate: () => setError(""),
      onSuccess: (job) => {
        if (job?.id) setJobID(job.id);
      },
      onError: (failure) => setError(getErrorMessage(failure)),
    },
    activeQueryClient,
  );

  const { mutate: mutateDesktop } = actionMutation;
  const { refetch: refetchDesktop } = desktopQuery;

  const run = (action: "start" | "stop" | "install" | "update") => {
    if (!available) return;
    mutateDesktop(action);
  };

  const desktop = desktopQuery.data ?? null;
  const statusError = desktopQuery.error ? getErrorMessage(desktopQuery.error) : "";
  const busy = actionMutation.isPending || Boolean(status.job?.running) || Boolean(jobID);

  useEffect(() => {
    if (!canPoll || !desktop || !available || opened.current) return;
    opened.current = true;
    if (desktop.installed && !desktop.running && !desktop.failed && !jobID) {
      mutateDesktop("start");
    }
  }, [canPoll, desktop, available, jobID, mutateDesktop]);

  useEffect(() => {
    if (!jobID || status.job?.id !== jobID || status.job.running) return;
    setJobID("");
    if (status.job.error) {
      setError(status.job.error);
      return;
    }
    if (
      status.job.kind &&
      ["claude-desktop-install", "claude-desktop-update"].includes(status.job.kind)
    ) {
      if (available) mutateDesktop("start");
    } else {
      void refetchDesktop();
    }
  }, [status.job, jobID, available, mutateDesktop, refetchDesktop]);

  return (
    <section
      className="claude-desktop-view relative flex flex-col w-full h-full min-h-0"
      aria-label="Claude Desktop"
    >
      {!nativeAvailable() && <BrowserUploads requests={uploads} onStatus={onStatus} />}
      {directoryRequest && (
        <ProjectDialog
          key={directoryRequest.id}
          status={status}
          activate={false}
          onClose={() => {
            setClosedChooser(directoryRequest.id);
            void api("/input/files/cancel", {
              target: "desktop",
              id: directoryRequest.id,
            }).catch((e: unknown) => onStatus(getErrorMessage(e)));
          }}
          onOpened={async (workspace: string) => {
            await api("/input/files/directory", {
              target: "desktop",
              id: directoryRequest.id,
              workspace,
            });
            setClosedChooser(directoryRequest.id);
            await onProjectOpened(workspace);
          }}
        />
      )}
      <DesktopToolbar
        desktop={desktop}
        platform={automatic ? "Windows" : "Linux"}
        zoom={zoom}
        setZoom={setZoom}
        automatic={automatic}
        onConfirm={onConfirm}
        onStop={() => run("stop")}
        busy={busy || !available}
        refresh={() => void desktopQuery.refetch()}
        sidebarCollapsed={sidebarCollapsed}
        onExpand={onExpand}
      >
        {desktop?.installed && !status.guest_system?.startsWith("windows") && (
          <button
            type="button"
            className={BTN_QUIET}
            disabled={busy}
            onClick={async () => {
              if (
                !desktop.running ||
                (await onConfirm({
                  title: "更新 Claude Desktop？",
                  body: "请先保存应用内的工作。更新会关闭 Claude Desktop，从官方软件源安装可用版本，再重新打开；登录资料继续保留。",
                  confirm: "更新应用",
                }))
              ) {
                run("update");
              }
            }}
          >
            更新应用
          </button>
        )}
      </DesktopToolbar>
      {(error || statusError || desktop?.failed) && (
        <div
          className="connection-banner flex items-center justify-center gap-2 bg-[color-mix(in_srgb,var(--danger)_6%,transparent)] border-b border-[color-mix(in_srgb,var(--danger)_20%,var(--line))] text-danger text-xs text-center px-2.5 py-[5px] z-[6]"
          role="alert"
        >
          <SafetyMessage
            message={
              error ||
              statusError ||
              (desktop?.failure_reason === "oom-kill"
                ? "环境内存不足，Claude Desktop 已被系统关闭。请在设置中检查计算资源后重新打开。"
                : "Claude Desktop 未能启动，可重试打开或修复安装。")
            }
          />
          <button
            type="button"
            className={`${BTN_QUIET} min-h-6 px-2.5 py-0.5 text-xs`}
            onClick={onDetails}
          >
            操作详情
          </button>
        </div>
      )}
      {desktop?.running && desktop.managed === false && !desktop.native_user_session && (
        <div
          className="connection-banner flex items-center justify-center gap-2 bg-[color-mix(in_srgb,var(--danger)_6%,transparent)] border-b border-[color-mix(in_srgb,var(--danger)_20%,var(--line))] text-danger text-xs text-center px-2.5 py-[5px] z-[6]"
          role="status"
        >
          当前应用尚未接入环境密钥环。请先保存并关闭应用，再重新打开。
        </div>
      )}
      {busy && ownJob && (
        <div
          className="desktop-progress flex items-center gap-2 px-3 py-1.5 text-xs bg-chrome border-b border-line"
          role="status"
        >
          <RefreshCw size={13} className="animate-spin motion-reduce:animate-none" />
          <span>{status.job?.message}</span>
          <button type="button" className={BTN_TEXT} onClick={onDetails}>
            查看进度
          </button>
        </div>
      )}
      <div className="desktop-screen relative flex-1 min-h-0 grid max-[600px]:overflow-auto">
        {!available ? (
          <div className="desktop-empty place-self-center flex flex-col items-center text-center max-w-[460px] mx-auto px-5 py-7 gap-2">
            <Monitor size={24} className="desktop-empty-icon text-muted mb-0.5" />
            <h2 className="m-0 text-lg font-semibold text-strong">
              Windows 云端暂不支持 Claude Desktop
            </h2>
          </div>
        ) : desktop?.running && status.vm_running ? (
          <RemoteView
            ref={remoteRef}
            desktop
            zoom={zoom}
            visible={visible}
            keyboard={status.keyboard}
            guestPlatform={
              status.guest_system?.startsWith("windows") ? "windows" : status.guest_system
            }
            onStatus={onStatus}
            onFallback={onFallback ?? (() => {})}
          />
        ) : (
          <div className="desktop-empty place-self-center flex flex-col items-center text-center max-w-[460px] mx-auto px-5 py-7 gap-2">
            <Monitor size={24} className="desktop-empty-icon text-muted mb-0.5" />
            <h2 className="m-0 text-lg font-semibold text-strong">
              {desktop?.installed ? "Claude Desktop" : "在隔离环境运行 Claude Desktop"}
            </h2>
            <div className="desktop-actions flex justify-center flex-wrap gap-2 pt-1.5">
              {desktop && (
                <button
                  type="button"
                  className={BTN_PRIMARY}
                  disabled={busy || !status.vm_running}
                  onClick={() => run(desktop.installed ? "start" : "install")}
                >
                  {desktop.installed ? <Monitor size={14} /> : <Download size={14} />}
                  {desktop.installed ? "打开 Claude Desktop" : "下载并安装"}
                </button>
              )}
              {desktop?.installed && !status.guest_system?.startsWith("windows") && (
                <button
                  type="button"
                  className={BTN_QUIET}
                  disabled={busy}
                  onClick={() => run("install")}
                >
                  更新 / 修复安装
                </button>
              )}
              {!desktop && (
                <button
                  type="button"
                  className={BTN_QUIET}
                  disabled={busy}
                  onClick={() => void desktopQuery.refetch()}
                >
                  重新读取状态
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
