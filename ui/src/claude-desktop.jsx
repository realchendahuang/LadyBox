import { InlineSelect } from "./inline-select";
import React, { useEffect, useRef, useState } from "react";
import {
  Download,
  ChevronDown,
  ChevronUp,
  Monitor,
  PanelLeftOpen,
  Power,
  RefreshCw,
} from "lucide-react";
import { BrowserUploads } from "./browser-uploads";
import { ProjectDialog } from "./project-dialog";
import { api, nativeAvailable } from "./api";
import { SafetyMessage } from "./safety-message";
import { DeviceCheckButton } from "./device-checks";
import { RemoteView } from "./views";
import { useWindowVisibility } from "./window-visibility";
import { guestCapability } from "./guest-capabilities.mjs";
import "./claude-desktop.css";

const desktopZooms = [0.75, 0.9, 1, 1.1, 1.25, 1.5];

export function useDesktopZoom(automatic = false) {
  const [zoom, setZoom] = useState(() => {
    try {
      const stored = localStorage.getItem(
        automatic ? "cage-windows-desktop-zoom" : "cage-desktop-zoom",
      );
      if (automatic && (stored === null || stored === "auto")) return "auto";
      const value = Number(stored);
      return desktopZooms.includes(value) ? value : automatic ? "auto" : 1;
    } catch {
      return automatic ? "auto" : 1;
    }
  });
  return [zoom, setZoom];
}

