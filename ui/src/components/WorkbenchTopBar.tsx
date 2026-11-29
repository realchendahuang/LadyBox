import {
  ArrowRight,
  Box,
  ChevronDown,
  ChevronRight,
  Clock3,
  Cpu,
  FileText,
  Globe2,
  LoaderCircle,
  MapPin,
  MemoryStick,
  PanelLeftClose,
  PanelLeftOpen,
  Power,
  Shield,
  ShieldCheck,
  UsersRound,
} from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { AppUpdateButton, type UseAppUpdatesResult } from "../app-updates";
import { useAppearance } from "../appearance";
import type { ClaudeAccountProfile } from "../claude-accounts";
import { EnvironmentClock } from "../environment-clock";
import { EnvironmentShield } from "../environment-shield";
import { selectMoodImage } from "../features/box-status/boxAssets";
import { LADY_BOX_MOODS, type LadyBoxMood } from "../features/box-status/boxStateMachine";
import { useBoxResources } from "../features/box-status/useBoxResources";
import { ArmorCenterModal } from "../features/safety/ArmorCenterModal";
import { useArmorReport } from "../features/safety/useArmorReport";
import brandLogo from "../logo.png";
import {
  AnimatePresence,
  MOTION_EASE,
  m,
  reducedMotionMode,
  useReducedMotionActive,
} from "../motion";
import { NetworkLatency, useNetworkLatency } from "../network-latency";
import { BTN_ICON } from "../panel-ui";
import type { NetworkStateResult } from "../safety-state";
import { useOverlayStore, useWorkbenchStore } from "../stores";
import type { ProxyState, WorkbenchSettings, WorkbenchStatus } from "../types/workbench";
import { WarmRayMark } from "./WarmRayMark";

export interface WorkbenchTopBarProps {
  status: WorkbenchStatus;
  settings: WorkbenchSettings;
  proxy?: ProxyState | null;
  running: boolean;
  busy: boolean;
  runtimeLabel: string;
  network: NetworkStateResult;
  boxMood?: LadyBoxMood;
  setupProxy?: boolean;
  sidebarCollapsed: boolean;
  appUpdates: UseAppUpdatesResult;
  browserTabCount?: number;
  browserActive?: boolean;
  claudeAccounts?: readonly ClaudeAccountProfile[];
  onToggleSidebar: () => void;
  onBrandClick: () => void;
  onToggleBrowser?: () => void;
  onOpenBrowser?: () => void;
  onOpenClaudeWeb?: () => void;
  onOpenAccounts?: () => void;
  onStart?: () => Promise<void>;
  onStop: () => Promise<void>;
}

function clampPercent(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function formatGiB(bytes: number | undefined): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return "";
  const gib = bytes / 1024 ** 3;
  return `${gib >= 10 ? gib.toFixed(0) : gib.toFixed(1)} GB`;
}

/**
 * Unified 38px global desktop titlebar spanning both Classic Workbench and Claude IDE views.
 * Hosts native macOS traffic-light clearance, sidebar toggle, brand mark, drag handle,
 * and a single right-aligned Lady Box status pill that expands into a Control Center popover.
 */
