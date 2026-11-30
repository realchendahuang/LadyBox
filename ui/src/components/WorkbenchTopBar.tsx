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
  Plug,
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
import type { IdeStatus } from "../features/ide/useIdeWorkspace";
import type { ClaudeProvidersState } from "../features/providers/types";
import { ArmorCenterModal } from "../features/safety/ArmorCenterModal";
import { useArmorReport } from "../features/safety/useArmorReport";
import { isKeyboardModality } from "../focus-modality";
import {
  AnimatePresence,
  MOTION_EASE,
  m,
  reducedMotionMode,
  useReducedMotionActive,
} from "../motion";
import { NetworkLatency, useNetworkLatency } from "../network-latency";
import { BTN_ICON } from "../panel-ui";
import { shortcut } from "../platform";
import type { NetworkStateResult } from "../safety-state";
import { useOverlayStore, useWorkbenchStore } from "../stores";
import type { ProxyState, WorkbenchSettings, WorkbenchStatus } from "../types/workbench";
import { LadyBoxMark } from "./LadyBoxMark";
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
  providersState?: ClaudeProvidersState;
  ideStatus?: IdeStatus;
  onToggleSidebar: () => void;
  onBrandClick: () => void;
  onToggleBrowser?: () => void;
  onOpenBrowser?: () => void;
  onOpenClaudeWeb?: () => void;
  onOpenAccounts?: () => void;
  onOpenProviders?: () => void;
  onStart?: () => Promise<void>;
  onStop: () => Promise<void>;
}

function clampPercent(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function formatGB(bytes: number | undefined): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return "";
  const gb = bytes / 1024 ** 3;
  return `${gb >= 10 ? gb.toFixed(0) : gb.toFixed(1)} GB`;
}

function getFocusableElements(container: HTMLElement | null): HTMLElement[] {
  if (!container) return [];
  return Array.from(
    container.querySelectorAll<HTMLElement>(
      'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
    ),
  );
}