export function DesktopToolbar({
  desktop,
  platform,
  title = "Claude Desktop",
  zoom,
  setZoom,
  onConfirm,
  onStop,
  busy,
  refresh,
  sidebarCollapsed,
  onExpand,
  children,
  automatic = false,
}) {
  const [hidden, setHidden] = useState(() => {
    try {
      return localStorage.getItem("cage-desktop-toolbar-hidden") === "true";
    } catch {
      return false;
    }
  });
  const toggleToolbar = (value) => {
    setHidden(value);
    try {
      localStorage.setItem("cage-desktop-toolbar-hidden", String(value));
    } catch {
      /* Keep the preference for this session. */
    }
  };
  if (hidden && desktop?.running) {
    return (
      <div className="desktop-toolbar-reveal">
        {sidebarCollapsed && (
          <button
            className="icon-button"
            aria-label="展开侧栏"
            title="展开侧栏"
            onClick={onExpand}
          >
            <PanelLeftOpen size={14} />
          </button>
        )}
        <button
          className="icon-button"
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
    <header className="claude-desktop-toolbar">
      {sidebarCollapsed && (
        <button
          className="icon-button"
          aria-label="展开侧栏"
          title="展开侧栏"
          onClick={onExpand}
        >
          <PanelLeftOpen size={15} />
        </button>
      )}
      <Monitor size={14} className="desktop-toolbar-icon" />
      <strong>{title}</strong>
      <span className="desktop-version">
        {desktop?.version ? `v${desktop.version}` : platform}
      </span>
      <span className="desktop-toolbar-spacer" />
      {children}
      <DeviceCheckButton target="desktop" disabled={busy || !desktop?.running} />
      {desktop?.running && (
        <label className="desktop-display-size">
          显示大小
          <InlineSelect
            aria-label="Desktop 显示大小"
            value={zoom}
            onValueChange={(next) => {
              const value = next === "auto" ? "auto" : Number(next);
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
            {desktopZooms.map((value) => (
              <option key={value} value={value}>
                {Math.round(value * 100)}%{value === 1 ? "（默认）" : ""}
              </option>
            ))}
          </InlineSelect>
        </label>
      )}
      {desktop?.running && onStop && (
        <button
          className="quiet-button"
          disabled={busy}
          onClick={async () => {
            if (
              await onConfirm({
                title: "关闭 Claude Desktop？",
                body: "请先保存应用内的工作。浏览器和 Lady Box 终端会继续运行。",
                confirm: "关闭应用",
              })
            )
              onStop();
          }}
        >
          <Power size={13} />
          关闭应用
        </button>
      )}
      <button
        className="icon-button"
        aria-label={"刷新 " + title + " 状态"}
        title={"刷新 " + title + " 状态"}
        disabled={busy}
        onClick={refresh}
      >
        <RefreshCw size={13} />
      </button>
      {desktop?.running && (
        <button
          className="icon-button"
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
  sidebarCollapsed,
}) {
  const [closedChooser, setClosedChooser] = useState("");
  const directoryRequest = uploads.find(
    (item) => item.directory && item.id !== closedChooser,
  );
  const automatic = status.guest_system?.startsWith("windows");
  const available = guestCapability(status, "desktop");
  const [zoom, setZoom] = useDesktopZoom(automatic);
  const windowVisible = useWindowVisibility();
  const screenVisible = visible && windowVisible;
  const [desktop, setDesktop] = useState(null);
  const [error, setError] = useState("");
  const [statusError, setStatusError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [jobID, setJobID] = useState("");
  const opened = useRef(false);
  const statusRequest = useRef(null);
  const statusRevision = useRef(0);
  const ownJob = status.job?.kind?.startsWith("claude-desktop-");
  const busy = submitting || Boolean(status.job?.running) || Boolean(jobID);
  const refresh = async (valid = () => true) => {
    if (!available) return null;
    const revision = statusRevision.current;
    const request = (statusRequest.current ??= api("/claude-desktop"));
    try {
      const value = await request;
      if (!valid() || revision !== statusRevision.current) return null;
      setDesktop(value);
      setStatusError("");
      return value;
    } catch (e) {
      if (valid() && revision === statusRevision.current)
        setStatusError(e.message);
      return null;
    } finally {
      if (statusRequest.current === request) statusRequest.current = null;
    }
  };
  const run = async (action) => {
    if (!available) return;
    statusRevision.current++;
    statusRequest.current = null;
    setSubmitting(true);
    setError("");
    try {
      const job = await api(`/claude-desktop/${action}`, {});
      setJobID(job.id);
    } catch (e) {
      setError(e.message);
    } finally {
      setSubmitting(false);
    }
  };
  useEffect(() => {
    if (!available || !screenVisible || !status.vm_running || status.job?.running)
      return;
    let disposed = false;
    let timer;
    const poll = async () => {
      const value = await refresh(() => !disposed);
      if (disposed) return;
      if (value && !opened.current) {
        opened.current = true;
        if (value.installed && !value.running && !value.failed && !jobID)
          await run("start");
      }
      if (!disposed) timer = setTimeout(poll, 5000);
    };
    poll();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [available, screenVisible, status.vm_running, status.job?.running]);
  useEffect(() => {
    if (!jobID || status.job?.id !== jobID || status.job.running) return;
    setJobID("");
    if (status.job.error) {
      setError(status.job.error);
      return;
    }
    if (
      ["claude-desktop-install", "claude-desktop-update"].includes(
        status.job.kind,
      )
    )
      run("start");
    else refresh();
  }, [status.job]);
  return (
    <section className="claude-desktop-view" aria-label="Claude Desktop">
      {!nativeAvailable() && (
        <BrowserUploads requests={uploads} onStatus={onStatus} />
      )}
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
            }).catch((e) => onStatus(e.message));
          }}
          onOpened={async (workspace) => {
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
        refresh={() => refresh()}
        sidebarCollapsed={sidebarCollapsed}
        onExpand={onExpand}
      >
        {desktop?.installed && !status.guest_system?.startsWith("windows") && (
          <button
            className="quiet-button"
            disabled={busy}
            onClick={async () => {
              if (
                !desktop.running ||
                (await onConfirm({
                  title: "更新 Claude Desktop？",
                  body: "请先保存应用内的工作。更新会关闭 Claude Desktop，从官方软件源安装可用版本，再重新打开；登录资料继续保留。",
                  confirm: "更新应用",
                }))
              )
                run("update");
            }}
          >
            更新应用
          </button>
        )}
      </DesktopToolbar>
      {(error || statusError || desktop?.failed) && (
        <div className="connection-banner" role="alert">
          <SafetyMessage
            message={
              error ||
              statusError ||
              (desktop?.failure_reason === "oom-kill"
                ? "环境内存不足，Claude Desktop 已被系统关闭。请在设置中检查计算资源后重新打开。"
                : "Claude Desktop 未能启动，可重试打开或修复安装。")
            }
          />
          <button onClick={onDetails}>操作详情</button>
        </div>
      )}
      {desktop?.running &&
        desktop.managed === false &&
        !desktop.native_user_session && (
          <div className="connection-banner" role="status">
            当前应用尚未接入 Lady Box 账户解锁。请先保存并关闭应用，再重新打开。
          </div>
        )}
      {busy && ownJob && (
        <div className="desktop-progress" role="status">
          <RefreshCw size={13} className="spin" />
          <span>{status.job.message}</span>
          <button className="text-button" onClick={onDetails}>
            查看进度
          </button>
        </div>
      )}
      <div className="desktop-screen">
        {!available ? (
          <div className="desktop-empty">
            <Monitor size={24} className="desktop-empty-icon" />
            <h2>Windows 云端暂不支持 Claude Desktop</h2>
            <p>
              当前可使用隔离 PowerShell
              {guestCapability(status, "browser") && " 和浏览器"}。
            </p>
          </div>
        ) : desktop?.running && status.vm_running ? (
          <RemoteView
            ref={remoteRef}
            desktop
            zoom={zoom}
            visible={visible}
            keyboard={status.keyboard}
            guestPlatform={
              status.guest_system?.startsWith("windows")
                ? "windows"
                : status.guest_system
            }
            onStatus={onStatus}
            onFallback={onFallback}
          />
        ) : (
          <div className="desktop-empty">
            <Monitor size={24} className="desktop-empty-icon" />
            <h2>
              {desktop?.installed
                ? "Claude Desktop"
                : "在隔离环境运行 Claude Desktop"}
            </h2>
            <p>
              {desktop?.installed
                ? "在隔离客机中启动官方桌面应用，登录凭据与已共享项目目录保持同步。"
                : "首次启动将从 Anthropic 官方源按需下载安装，登录状态保存在当前隔离环境中。"}
            </p>
            <div className="desktop-actions">
              {desktop && (
                <button
                  className="primary"
                  disabled={busy || !status.vm_running}
                  onClick={() => run(desktop.installed ? "start" : "install")}
                >
                  {desktop.installed ? (
                    <Monitor size={14} />
                  ) : (
                    <Download size={14} />
                  )}
                  {desktop.installed ? "打开 Claude Desktop" : "下载并安装"}
                </button>
              )}
              {desktop?.installed &&
                !status.guest_system?.startsWith("windows") && (
                  <button
                    className="quiet-button"
                    disabled={busy}
                    onClick={() => run("install")}
                  >
                    更新 / 修复安装
                  </button>
                )}
              {!desktop && (
                <button
                  className="quiet-button"
                  disabled={busy}
                  onClick={refresh}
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