export function WorkbenchTopBar({
  status,
  settings,
  proxy,
  running,
  busy,
  runtimeLabel,
  network,
  boxMood,
  setupProxy = false,
  sidebarCollapsed,
  appUpdates,
  browserTabCount = 0,
  browserActive = false,
  claudeAccounts = [],
  onToggleSidebar,
  onBrandClick,
  onToggleBrowser,
  onOpenBrowser,
  onOpenClaudeWeb,
  onOpenAccounts,
  onStart,
  onStop,
}: WorkbenchTopBarProps) {
  const { appearance } = useAppearance();
  const connectionError = useWorkbenchStore((state) => state.connectionError);
  const startRequest = useWorkbenchStore((state) => state.startRequest);
  const windowVisible = useWorkbenchStore((state) => state.windowVisible);
  const openSettings = useWorkbenchStore((state) => state.openSettings);
  const openManagementPage = useWorkbenchStore((state) => state.openManagementPage);

  const setSafetyOpen = useOverlayStore((state) => state.setSafetyOpen);
  const setDetails = useOverlayStore((state) => state.setDetails);
  const openProjectDialog = useOverlayStore((state) => state.openProjectDialog);

  const [popoverOpen, setPopoverOpen] = useState(false);
  const [armorOpen, setArmorOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const popoverId = useId();

  const armorQuery = useArmorReport(Boolean(windowVisible && !connectionError));
  const armorReport = armorQuery.data ?? null;
  const armorHighAlerts =
    armorReport?.active_alerts?.filter((a) => a.severity === "high").length ?? 0;

  const navigateArmorRoute = useCallback(
    (route: string) => {
      setArmorOpen(false);
      switch (route) {
        case "proxy":
          openSettings("network");
          break;
        case "accounts":
          if (onOpenAccounts) onOpenAccounts();
          else openManagementPage("claude-accounts");
          break;
        case "projects":
          openProjectDialog("");
          break;
        case "safety":
          setSafetyOpen(true);
          break;
        case "general":
          openSettings("general");
          break;
        case "region":
        case "settings":
          openSettings("region");
          break;
        default:
          openSettings("general");
          break;
      }
    },
    [onOpenAccounts, openManagementPage, openProjectDialog, openSettings, setSafetyOpen],
  );

  const healthy = Boolean(status.ready && network.mode === "open" && !connectionError);
  const latencyEnabled = Boolean(running && !busy && !connectionError);
  const { delayMs } = useNetworkLatency({
    enabled: latencyEnabled,
    revision: proxy?.revision,
    selected: proxy?.selected,
  });

  // Poll live hardware telemetry ONLY while the popover is open and the VM is running.
  const resources = useBoxResources(
    Boolean(popoverOpen && running && windowVisible && !connectionError),
  );

  const resolvedMood: LadyBoxMood =
    boxMood ??
    (busy
      ? "booting"
      : !running
        ? "sleeping"
        : network.mode === "checking"
          ? "checking"
          : healthy
            ? "ready_idle"
            : "locked");
  const moodMeta = LADY_BOX_MOODS[resolvedMood] ?? LADY_BOX_MOODS.ready_idle;
  const reducedMotion = useReducedMotionActive(reducedMotionMode(appearance));
  const animateSprites = windowVisible && !reducedMotion;
  const moodSprite = selectMoodImage(resolvedMood, { animated: animateSprites });

  const closePopover = useCallback((restoreFocus = false) => {
    setPopoverOpen(false);
    if (restoreFocus) triggerRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!popoverOpen) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closePopover(true);
      }
    };
    const onCloseCommand = () => closePopover(false);
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("cage-close-modal", onCloseCommand);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("cage-close-modal", onCloseCommand);
    };
  }, [popoverOpen, closePopover]);

  const pillLabel = connectionError
    ? "连接中断"
    : busy
      ? runtimeLabel || "处理中"
      : !running
        ? setupProxy
          ? "休眠 · 待配代理"
          : "休眠"
        : !status.ready
          ? runtimeLabel || "浏览器待恢复"
          : network.mode === "open"
            ? "运行中"
            : network.label;

  const compactRegion = running && !busy && !connectionError ? status.location?.country || "" : "";
  const showAttentionDot = Boolean(
    connectionError || (!running && setupProxy) || (running && !busy && network.mode !== "open"),
  );

  const exitSummary = status.network_error
    ? "出口待确认"
    : status.location || status.safety?.exit_ip
      ? [
          status.safety?.exit_ip || status.location?.ip,
          status.location?.country,
          status.location?.city,
        ]
          .filter(Boolean)
          .join(" · ")
      : setupProxy
        ? "待配置代理出口"
        : "指定代理出口";

  const safetyTag = connectionError
    ? { label: "连接中断", tone: "text-danger" }
    : !running
      ? { label: "未启动", tone: "text-muted" }
      : network.mode === "open"
        ? { label: "已放行", tone: "text-success" }
        : network.mode === "checking"
          ? { label: "自检中", tone: "text-accent" }
          : { label: "未放行", tone: "text-warning" };

  const canWake = !running && !busy && !startRequest && !connectionError;
  const browserReady = Boolean(status.ready && !busy && !connectionError);
  const browserSubtitle = browserReady
    ? browserTabCount > 0
      ? `已打开 ${browserTabCount} 个盒内网页`
      : "盒内沙箱 Chromium，与宿主机彻底隔离"
    : connectionError
      ? "控制服务连接中断"
      : busy
        ? status.job?.message || "正在准备盒内环境…"
        : running
          ? "浏览器连接待恢复"
          : setupProxy
            ? "配置代理并唤醒盒子后可用"
            : "唤醒玻璃盒后即可打开";
  const browserBadge = connectionError ? "离线" : busy ? "准备中" : running ? "待恢复" : "休眠中";

  const primaryAccount =
    claudeAccounts.find((account) => account.enabled && account.status === "ready") ??
    claudeAccounts[0];
  const fiveHourPct = primaryAccount?.quota?.five_hour?.used_percentage;
  const accountSummary = primaryAccount
    ? `${primaryAccount.label || primaryAccount.email}${claudeAccounts.length > 1 ? ` · 共 ${claudeAccounts.length} 个` : ""}`
    : "默认客机登录态 · 多账号与配额管理";

  const observation = resources?.observation;
  const cpuPct = clampPercent(observation?.cpu_percent);
  const guestTotal = observation?.guest?.total_bytes;
  const guestAvail = observation?.guest?.available_bytes;
  const guestUsed =
    typeof guestTotal === "number" &&
    guestTotal > 0 &&
    typeof guestAvail === "number" &&
    Number.isFinite(guestAvail)
      ? Math.max(0, guestTotal - guestAvail)
      : undefined;
  const memPct =
    typeof guestTotal === "number" && guestTotal > 0 && typeof guestUsed === "number"
      ? clampPercent((guestUsed / guestTotal) * 100)
      : null;
  const memUsedLabel = formatGiB(guestUsed);
  const memTotalLabel = formatGiB(guestTotal);
  const showResources = Boolean(running && (cpuPct !== null || memPct !== null));

  return (
    <header className="workbench-topbar macos-titlebar-drag relative h-[38px] min-h-[38px] flex items-center justify-between gap-2 px-2.5 bg-transparent text-ink select-none flex-none z-30">
      {/* Left zone: sidebar toggle + brand mark */}
      <div className="workbench-topbar-left flex items-center gap-1 min-w-0 flex-none">
        <button
          type="button"
          className={`${BTN_ICON} w-7 h-7 min-h-7 rounded-[7px] text-muted hover:text-strong`}
          onClick={onToggleSidebar}
          aria-label={sidebarCollapsed ? "展开侧栏" : "收起侧栏"}
          title={sidebarCollapsed ? "展开侧栏" : "收起侧栏"}
          aria-pressed={!sidebarCollapsed}
        >
          {sidebarCollapsed ? (
            <PanelLeftOpen size={15} strokeWidth={1.5} aria-hidden="true" />
          ) : (
            <PanelLeftClose size={15} strokeWidth={1.5} aria-hidden="true" />
          )}
        </button>

        <button
          type="button"
          className="workbench-brand inline-flex items-center gap-1.5 h-7 px-1.5 rounded-[7px] border-0 bg-transparent font-serif font-medium text-[14px] tracking-[-0.01em] text-strong transition-colors duration-[60ms] hover:bg-hover cursor-pointer"
          onClick={onBrandClick}
          title="返回 Lady Box 工作台"
        >
          <img
            className="w-[18px] h-[18px] rounded-[5px] object-cover shadow-xs flex-none"
            src={brandLogo}
            alt=""
            draggable={false}
          />
          <span className="truncate">LadyBox</span>
        </button>
      </div>

      {/* Center zone: quiet macOS drag region (shows subtle progress only while busy) */}
      <div className="workbench-topbar-center flex-1 min-w-0 flex items-center justify-center px-2 pointer-events-none">
        <AnimatePresence mode="wait" initial={false}>
          {busy && status.job?.message && (
            <m.div
              key={status.job.message}
              initial={{ opacity: 0, y: -3 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -3 }}
              transition={{ duration: 0.15, ease: MOTION_EASE }}
              className="pointer-events-auto max-w-[min(360px,42vw)]"
            >
              {status.job.log ? (
                <button
                  type="button"
                  onClick={() => setDetails(true)}
                  className="inline-flex items-center gap-1.5 h-6 px-2.5 rounded-full border border-ds-card-border bg-paper/85 dark:bg-chrome/85 text-2xs text-muted hover:text-strong hover:border-[var(--claude-border-strong)] cursor-pointer max-w-full"
                  title="查看操作详情"
                >
                  <LoaderCircle
                    size={11}
                    strokeWidth={1.75}
                    className="spin shrink-0 text-accent"
                    aria-hidden="true"
                  />
                  <span className="truncate">{status.job.message}</span>
                </button>
              ) : (
                <span className="inline-flex items-center gap-1.5 h-6 px-2.5 rounded-full border border-ds-card-border bg-paper/75 dark:bg-chrome/75 text-2xs text-muted max-w-full">
                  <LoaderCircle
                    size={11}
                    strokeWidth={1.75}
                    className="spin shrink-0 text-accent"
                    aria-hidden="true"
                  />
                  <span className="truncate">{status.job.message}</span>
                </span>
              )}
            </m.div>
          )}
        </AnimatePresence>
      </div>

      {/* Right zone: optional app update badge + runtime-only isolated browser button + Lady Box status pill */}
      <div className="workbench-topbar-right relative flex items-center gap-1.5 flex-none">
        <AppUpdateButton updates={appUpdates} />

        {armorReport && (
          <button
            type="button"
            className={`topbar-armor-pill claude-spring-press inline-flex items-center gap-1 h-[26px] px-2 rounded-full border text-xs tabular-nums whitespace-nowrap cursor-pointer transition-colors duration-[80ms] ${
              armorReport.tier === "degraded" || armorHighAlerts > 0
                ? "bg-danger/10 border-danger/35 text-danger hover:bg-danger/15"
                : armorReport.tier === "hardened"
                  ? "bg-success/10 border-success/30 text-success hover:bg-success/15"
                  : "bg-paper/82 dark:bg-chrome/82 border-ds-card-border text-ink hover:bg-paper dark:hover:bg-chrome hover:border-[var(--claude-border-strong)] hover:text-strong"
            }`}
            onClick={() => {
              closePopover(false);
              setArmorOpen(true);
            }}
            aria-label={`防封护甲评分：${armorReport.total_score} 分`}
            title={`点击打开防封护甲评分中心（${armorReport.total_score}/${armorReport.max_achievable_score} 分）`}
          >
            {armorReport.tier === "hardened" ? (
              <ShieldCheck size={12.5} strokeWidth={1.75} aria-hidden="true" />
            ) : (
              <Shield size={12.5} strokeWidth={1.75} aria-hidden="true" />
            )}
            <span className="text-2xs font-medium leading-none">{armorReport.total_score}分</span>
            {armorHighAlerts > 0 && (
              <span className="w-1.5 h-1.5 rounded-full bg-danger shrink-0" aria-hidden="true" />
            )}
          </button>
        )}

        <AnimatePresence initial={false}>
          {browserReady && (onToggleBrowser || onOpenBrowser) && (
            <m.button
              key="topbar-browser-btn"
              type="button"
              initial={{ opacity: 0, scale: 0.94 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.94 }}
              transition={{ duration: 0.14, ease: MOTION_EASE }}
              className={`topbar-browser-button claude-spring-press inline-flex items-center gap-1.5 h-[26px] px-2.5 rounded-full border text-xs tabular-nums whitespace-nowrap cursor-pointer transition-colors duration-[80ms] ${
                browserActive
                  ? "bg-selected border-[var(--claude-border-strong)] text-strong font-medium shadow-xs"
                  : "bg-paper/82 dark:bg-chrome/82 border-ds-card-border text-ink hover:bg-paper dark:hover:bg-chrome hover:border-[var(--claude-border-strong)] hover:text-strong"
              }`}
              onClick={() => {
                closePopover(false);
                (onToggleBrowser ?? onOpenBrowser)?.();
              }}
              aria-pressed={browserActive}
              aria-label={
                browserTabCount > 0 ? `盒内浏览器（${browserTabCount} 个标签页）` : "盒内浏览器"
              }
              title="打开或切换盒内隔离浏览器"
            >
              <Globe2
                size={13}
                strokeWidth={1.6}
                className={browserActive ? "text-accent shrink-0" : "text-muted shrink-0"}
                aria-hidden="true"
              />
              <span className="text-2xs font-medium leading-none max-[600px]:hidden">浏览器</span>
              {browserTabCount > 0 && (
                <span className="px-1.5 py-[1px] rounded-full bg-chrome-dark/85 text-[10px] font-mono tabular-nums text-ink leading-tight">
                  {browserTabCount}
                </span>
              )}
            </m.button>
          )}
        </AnimatePresence>

        <button
          ref={triggerRef}
          type="button"
          className={`box-status-pill claude-spring-press group inline-flex items-center gap-1.5 h-[26px] pl-1 pr-2 rounded-full border text-xs tabular-nums whitespace-nowrap cursor-pointer transition-colors duration-[80ms] ${
            popoverOpen
              ? "bg-paper dark:bg-chrome border-[var(--claude-border-strong)] text-strong shadow-xs"
              : "bg-paper/88 dark:bg-chrome/88 border-ds-card-border text-ink hover:bg-paper dark:hover:bg-chrome hover:border-[var(--claude-border-strong)] hover:text-strong"
          }`}
          onClick={() => setPopoverOpen((prev) => !prev)}
          aria-haspopup="dialog"
          aria-expanded={popoverOpen}
          aria-controls={popoverId}
          aria-label={`盒子状态：${pillLabel}`}
          title={`打开 Lady Box 控制中心（${moodMeta.label}）`}
        >
          {/* Live animated miniature avatar + mood dot */}
          <span className="relative w-[18px] h-[18px] rounded-full bg-ds-card dark:bg-chrome-dark flex items-center justify-center shrink-0">
            <img
              src={moodSprite}
              alt=""
              className="w-[16px] h-[16px] rounded-full object-contain select-none"
              draggable={false}
            />
            <span
              className={`absolute -right-0.5 -bottom-0.5 w-[7px] h-[7px] rounded-full ring-[1.5px] ring-paper dark:ring-chrome ${
                busy ||
                moodMeta.scanning ||
                resolvedMood === "working" ||
                resolvedMood === "overloaded"
                  ? "claude-thinking-pulse"
                  : ""
              }`}
              style={{
                backgroundColor: connectionError
                  ? "var(--danger)"
                  : showAttentionDot && !running
                    ? "var(--accent)"
                    : moodMeta.auraColor,
              }}
              aria-hidden="true"
            />
          </span>

          <span className="font-medium text-2xs text-strong leading-none">{pillLabel}</span>

          <span className="h-2.5 w-px bg-line/90 shrink-0" aria-hidden="true" />

          <EnvironmentShield size={12} healthy={healthy} />

          {compactRegion && (
            <span className="text-2xs text-muted truncate max-w-[64px] max-[780px]:hidden">
              {compactRegion}
            </span>
          )}

          {delayMs !== null && latencyEnabled && (
            <span className="font-mono text-2xs text-muted tabular-nums max-[680px]:hidden">
              {delayMs} ms
            </span>
          )}

          <ChevronDown
            size={12}
            strokeWidth={1.75}
            className={`text-muted shrink-0 transition-transform duration-150 ${
              popoverOpen ? "rotate-180 text-strong" : "group-hover:text-strong"
            }`}
            aria-hidden="true"
          />
        </button>

        {/* Control Center Popover */}
        <AnimatePresence>
          {popoverOpen && (
            <>
              {/* Full-viewport click-capture scrim ensures clicks over IDE iframe / VNC canvas dismiss reliably */}
              <div
                className="fixed inset-0 z-30 bg-transparent macos-titlebar-no-drag"
                aria-hidden="true"
                onPointerDown={(event) => {
                  event.stopPropagation();
                  closePopover(false);
                }}
              />

              <m.div
                ref={popoverRef}
                id={popoverId}
                role="dialog"
                aria-label="Lady Box 控制中心"
                initial={{ opacity: 0, y: -6, scale: 0.98 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: -5, scale: 0.98 }}
                transition={{ duration: 0.16, ease: MOTION_EASE }}
                className="box-control-popover macos-titlebar-no-drag absolute right-0 top-[calc(100%+7px)] z-40 w-[336px] max-w-[calc(100vw-20px)] max-h-[calc(100vh-56px)] overflow-y-auto rounded-[14px] border border-[var(--claude-border-strong)] bg-paper dark:bg-chrome p-2.5 shadow-popover text-ink flex flex-col gap-2"
              >
                {/* 1. Mini Glass-Box Hero Header + Primary Power Control */}
                <div className="flex items-center gap-2.5 rounded-[11px] border border-ds-card-border bg-ds-card dark:bg-chrome-dark/65 p-2.5">
                  <span
                    className="relative flex-none w-[46px] h-[46px] rounded-[10px] border border-ds-card-border bg-paper dark:bg-chrome overflow-hidden flex items-center justify-center"
                    aria-hidden="true"
                  >
                    <img
                      src={moodSprite}
                      alt=""
                      className="w-[40px] h-[40px] object-contain select-none"
                      draggable={false}
                    />
                  </span>

                  <div className="flex-1 min-w-0 grid gap-0.5">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span
                        className={`inline-block w-1.5 h-1.5 rounded-full shrink-0 ${
                          busy || moodMeta.scanning || resolvedMood === "working"
                            ? "claude-thinking-pulse"
                            : ""
                        }`}
                        style={{
                          backgroundColor: connectionError ? "var(--danger)" : moodMeta.auraColor,
                        }}
                        aria-hidden="true"
                      />
                      <span className="truncate font-medium text-xs text-strong">
                        {healthy ? "环境运行正常" : runtimeLabel || moodMeta.label}
                      </span>
                    </div>
                    <p className="m-0 text-2xs text-muted leading-[1.4] line-clamp-2">
                      {busy && status.job?.message ? status.job.message : moodMeta.companionWhisper}
                    </p>
                  </div>

                  {!running && !busy && onStart ? (
                    <button
                      type="button"
                      className="claude-spring-press inline-flex items-center justify-center gap-1 h-7 px-2.5 rounded-[8px] border border-transparent bg-[var(--claude-btn-clay-bg)] hover:enabled:bg-[var(--claude-clay-emphasized)] text-[var(--claude-btn-clay-fg)] text-xs font-medium whitespace-nowrap cursor-pointer disabled:opacity-45 disabled:cursor-default shrink-0"
                      disabled={!canWake}
                      onClick={() => {
                        closePopover(false);
                        if (setupProxy) openSettings("network");
                        else void onStart();
                      }}
                    >
                      {setupProxy ? (
                        <Globe2 size={12} strokeWidth={1.65} aria-hidden="true" />
                      ) : (
                        <Power size={12} strokeWidth={1.65} aria-hidden="true" />
                      )}
                      <span>{setupProxy ? "配代理" : "唤醒"}</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="claude-spring-press inline-flex items-center justify-center gap-1 h-7 px-2.5 rounded-[8px] border border-ds-card-border bg-paper dark:bg-chrome hover:enabled:bg-hover hover:enabled:border-[var(--claude-border-strong)] text-ink hover:enabled:text-strong text-xs font-medium whitespace-nowrap cursor-pointer disabled:opacity-45 disabled:cursor-default shrink-0"
                      disabled={
                        Boolean(startRequest) ||
                        (!running && !busy) ||
                        (status.job?.kind === "stop" && busy)
                      }
                      onClick={() => {
                        closePopover(false);
                        void onStop();
                      }}
                      title="停止环境并让盒子休眠"
                    >
                      <Power size={12} strokeWidth={1.65} aria-hidden="true" />
                      <span>{running ? "休眠" : "停止"}</span>
                    </button>
                  )}
                </div>

                {/* 2. Box Capabilities & Environment Telemetry Rows */}
                <div className="rounded-[11px] border border-ds-card-border bg-paper dark:bg-chrome-dark/35 overflow-hidden divide-y divide-ds-hairline">
                  {/* Row 1: Isolated In-Box Browser + claude.ai Shortcut */}
                  <div className="flex items-center min-h-[42px] hover:bg-hover/65 transition-colors duration-[60ms]">
                    <button
                      type="button"
                      className="flex-1 min-w-0 px-3 py-2 flex items-center gap-2.5 text-left border-0 bg-transparent cursor-pointer disabled:opacity-55 disabled:cursor-default"
                      disabled={!browserReady || (!onOpenBrowser && !onToggleBrowser)}
                      onClick={() => {
                        closePopover(false);
                        (onOpenBrowser ?? onToggleBrowser)?.();
                      }}
                    >
                      <Globe2
                        size={15}
                        strokeWidth={1.6}
                        className={browserReady ? "text-accent shrink-0" : "text-muted shrink-0"}
                        aria-hidden="true"
                      />
                      <span className="flex-1 min-w-0 grid gap-px">
                        <span className="text-xs font-medium text-strong">盒内浏览器</span>
                        <span className="text-2xs text-muted truncate">{browserSubtitle}</span>
                      </span>
                    </button>
                    {browserReady ? (
                      onOpenClaudeWeb ? (
                        <button
                          type="button"
                          className="claude-spring-press mr-2.5 flex-none inline-flex items-center gap-1 h-6 px-2 rounded-full border border-ds-card-border bg-ds-card dark:bg-chrome hover:bg-paper hover:border-[var(--claude-border-strong)] text-2xs font-medium text-ink hover:text-strong cursor-pointer transition-colors duration-[60ms]"
                          onClick={() => {
                            closePopover(false);
                            onOpenClaudeWeb();
                          }}
                          title="在盒内隔离浏览器中打开 claude.ai"
                        >
                          <WarmRayMark size={11} className="text-accent shrink-0" />
                          <span>claude.ai</span>
                        </button>
                      ) : (
                        <ChevronRight
                          size={13}
                          strokeWidth={1.65}
                          className="text-subtle shrink-0 mr-3 pointer-events-none"
                          aria-hidden="true"
                        />
                      )
                    ) : (
                      <span className="text-2xs text-subtle shrink-0 mr-3">{browserBadge}</span>
                    )}
                  </div>

                  {/* Row 2: Claude Accounts */}
                  <button
                    type="button"
                    className="w-full min-h-[42px] px-3 py-2 flex items-center gap-2.5 text-left border-0 bg-transparent hover:bg-hover transition-colors duration-[60ms] cursor-pointer"
                    onClick={() => {
                      closePopover(false);
                      if (onOpenAccounts) onOpenAccounts();
                      else openSettings("claude-accounts");
                    }}
                  >
                    <UsersRound
                      size={15}
                      strokeWidth={1.6}
                      className="text-muted shrink-0"
                      aria-hidden="true"
                    />
                    <span className="flex-1 min-w-0 grid gap-px">
                      <span className="text-xs font-medium text-strong">Claude 账号</span>
                      <span className="text-2xs text-muted truncate">{accountSummary}</span>
                    </span>
                    {typeof fiveHourPct === "number" && (
                      <span className="font-mono text-2xs text-muted tabular-nums shrink-0">
                        5h {fiveHourPct}%
                      </span>
                    )}
                    <ChevronRight
                      size={13}
                      strokeWidth={1.65}
                      className="text-subtle shrink-0"
                      aria-hidden="true"
                    />
                  </button>

                  {/* Row 3: Safety Airlock */}
                  <button
                    type="button"
                    className="w-full min-h-[42px] px-3 py-2 flex items-center gap-2.5 text-left border-0 bg-transparent hover:bg-hover transition-colors duration-[60ms] cursor-pointer"
                    onClick={() => {
                      closePopover(false);
                      setSafetyOpen(true);
                    }}
                  >
                    {healthy ? (
                      <ShieldCheck
                        size={15}
                        strokeWidth={1.65}
                        className="text-success shrink-0"
                        aria-hidden="true"
                      />
                    ) : (
                      <Shield
                        size={15}
                        strokeWidth={1.6}
                        className="text-muted shrink-0"
                        aria-hidden="true"
                      />
                    )}
                    <span className="flex-1 min-w-0 grid gap-px">
                      <span className="text-xs font-medium text-strong">安检气闸</span>
                      <span className="text-2xs text-muted truncate">
                        {running ? network.label : "环境未启动，启动后自动执行隔离自检"}
                      </span>
                    </span>
                    <span className={`text-2xs font-medium shrink-0 ${safetyTag.tone}`}>
                      {safetyTag.label}
                    </span>
                    <ChevronRight
                      size={13}
                      strokeWidth={1.65}
                      className="text-subtle shrink-0"
                      aria-hidden="true"
                    />
                  </button>

                  {/* Row 2: Proxy Exit & Live Latency */}
                  <div className="flex items-center min-h-[42px] hover:bg-hover/65 transition-colors duration-[60ms]">
                    <button
                      type="button"
                      className="flex-1 min-w-0 px-3 py-2 flex items-center gap-2.5 text-left border-0 bg-transparent cursor-pointer"
                      onClick={() => {
                        closePopover(false);
                        openSettings("network");
                      }}
                    >
                      <MapPin
                        size={15}
                        strokeWidth={1.6}
                        className="text-muted shrink-0"
                        aria-hidden="true"
                      />
                      <span className="flex-1 min-w-0 grid gap-px">
                        <span className="text-xs font-medium text-strong">代理出口</span>
                        <span className="text-2xs text-muted truncate">{exitSummary}</span>
                      </span>
                    </button>
                    {latencyEnabled ? (
                      <div className="pr-2 flex-none text-muted">
                        <NetworkLatency
                          key={`${proxy?.selected}:${proxy?.revision}:${running}:${busy}:${Boolean(connectionError)}`}
                          enabled={latencyEnabled}
                          revision={proxy?.revision}
                          selected={proxy?.selected}
                        />
                      </div>
                    ) : (
                      <ChevronRight
                        size={13}
                        strokeWidth={1.65}
                        className="text-subtle shrink-0 mr-3 pointer-events-none"
                        aria-hidden="true"
                      />
                    )}
                  </div>

                  {/* Row 3: Environment Clock & Timezone */}
                  <button
                    type="button"
                    className="w-full min-h-[42px] px-3 py-2 flex items-center gap-2.5 text-left border-0 bg-transparent hover:bg-hover transition-colors duration-[60ms] cursor-pointer"
                    onClick={() => {
                      closePopover(false);
                      openSettings("region");
                    }}
                  >
                    <Clock3
                      size={15}
                      strokeWidth={1.6}
                      className="text-muted shrink-0"
                      aria-hidden="true"
                    />
                    <span className="flex-1 min-w-0 grid gap-px">
                      <span className="text-xs font-medium text-strong">环境时间</span>
                      <span className="text-2xs text-muted truncate">
                        {settings.timezone}
                        {settings.auto_timezone ? " · 自动" : ""}
                      </span>
                    </span>
                    <span className="text-muted shrink-0">
                      <EnvironmentClock
                        timezone={settings.timezone}
                        clock12Hour={Boolean(settings.clock_12_hour)}
                      />
                    </span>
                    <ChevronRight
                      size={13}
                      strokeWidth={1.65}
                      className="text-subtle shrink-0"
                      aria-hidden="true"
                    />
                  </button>
                </div>

                {/* 3. Live Hardware Resources (ONLY when running with real observations — zero empty placeholders) */}
                {showResources && (
                  <button
                    type="button"
                    className="w-full rounded-[11px] border border-ds-card-border bg-ds-card/70 dark:bg-chrome-dark/45 hover:bg-hover px-3 py-2 grid grid-cols-2 gap-3 text-left transition-colors duration-[60ms] cursor-pointer"
                    onClick={() => {
                      closePopover(false);
                      openSettings("resources");
                    }}
                    title="调整客机 CPU 与内存配额"
                  >
                    {cpuPct !== null && (
                      <div className="grid gap-1 min-w-0">
                        <div className="flex items-center justify-between gap-1 text-2xs">
                          <span className="inline-flex items-center gap-1 text-muted">
                            <Cpu size={11} strokeWidth={1.65} aria-hidden="true" />
                            CPU
                          </span>
                          <span className="font-mono tabular-nums text-strong font-medium">
                            {cpuPct}%
                          </span>
                        </div>
                        <div className="h-1 rounded-full bg-chrome-dark overflow-hidden">
                          <div
                            className="h-full rounded-full transition-[width] duration-300"
                            style={{
                              width: `${cpuPct}%`,
                              backgroundColor: cpuPct >= 85 ? "var(--danger)" : "var(--accent)",
                            }}
                          />
                        </div>
                      </div>
                    )}

                    {memPct !== null && (
                      <div className="grid gap-1 min-w-0">
                        <div className="flex items-center justify-between gap-1 text-2xs">
                          <span className="inline-flex items-center gap-1 text-muted">
                            <MemoryStick size={11} strokeWidth={1.65} aria-hidden="true" />
                            内存
                          </span>
                          <span className="font-mono tabular-nums text-strong font-medium truncate">
                            {memUsedLabel && memTotalLabel
                              ? `${memUsedLabel} / ${memTotalLabel}`
                              : `${memPct}%`}
                          </span>
                        </div>
                        <div className="h-1 rounded-full bg-chrome-dark overflow-hidden">
                          <div
                            className="h-full rounded-full transition-[width] duration-300"
                            style={{
                              width: `${memPct}%`,
                              backgroundColor: memPct >= 85 ? "var(--danger)" : "var(--success)",
                            }}
                          />
                        </div>
                      </div>
                    )}
                  </button>
                )}

                {/* 4. Footer Links */}
                <div className="flex items-center justify-between gap-2 pt-0.5 px-0.5">
                  {status.job?.log ? (
                    <button
                      type="button"
                      className="inline-flex items-center gap-1 h-7 px-2 rounded-[7px] border-0 bg-transparent text-2xs text-muted hover:text-strong hover:bg-hover transition-colors duration-[60ms] cursor-pointer"
                      onClick={() => {
                        closePopover(false);
                        setDetails(true);
                      }}
                    >
                      <FileText size={12} strokeWidth={1.65} aria-hidden="true" />
                      <span>操作详情</span>
                    </button>
                  ) : (
                    <span />
                  )}

                  <button
                    type="button"
                    className="inline-flex items-center gap-1.5 h-7 px-2.5 rounded-[7px] border-0 bg-transparent text-xs font-medium text-ink hover:text-strong hover:bg-hover transition-colors duration-[60ms] cursor-pointer"
                    onClick={() => {
                      closePopover(false);
                      openManagementPage("box-status");
                    }}
                  >
                    <Box size={13} strokeWidth={1.6} className="text-muted" aria-hidden="true" />
                    <span>完整盒子看板与分享</span>
                    <ArrowRight
                      size={12}
                      strokeWidth={1.65}
                      className="text-muted"
                      aria-hidden="true"
                    />
                  </button>
                </div>
              </m.div>
            </>
          )}
        </AnimatePresence>
      </div>

      {busy && <div className="progress-line" />}
      {armorOpen && armorReport && (
        <ArmorCenterModal
          report={armorReport}
          refreshing={armorQuery.isFetching}
          onRefresh={() => void armorQuery.refetch()}
          onNavigate={navigateArmorRoute}
          onClose={() => setArmorOpen(false)}
        />
      )}
    </header>
  );
}