/**
 * Unified 38px global desktop titlebar for LadyBox.
 * Hosts native macOS traffic-light clearance, sidebar toggle, brand mark, drag handle,
 * and a single right-aligned LadyBox status pill that expands into a Control Center popover.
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
  providersState,
  ideStatus,
  onToggleSidebar,
  onBrandClick,
  onToggleBrowser,
  onOpenBrowser,
  onOpenClaudeWeb,
  onOpenAccounts,
  onOpenProviders,
  onStart,
  onStop,
}: WorkbenchTopBarProps) {
  const { appearance } = useAppearance();
  const connectionError = useWorkbenchStore((state) => state.connectionError);
  const startRequest = useWorkbenchStore((state) => state.startRequest);
  const windowVisible = useWorkbenchStore((state) => state.windowVisible);
  const settingsOpen = useWorkbenchStore((state) => state.settingsOpen);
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

  const armorQuery = useArmorReport(Boolean(windowVisible && !connectionError), {
    poll: Boolean(running && !settingsOpen && windowVisible && !connectionError),
  });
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
  const latencyEnabled = Boolean(
    running && !busy && !connectionError && !setupProxy && !settingsOpen,
  );
  const { delayMs } = useNetworkLatency({
    enabled: latencyEnabled,
    revision: proxy?.revision,
    selected: proxy?.selected,
  });

  // Poll live hardware telemetry ONLY while the popover is open, visible, and the VM is running.
  const resources = useBoxResources(
    Boolean(popoverOpen && running && windowVisible && !settingsOpen && !connectionError),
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
  const animateSprites = windowVisible && !settingsOpen && !reducedMotion;
  const moodSprite = selectMoodImage(resolvedMood, { animated: animateSprites });

  const closePopover = useCallback((restoreFocus = false) => {
    setPopoverOpen(false);
    if (restoreFocus) triggerRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!popoverOpen) return undefined;
    const frameId = requestAnimationFrame(() => {
      if (isKeyboardModality()) {
        const focusables = getFocusableElements(popoverRef.current);
        (focusables[0] ?? popoverRef.current)?.focus();
      } else {
        popoverRef.current?.focus();
      }
    });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closePopover(true);
        return;
      }
      if (event.key === "Tab") {
        const container = popoverRef.current;
        if (!container) return;
        const focusables = getFocusableElements(container);
        if (!focusables.length) {
          event.preventDefault();
          container.focus();
          return;
        }
        const first = focusables[0];
        const last = focusables.at(-1);
        const activeEl = document.activeElement as HTMLElement | null;
        if (event.shiftKey) {
          if (!activeEl || activeEl === first || !container.contains(activeEl)) {
            event.preventDefault();
            last?.focus();
          }
        } else if (!activeEl || activeEl === last || !container.contains(activeEl)) {
          event.preventDefault();
          first?.focus();
        }
      }
    };
    const onCloseCommand = () => closePopover(isKeyboardModality());
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("cage-close-modal", onCloseCommand);
    return () => {
      cancelAnimationFrame(frameId);
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("cage-close-modal", onCloseCommand);
    };
  }, [popoverOpen, closePopover]);

  const offlineRunning = Boolean(running && setupProxy && network.mode !== "open");

  const resolvedProviderMode =
    ideStatus?.active_mode === "provider" || ideStatus?.active_mode === "subscription"
      ? ideStatus.active_mode
      : providersState?.active_mode === "provider"
        ? "provider"
        : "subscription";
  const activeProviderId =
    resolvedProviderMode === "provider"
      ? ideStatus?.active_provider_id || providersState?.active_provider_id || ""
      : "";
  const activeProviderRecord =
    resolvedProviderMode === "provider"
      ? (providersState?.providers.find((item) => item.id === activeProviderId) ?? null)
      : null;
  const activeProviderName =
    resolvedProviderMode === "provider"
      ? activeProviderRecord?.name || ideStatus?.active_provider_name || ""
      : "";
  const activeProviderModel =
    resolvedProviderMode === "provider"
      ? activeProviderRecord?.default_model || ideStatus?.active_provider_model || ""
      : "";
  const customProviderActive = Boolean(
    resolvedProviderMode === "provider" && (activeProviderName || activeProviderId),
  );

  const pillLabel = connectionError
    ? "连接中断"
    : busy
      ? runtimeLabel || "处理中"
      : !running
        ? "未启动"
        : !status.ready
          ? runtimeLabel || "浏览器待恢复"
          : network.mode === "open"
            ? "运行中"
            : setupProxy
              ? customProviderActive
                ? "桥接运行中"
                : "离线运行中"
              : network.label;

  const popoverStatusTitle = connectionError
    ? "连接中断"
    : busy
      ? runtimeLabel || moodMeta.label
      : !running
        ? "未启动"
        : healthy
          ? "环境运行正常"
          : offlineRunning
            ? customProviderActive
              ? "自定义模型桥接运行中"
              : "离线运行中"
            : runtimeLabel || moodMeta.label;

  const compactRegion = running && !busy && !connectionError ? status.location?.country || "" : "";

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
      : "";

  const safetyTag = connectionError
    ? { label: "连接中断", tone: "text-danger" }
    : !running
      ? { label: "未启动", tone: "text-muted" }
      : network.mode === "open"
        ? { label: "已放行", tone: "text-success" }
        : network.mode === "checking"
          ? { label: "自检中", tone: "text-accent" }
          : setupProxy
            ? { label: "离线模式", tone: "text-muted" }
            : { label: "未放行", tone: "text-warning" };

  const canWake = !running && !busy && !startRequest && !connectionError;
  const browserReady = Boolean(status.ready && !busy && !connectionError);
  const browserBadge = connectionError
    ? "离线"
    : busy
      ? status.job?.message || "准备中"
      : browserReady
        ? browserTabCount > 0
          ? `${browserTabCount} 个标签`
          : "已就绪"
        : running
          ? "待恢复"
          : "未启动";

  const primaryAccount =
    claudeAccounts.find((account) => account.enabled && account.status === "ready") ??
    claudeAccounts[0];
  const fiveHourPct = primaryAccount?.quota?.five_hour?.used_percentage;
  const accountSummary = primaryAccount
    ? `${primaryAccount.label || primaryAccount.email}${claudeAccounts.length > 1 ? ` · 共 ${claudeAccounts.length} 个` : ""}`
    : "未登录";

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
  const configuredMemBytes =
    typeof resources?.configured_memory_bytes === "number" &&
    Number.isFinite(resources.configured_memory_bytes) &&
    resources.configured_memory_bytes > 0
      ? resources.configured_memory_bytes
      : undefined;
  const balloonedMemory = Boolean(
    typeof guestTotal === "number" &&
      guestTotal > 0 &&
      typeof configuredMemBytes === "number" &&
      configuredMemBytes - guestTotal >= 256 * 1024 * 1024,
  );
  const memCapBytes =
    balloonedMemory && configuredMemBytes && guestTotal && configuredMemBytes > guestTotal
      ? configuredMemBytes
      : guestTotal;
  const memPct =
    typeof memCapBytes === "number" && memCapBytes > 0 && typeof guestUsed === "number"
      ? clampPercent((guestUsed / memCapBytes) * 100)
      : null;
  const memUsedLabel = formatGB(guestUsed);
  const memTotalLabel = formatGB(guestTotal);
  const memConfiguredLabel = formatGB(configuredMemBytes);
  const memDisplayLabel =
    memUsedLabel && memTotalLabel
      ? balloonedMemory
        ? `${memUsedLabel} / ${memTotalLabel} 弹性池`
        : `${memUsedLabel} / ${memTotalLabel}`
      : `${memPct}%`;
  const showResources = Boolean(running && (cpuPct !== null || memPct !== null));

  return (
    <header className="workbench-topbar macos-titlebar-drag relative h-[38px] min-h-[38px] flex items-center justify-between gap-2 px-2.5 bg-transparent text-ink select-none flex-none z-30">
      {/* Left zone: sidebar toggle + brand mark */}
      <div className="workbench-topbar-left flex items-center gap-1 min-w-0 flex-none">
        <button
          type="button"
          className={`${BTN_ICON} w-7 h-7 min-h-7 rounded-sm text-muted hover:text-strong`}
          onClick={onToggleSidebar}
          aria-label={sidebarCollapsed ? "展开侧栏" : "收起侧栏"}
          title={shortcut(sidebarCollapsed ? "展开侧栏 ⌘B" : "收起侧栏 ⌘B")}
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
          className="workbench-brand inline-flex items-center gap-1.5 h-7 px-1.5 rounded-sm border-0 bg-transparent font-serif font-medium text-[14px] tracking-[-0.01em] text-strong transition-colors duration-[60ms] hover:bg-hover cursor-[var(--control-cursor,default)]"
          onClick={onBrandClick}
        >
          <LadyBoxMark className="w-[18px] h-[18px] flex-none" />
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
                  className="inline-flex items-center gap-1.5 h-6 px-2.5 rounded-full border border-ds-card-border bg-paper/85 dark:bg-chrome/85 text-xs text-muted hover:text-strong hover:border-[var(--claude-border-strong)] cursor-[var(--control-cursor,default)] max-w-full"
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
                <span className="inline-flex items-center gap-1.5 h-6 px-2.5 rounded-full border border-ds-card-border bg-paper/75 dark:bg-chrome/75 text-xs text-muted max-w-full">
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

      {/* Right zone: optional app update badge + runtime-only isolated browser button + LadyBox status pill */}
      <div className="workbench-topbar-right relative flex items-center gap-1.5 flex-none">
        <AppUpdateButton updates={appUpdates} />

        {armorReport &&
          (() => {
            const armorScoreLabel =
              armorReport.max_achievable_score > 0 && armorReport.max_achievable_score < 100
                ? `${armorReport.total_score}/${armorReport.max_achievable_score} 分`
                : `${armorReport.total_score} 分`;
            return (
              <button
                type="button"
                className={`topbar-armor-pill claude-spring-press inline-flex items-center gap-1 h-[26px] px-2.5 rounded-full border text-xs tabular-nums whitespace-nowrap cursor-[var(--control-cursor,default)] transition-colors duration-[80ms] ${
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
                aria-label={`安全评分：${armorScoreLabel}`}
                title={`点击打开安全检查与评分（${armorReport.total_score} / ${armorReport.max_achievable_score} 分）`}
              >
                {armorReport.tier === "hardened" ? (
                  <ShieldCheck size={12.5} strokeWidth={1.75} aria-hidden="true" />
                ) : (
                  <Shield size={12.5} strokeWidth={1.75} aria-hidden="true" />
                )}
                <span className="text-xs font-medium leading-none">{armorScoreLabel}</span>
                {armorHighAlerts > 0 && (
                  <span
                    className="w-1.5 h-1.5 rounded-full bg-danger shrink-0"
                    aria-hidden="true"
                  />
                )}
              </button>
            );
          })()}

        <AnimatePresence initial={false}>
          {browserReady && (onToggleBrowser || onOpenBrowser) && (
            <m.button
              key="topbar-browser-btn"
              type="button"
              initial={{ opacity: 0, scale: 0.94 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.94 }}
              transition={{ duration: 0.14, ease: MOTION_EASE }}
              className={`topbar-browser-button claude-spring-press inline-flex items-center gap-1.5 h-[26px] px-2.5 rounded-full border text-xs tabular-nums whitespace-nowrap cursor-[var(--control-cursor,default)] transition-colors duration-[80ms] ${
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
                browserTabCount > 0 ? `隔离浏览器（${browserTabCount} 个标签页）` : "隔离浏览器"
              }
              title="打开或切换隔离浏览器"
            >
              <Globe2
                size={13}
                strokeWidth={1.6}
                className={browserActive ? "text-accent shrink-0" : "text-muted shrink-0"}
                aria-hidden="true"
              />
              <span className="text-xs font-medium leading-none max-[600px]:hidden">浏览器</span>
              {browserTabCount > 0 && (
                <span className="px-1.5 py-[1px] rounded-full bg-chrome-dark/85 text-2xs font-mono tabular-nums text-ink leading-tight">
                  {browserTabCount}
                </span>
              )}
            </m.button>
          )}
        </AnimatePresence>

        <button
          ref={triggerRef}
          type="button"
          className={`box-status-pill claude-spring-press group inline-flex items-center gap-1.5 h-[26px] pl-2 pr-2 rounded-full border text-xs tabular-nums whitespace-nowrap cursor-[var(--control-cursor,default)] transition-colors duration-[80ms] ${
            popoverOpen
              ? "bg-paper dark:bg-chrome border-[var(--claude-border-strong)] text-strong shadow-xs"
              : "bg-paper/88 dark:bg-chrome/88 border-ds-card-border text-ink hover:bg-paper dark:hover:bg-chrome hover:border-[var(--claude-border-strong)] hover:text-strong"
          }`}
          onClick={() => setPopoverOpen((prev) => !prev)}
          aria-haspopup="dialog"
          aria-expanded={popoverOpen}
          aria-controls={popoverId}
          aria-label={`环境状态：${pillLabel}`}
          title={`打开 LadyBox 控制中心（${moodMeta.label}）`}
        >
          {/* Crisp high-contrast status dot (replaces blurry 14px downscaled avatar) */}
          <span
            className={`inline-block w-2 h-2 rounded-full shrink-0 ${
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
                : offlineRunning
                  ? customProviderActive
                    ? "var(--success)"
                    : "var(--claude-sky)"
                  : moodMeta.auraColor,
            }}
            aria-hidden="true"
          />

          <span className="font-medium text-xs text-strong leading-none">{pillLabel}</span>

          <span className="h-2.5 w-px bg-line/90 shrink-0" aria-hidden="true" />

          <EnvironmentShield size={12} healthy={healthy} />

          {compactRegion && (
            <span className="text-xs text-muted truncate max-w-[64px] max-[780px]:hidden">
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
                className="fixed inset-0 z-[39] bg-transparent macos-titlebar-no-drag"
                data-macos-no-drag="true"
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
                tabIndex={-1}
                aria-label="LadyBox 控制中心"
                data-macos-no-drag="true"
                initial={{ opacity: 0, y: -6, scale: 0.98 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: -5, scale: 0.98 }}
                transition={{ duration: 0.16, ease: MOTION_EASE }}
                className="box-control-popover macos-titlebar-no-drag absolute right-0 top-[calc(100%+7px)] z-40 w-[336px] max-w-[calc(100vw-20px)] max-h-[calc(100vh-56px)] overflow-y-auto rounded-xl border border-[var(--claude-border-strong)] bg-paper dark:bg-chrome p-2.5 shadow-popover text-ink flex flex-col gap-2 focus:outline-none"
              >
                {/* 1. Mini Glass-Box Hero Header + Primary Power Control */}
                <div className="flex items-center gap-2.5 rounded-lg border border-ds-card-border bg-ds-card dark:bg-chrome-dark/65 p-2.5">
                  <span
                    className="relative flex-none w-[46px] h-[46px] rounded-md border border-ds-card-border bg-paper dark:bg-chrome overflow-hidden flex items-center justify-center"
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
                          backgroundColor: connectionError
                            ? "var(--danger)"
                            : offlineRunning
                              ? customProviderActive
                                ? "var(--success)"
                                : "var(--claude-sky)"
                              : moodMeta.auraColor,
                        }}
                        aria-hidden="true"
                      />
                      <span className="truncate font-medium text-xs text-strong">
                        {busy && status.job?.message ? status.job.message : popoverStatusTitle}
                      </span>
                    </div>
                  </div>

                  {!running && !busy && onStart ? (
                    <button
                      type="button"
                      className="claude-spring-press inline-flex items-center justify-center gap-1 h-7 px-2.5 rounded-md border border-transparent bg-[var(--claude-btn-clay-bg)] hover:enabled:bg-[var(--claude-clay-emphasized)] text-[var(--claude-btn-clay-fg)] text-xs font-medium whitespace-nowrap cursor-[var(--control-cursor,default)] disabled:opacity-45 disabled:cursor-default shrink-0"
                      disabled={!canWake}
                      onClick={() => {
                        closePopover(false);
                        void onStart();
                      }}
                    >
                      <Power size={12} strokeWidth={1.65} aria-hidden="true" />
                      <span>启动</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="claude-spring-press inline-flex items-center justify-center gap-1 h-7 px-2.5 rounded-md border border-ds-card-border bg-paper dark:bg-chrome hover:enabled:bg-hover hover:enabled:border-[var(--claude-border-strong)] text-ink hover:enabled:text-strong text-xs font-medium whitespace-nowrap cursor-[var(--control-cursor,default)] disabled:opacity-45 disabled:cursor-default shrink-0"
                      disabled={
                        Boolean(startRequest) ||
                        (!running && !busy) ||
                        (status.job?.kind === "stop" && busy)
                      }
                      onClick={() => {
                        closePopover(false);
                        void onStop();
                      }}
                      title="停止隔离环境"
                    >
                      <Power size={12} strokeWidth={1.65} aria-hidden="true" />
                      <span>停止</span>
                    </button>
                  )}
                </div>

                {/* 2. Box Capabilities & Environment Telemetry Rows */}
                <div className="rounded-lg border border-ds-card-border bg-paper dark:bg-chrome-dark/35 overflow-hidden divide-y divide-ds-hairline">
                  {/* Row 1: Isolated Browser + claude.ai Shortcut */}
                  <div className="flex items-center min-h-[42px] hover:bg-hover/65 transition-colors duration-[60ms]">
                    <button
                      type="button"
                      className="flex-1 min-w-0 px-3 py-2 flex items-center gap-2.5 text-left border-0 bg-transparent cursor-[var(--control-cursor,default)] disabled:opacity-55 disabled:cursor-default"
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
                      <span className="flex-1 min-w-0 text-xs font-medium text-strong truncate">
                        隔离浏览器
                      </span>
                    </button>
                    {browserReady ? (
                      onOpenClaudeWeb && !offlineRunning && !setupProxy ? (
                        <div className="mr-2.5 flex items-center gap-1.5 flex-none">
                          {browserTabCount > 0 && (
                            <span className="text-xs text-muted tabular-nums">{browserBadge}</span>
                          )}
                          <button
                            type="button"
                            className="claude-spring-press inline-flex items-center gap-1 h-6 px-2 rounded-full border border-ds-card-border bg-ds-card dark:bg-chrome hover:bg-paper hover:border-[var(--claude-border-strong)] text-2xs font-medium text-ink hover:text-strong cursor-[var(--control-cursor,default)] transition-colors duration-[60ms]"
                            onClick={() => {
                              closePopover(false);
                              onOpenClaudeWeb();
                            }}
                          >
                            <WarmRayMark size={11} className="text-accent shrink-0" />
                            <span>claude.ai</span>
                          </button>
                        </div>
                      ) : (
                        <>
                          <span className="text-xs text-muted shrink-0 mr-1 tabular-nums">
                            {browserBadge}
                          </span>
                          <ChevronRight
                            size={13}
                            strokeWidth={1.65}
                            className="text-subtle shrink-0 mr-3 pointer-events-none"
                            aria-hidden="true"
                          />
                        </>
                      )
                    ) : (
                      <span className="text-xs text-subtle shrink-0 mr-3">{browserBadge}</span>
                    )}
                  </div>

                  {/* Row 2: Claude Accounts */}
                  <button
                    type="button"
                    className="w-full min-h-[42px] px-3 py-2 flex items-center gap-2.5 text-left border-0 bg-transparent hover:bg-hover transition-colors duration-[60ms] cursor-[var(--control-cursor,default)]"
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
                    <span className="flex-1 min-w-0 text-xs font-medium text-strong truncate">
                      Claude 账号
                    </span>
                    <span className="text-xs text-muted truncate max-w-[140px]">
                      {accountSummary}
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

                  {/* Row 2.5: Custom Model Providers */}
                  <button
                    type="button"
                    className="w-full min-h-[42px] px-3 py-2 flex items-center gap-2.5 text-left border-0 bg-transparent hover:bg-hover transition-colors duration-[60ms] cursor-[var(--control-cursor,default)]"
                    onClick={() => {
                      closePopover(false);
                      if (onOpenProviders) onOpenProviders();
                      else openSettings("providers");
                    }}
                  >
                    <Plug
                      size={15}
                      strokeWidth={1.6}
                      className={
                        customProviderActive ? "text-success shrink-0" : "text-muted shrink-0"
                      }
                      aria-hidden="true"
                    />
                    <span className="flex-1 min-w-0 text-xs font-medium text-strong truncate">
                      模型供应商
                    </span>
                    <span className="text-xs text-muted truncate max-w-[140px]">
                      {customProviderActive
                        ? [activeProviderName || "自定义供应商", activeProviderModel]
                            .filter(Boolean)
                            .join(" · ")
                        : "官方订阅"}
                    </span>
                    {customProviderActive && (
                      <span className="text-xs font-medium text-[color-mix(in_srgb,var(--success)_52%,var(--ink))] shrink-0">
                        使用中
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
                    className="w-full min-h-[42px] px-3 py-2 flex items-center gap-2.5 text-left border-0 bg-transparent hover:bg-hover transition-colors duration-[60ms] cursor-[var(--control-cursor,default)]"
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
                    <span className="flex-1 min-w-0 text-xs font-medium text-strong truncate">
                      网络安全
                    </span>
                    <span className={`text-xs font-medium shrink-0 ${safetyTag.tone}`}>
                      {safetyTag.label}
                    </span>
                    <ChevronRight
                      size={13}
                      strokeWidth={1.65}
                      className="text-subtle shrink-0"
                      aria-hidden="true"
                    />
                  </button>

                  {/* Row 4: Proxy Exit & Live Latency */}
                  <div className="flex items-center min-h-[42px] hover:bg-hover/65 transition-colors duration-[60ms]">
                    <button
                      type="button"
                      className="flex-1 min-w-0 px-3 py-2 flex items-center gap-2.5 text-left border-0 bg-transparent cursor-[var(--control-cursor,default)]"
                      onClick={() => {
                        closePopover(false);
                        openSettings("network", setupProxy ? "add-proxy-source" : "");
                      }}
                    >
                      <MapPin
                        size={15}
                        strokeWidth={1.6}
                        className="text-muted shrink-0"
                        aria-hidden="true"
                      />
                      <span className="flex-1 min-w-0 text-xs font-medium text-strong truncate">
                        代理出口
                      </span>
                      {exitSummary ? (
                        <span className="text-xs text-muted truncate max-w-[140px]">
                          {exitSummary}
                        </span>
                      ) : !latencyEnabled ? (
                        <span className="text-xs text-subtle shrink-0">
                          {setupProxy ? "未配置" : "未选择"}
                        </span>
                      ) : null}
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

                  {/* Row 5: Environment Clock & Timezone */}
                  <button
                    type="button"
                    className="w-full min-h-[42px] px-3 py-2 flex items-center gap-2.5 text-left border-0 bg-transparent hover:bg-hover transition-colors duration-[60ms] cursor-[var(--control-cursor,default)]"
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
                    <span className="flex-1 min-w-0 text-xs font-medium text-strong truncate">
                      环境时间
                    </span>
                    <span className="text-xs text-muted truncate max-w-[110px]">
                      {settings.timezone}
                    </span>
                    <span className="text-muted shrink-0">
                      <EnvironmentClock
                        timezone={settings.timezone}
                        clock12Hour={Boolean(settings.clock_12_hour)}
                        active={popoverOpen && windowVisible && !settingsOpen}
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

                {/* 3. Live Hardware Resources (single-column stacked rows so labels never wrap or truncate) */}
                {showResources && (
                  <button
                    type="button"
                    className="w-full rounded-lg border border-ds-card-border bg-ds-card/70 dark:bg-chrome-dark/45 hover:bg-hover px-3 py-2.5 flex flex-col gap-2.5 text-left transition-colors duration-[60ms] cursor-[var(--control-cursor,default)]"
                    onClick={() => {
                      closePopover(false);
                      openSettings("resources");
                    }}
                    title="调整隔离环境 CPU 与内存配额"
                  >
                    {cpuPct !== null && (
                      <div className="grid gap-1 min-w-0">
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <span className="inline-flex items-center gap-1.5 text-muted shrink-0 whitespace-nowrap">
                            <Cpu size={12} strokeWidth={1.65} aria-hidden="true" />
                            CPU
                          </span>
                          <span className="font-mono tabular-nums text-strong font-medium shrink-0 whitespace-nowrap">
                            {cpuPct}%
                          </span>
                        </div>
                        <div className="h-1.5 rounded-full bg-chrome-dark overflow-hidden">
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
                      <div
                        className="grid gap-1 min-w-0"
                        title={
                          balloonedMemory && memUsedLabel && memTotalLabel && memConfiguredLabel
                            ? `已用 ${memUsedLabel} / 当前弹性池 ${memTotalLabel}（配额上限 ${memConfiguredLabel}）`
                            : undefined
                        }
                      >
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <span className="inline-flex items-center gap-1.5 text-muted shrink-0 whitespace-nowrap">
                            <MemoryStick size={12} strokeWidth={1.65} aria-hidden="true" />
                            内存
                          </span>
                          <span className="font-mono tabular-nums text-strong font-medium shrink-0 whitespace-nowrap">
                            {memDisplayLabel}
                          </span>
                        </div>
                        <div className="h-1.5 rounded-full bg-chrome-dark overflow-hidden">
                          <div
                            className="h-full rounded-full transition-[width] duration-300"
                            style={{
                              width: `${memPct}%`,
                              backgroundColor: memPct >= 85 ? "var(--danger)" : "var(--success)",
                            }}
                          />
                        </div>
                        {balloonedMemory && memConfiguredLabel && (
                          <div className="text-[11px] text-subtle tabular-nums text-right">
                            配额上限 {memConfiguredLabel}
                          </div>
                        )}
                      </div>
                    )}
                  </button>
                )}

                {/* 4. Footer Links */}
                <div className="flex items-center justify-between gap-2 pt-0.5 px-0.5">
                  {status.job?.log ? (
                    <button
                      type="button"
                      className="inline-flex items-center gap-1 h-7 px-2 rounded-sm border-0 bg-transparent text-xs text-muted hover:text-strong hover:bg-hover transition-colors duration-[60ms] cursor-[var(--control-cursor,default)]"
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
                    className="inline-flex items-center gap-1.5 h-7 px-2.5 rounded-sm border-0 bg-transparent text-xs font-medium text-ink hover:text-strong hover:bg-hover transition-colors duration-[60ms] cursor-[var(--control-cursor,default)]"
                    onClick={() => {
                      closePopover(false);
                      openManagementPage("box-status");
                    }}
                  >
                    <Box size={13} strokeWidth={1.6} className="text-muted" aria-hidden="true" />
                    <span>环境状态与分享</span>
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
      <AnimatePresence>
        {armorOpen && armorReport && (
          <ArmorCenterModal
            key="armor-center-modal"
            report={armorReport}
            refreshing={armorQuery.isFetching}
            onRefresh={() => void armorQuery.refetch()}
            onNavigate={navigateArmorRoute}
            onClose={() => setArmorOpen(false)}
          />
        )}
      </AnimatePresence>
    </header>
  );
}
