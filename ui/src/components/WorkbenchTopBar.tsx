import { Dialog as BaseDialog } from "@base-ui/react/dialog";
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock3,
  Columns2,
  Cpu,
  FileText,
  Globe2,
  Info,
  MapPin,
  MemoryStick,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Plug,
  Power,
  Search,
  Shield,
  ShieldAlert,
  ShieldCheck,
  UsersRound,
} from "lucide-react";
import {
  type CSSProperties,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { AppUpdateButton, type UseAppUpdatesResult } from "../app-updates";
import { useAppearance } from "../appearance";
import type { ClaudeAccountProfile } from "../claude-accounts";
import { EnvironmentClock } from "../environment-clock";
import { selectSpriteImage } from "../features/box-status/boxAssets";
import {
  LADY_BOX_MOODS,
  type LadyBoxMood,
  type LadyBoxPlayfulPose,
  pickTapPose,
} from "../features/box-status/boxStateMachine";
import { useBoxResources } from "../features/box-status/useBoxResources";
import type { IdeStatus } from "../features/ide/useIdeWorkspace";
import type { ClaudeProvidersState } from "../features/providers/types";
import { deriveSafetyOverviewState } from "../features/safety/safetyHelpers";
import { useArmorReport } from "../features/safety/useArmorReport";
import { isKeyboardModality } from "../focus-modality";
import {
  AnimatePresence,
  MOTION_EASE,
  m,
  reducedMotionMode,
  TONE_EXIT_TRANSITION,
  useReducedMotionActive,
} from "../motion";
import { NetworkLatency } from "../network-latency";
import type { NetworkStateResult } from "../safety-state";
import { useNativeOverlayMask, useOverlayStore, useWorkbenchStore } from "../stores";
import type { BrowserDisplayMode } from "../stores/ide";
import type { WorkspaceTab } from "../stores/workspace";
import type { ProxyState, WorkbenchSettings, WorkbenchStatus } from "../types/workbench";
import { LadyBoxMark } from "./LadyBoxMark";
import {
  TONE_ICON_STROKE,
  ToneButton,
  ToneGlassSurfaceContext,
  ToneGlassTierContext,
  ToneKbd,
  ToneProgress,
  ToneSpinner,
  useModalStack,
  useToneBasePortal,
} from "./tone";
import { WarmRayMark } from "./WarmRayMark";
import { WorkbenchTabStrip } from "./WorkbenchTabStrip";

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
  showSidebarToggle?: boolean;
  sidebarCollapsed: boolean;
  appUpdates: UseAppUpdatesResult;
  browserTabCount?: number;
  browserActive?: boolean;
  browserDisplayMode?: BrowserDisplayMode;
  showUnifiedTabs?: boolean;
  activeProjectLabel?: string;
  browserTabs?: readonly WorkspaceTab[];
  activeBrowserTabId?: string;
  claudeAccounts?: readonly ClaudeAccountProfile[];
  providersState?: ClaudeProvidersState;
  ideStatus?: IdeStatus;
  onToggleSidebar: () => void;
  onBrandClick: () => void;
  onSelectWorkspace?: () => void;
  onSelectBrowserTab?: (tabId: string) => void;
  onNewBrowserTab?: () => void;
  onNewIncognitoBrowserTab?: () => void;
  onCloseBrowserTab?: (tab: WorkspaceTab) => void;
  onCloseOtherBrowserTabs?: (keepTabId: string) => void;
  onReloadBrowserTab?: (tabId: string) => void;
  onSetBrowserDisplayMode?: (mode: BrowserDisplayMode) => void;
  onCopyBrowserUrl?: (url: string) => void;
  onToggleBrowser?: () => void;
  onOpenBrowser?: () => void;
  onOpenClaudeWeb?: () => void;
  onOpenAccounts?: () => void;
  onOpenProviders?: () => void;
  onOpenCommandPalette?: () => void;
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

function formatShortTimezone(timezone?: string): string {
  const raw = (timezone || "").trim();
  if (!raw) return "";
  const parts = raw.split("/");
  const city = parts[parts.length - 1] || raw;
  return city.replace(/_/g, " ");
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
  showSidebarToggle = false,
  sidebarCollapsed,
  appUpdates,
  browserTabCount = 0,
  browserActive = false,
  browserDisplayMode = "docked",
  showUnifiedTabs = false,
  activeProjectLabel = "",
  browserTabs = [],
  activeBrowserTabId,
  claudeAccounts = [],
  providersState,
  ideStatus,
  onToggleSidebar,
  onBrandClick,
  onSelectWorkspace,
  onSelectBrowserTab,
  onNewBrowserTab,
  onNewIncognitoBrowserTab,
  onCloseBrowserTab,
  onCloseOtherBrowserTabs,
  onReloadBrowserTab,
  onSetBrowserDisplayMode,
  onCopyBrowserUrl,
  onToggleBrowser,
  onOpenBrowser,
  onOpenClaudeWeb,
  onOpenAccounts,
  onOpenProviders,
  onOpenCommandPalette,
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

  const openSafetyCenter = useOverlayStore((state) => state.openSafetyCenter);
  const setDetails = useOverlayStore((state) => state.setDetails);

  const [popoverOpen, setPopoverOpen] = useState(false);
  const [popoverPos, setPopoverPos] = useState<{ top: number; right: number }>({
    top: 45,
    right: 10,
  });
  const [heroTapPose, setHeroTapPose] = useState<LadyBoxPlayfulPose | null>(null);
  const heroTapCountRef = useRef(0);
  const heroTapTimerRef = useRef<number | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const popoverId = useId();
  const portal = useToneBasePortal();

  useEffect(() => {
    return () => {
      if (heroTapTimerRef.current !== null) {
        window.clearTimeout(heroTapTimerRef.current);
      }
    };
  }, []);

  const handleHeroTap = useCallback(() => {
    heroTapCountRef.current += 1;
    setHeroTapPose(pickTapPose(heroTapCountRef.current));
    if (heroTapTimerRef.current !== null) {
      window.clearTimeout(heroTapTimerRef.current);
    }
    heroTapTimerRef.current = window.setTimeout(() => {
      heroTapTimerRef.current = null;
      setHeroTapPose(null);
    }, 2200);
  }, []);

  const armorQuery = useArmorReport(Boolean(windowVisible && !connectionError), {
    poll: Boolean(running && !settingsOpen && windowVisible && !connectionError),
  });
  const armorReport = armorQuery.data ?? null;
  const safetyPill = armorReport ? deriveSafetyOverviewState(armorReport) : null;
  const safetyTitle = safetyPill
    ? safetyPill.headline.includes(safetyPill.pillLabel)
      ? `${safetyPill.headline} · 打开安全中心`
      : `${safetyPill.headline}（${safetyPill.pillLabel}）· 打开安全中心`
    : "";

  const healthy = Boolean(status.ready && network.mode === "open" && !connectionError);
  const latencyEnabled = Boolean(
    running && !busy && !connectionError && !setupProxy && !settingsOpen,
  );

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
  const moodSprite = selectSpriteImage(heroTapPose ?? resolvedMood, { animated: animateSprites });

  const closePopover = useCallback((restoreFocus = false) => {
    setPopoverOpen(false);
    if (restoreFocus) triggerRef.current?.focus();
  }, []);

  const handleEscapeClose = useCallback(() => {
    closePopover(true);
  }, [closePopover]);

  useModalStack(popoverOpen, handleEscapeClose, "floating");
  useNativeOverlayMask(popoverOpen);

  useEffect(() => {
    if (settingsOpen && popoverOpen) {
      setPopoverOpen(false);
    }
  }, [settingsOpen, popoverOpen]);

  useLayoutEffect(() => {
    if (!popoverOpen) return undefined;
    const updatePosition = () => {
      const rect = triggerRef.current?.getBoundingClientRect();
      if (rect && (rect.width > 0 || rect.height > 0)) {
        setPopoverPos({
          top: Math.round(rect.bottom + 7),
          right: Math.max(10, Math.round(window.innerWidth - rect.right)),
        });
      } else {
        setPopoverPos({ top: 45, right: 10 });
      }
    };
    updatePosition();
    window.addEventListener("resize", updatePosition);
    return () => window.removeEventListener("resize", updatePosition);
  }, [popoverOpen]);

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
        event.stopImmediatePropagation();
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
    window.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("cage-close-modal", onCloseCommand);
    return () => {
      cancelAnimationFrame(frameId);
      window.removeEventListener("keydown", onKeyDown, true);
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
  const bridgeError = providersState?.bridge_error?.trim() || "";
  const bridgeRunning = Boolean(providersState?.bridge_running);

  const renderStatusGlyph = (size: number) => {
    if (connectionError || (offlineRunning && customProviderActive && bridgeError)) {
      return (
        <AlertCircle
          size={size}
          strokeWidth={TONE_ICON_STROKE}
          absoluteStrokeWidth
          className="shrink-0 text-[var(--tone-danger)]"
          aria-hidden="true"
        />
      );
    }
    if (
      busy ||
      moodMeta.scanning ||
      resolvedMood === "working" ||
      (offlineRunning && customProviderActive && !bridgeRunning)
    ) {
      return (
        <ToneSpinner size={size} animated={animateSprites} className="text-[var(--tone-accent)]" />
      );
    }
    if (!running) {
      return (
        <Moon
          size={size}
          strokeWidth={TONE_ICON_STROKE}
          absoluteStrokeWidth
          className="shrink-0 text-[var(--tone-ink-muted)]"
          aria-hidden="true"
        />
      );
    }
    if (healthy || (offlineRunning && customProviderActive && bridgeRunning)) {
      return (
        <CheckCircle2
          size={size}
          strokeWidth={TONE_ICON_STROKE}
          absoluteStrokeWidth
          className="shrink-0 text-[var(--tone-success)]"
          aria-hidden="true"
        />
      );
    }
    if (offlineRunning) {
      return (
        <Info
          size={size}
          strokeWidth={TONE_ICON_STROKE}
          absoluteStrokeWidth
          className="shrink-0 text-[var(--tone-info)]"
          aria-hidden="true"
        />
      );
    }
    return (
      <AlertTriangle
        size={size}
        strokeWidth={TONE_ICON_STROKE}
        absoluteStrokeWidth
        className="shrink-0 text-[var(--tone-warning)]"
        aria-hidden="true"
      />
    );
  };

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
                ? bridgeError
                  ? "桥接异常"
                  : bridgeRunning
                    ? "桥接运行中"
                    : "桥接连接中"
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
              ? bridgeError
                ? "自定义模型桥接异常"
                : bridgeRunning
                  ? "自定义模型桥接运行中"
                  : "自定义模型桥接连接中"
              : "离线运行中"
            : runtimeLabel || moodMeta.label;

  const popoverStatusSubtitle = connectionError
    ? "请检查后台连接"
    : busy || !running || healthy
      ? ""
      : offlineRunning
        ? customProviderActive
          ? bridgeError || (bridgeRunning ? "" : "正在建立本机模型桥接")
          : "仅本地工作区可用"
        : "等待网络与环境检查";

  const shortTimezone = formatShortTimezone(settings.timezone);
  const showOfflineQuickActions = Boolean(
    running && !busy && !connectionError && (offlineRunning || network.mode !== "open"),
  );
  const showProviderQuickAction = !customProviderActive || Boolean(bridgeError);
  const providerSummary = customProviderActive
    ? [activeProviderName || "自定义供应商", activeProviderModel].filter(Boolean).join(" · ")
    : "官方订阅";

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
    ? { label: "连接中断", tone: "text-[var(--tone-danger-ink)]" }
    : !running
      ? { label: "未启动", tone: "text-[var(--tone-ink-muted)]" }
      : network.mode === "open"
        ? { label: "已放行", tone: "text-[var(--tone-success-ink)]" }
        : network.mode === "checking"
          ? { label: "自检中", tone: "text-[var(--tone-accent-ink)]" }
          : setupProxy
            ? { label: "离线模式", tone: "text-[var(--tone-ink-muted)]" }
            : { label: "未放行", tone: "text-[var(--tone-warning-ink)]" };

  const canWake = !running && !busy && !startRequest && !connectionError;
  const browserReady = Boolean(status.ready && !busy && !connectionError);
  const unifiedTabsActive = Boolean(
    showUnifiedTabs &&
    browserReady &&
    onSelectWorkspace &&
    onSelectBrowserTab &&
    onNewBrowserTab &&
    onCloseBrowserTab,
  );
  const isSplitBrowser = Boolean(browserActive && browserDisplayMode === "docked");
  const showSplitControl = Boolean(browserReady && unifiedTabsActive && onToggleBrowser);
  const showClaudeWeb = Boolean(browserReady && onOpenClaudeWeb && !offlineRunning && !setupProxy);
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

  const popoverRowBtnClass =
    "h-auto min-h-[40px] w-full justify-start gap-2.5 rounded-none border-0 bg-transparent px-3 py-2 text-left font-normal transition-[transform,background-color,color] duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)] hover:bg-[var(--tone-bg-hover)]";

  const popoverOverlay = (
    <BaseDialog.Root
      open={popoverOpen}
      modal={false}
      disablePointerDismissal
      onOpenChange={(next, details) => {
        if (!next) {
          closePopover(details.reason === "escape-key");
          return;
        }
        setPopoverOpen(true);
      }}
    >
      <BaseDialog.Portal container={portal.container}>
        <div
          data-tone-portal-layer="true"
          {...portal.attrs}
          className={portal.className || undefined}
          style={{
            display: "contents",
            ...(portal.inlineVars as CSSProperties),
          }}
        >
          <div
            className="macos-titlebar-no-drag fixed inset-0 z-tone-dock bg-transparent"
            data-macos-no-drag="true"
            aria-hidden="true"
            onPointerDown={(event) => {
              event.stopPropagation();
              closePopover(false);
            }}
          />
          <BaseDialog.Popup
            ref={popoverRef}
            id={popoverId}
            initialFocus={false}
            finalFocus={false}
            tabIndex={-1}
            aria-label="LadyBox 控制中心"
            data-slot="popover"
            data-tone-modal-stack="true"
            data-macos-no-drag="true"
            data-tone-glass-surface="true"
            data-tone-glass-tier="floating"
            style={
              {
                top: popoverPos.top,
                right: popoverPos.right,
                "--tone-parent-radius": "var(--tone-radius-xl)",
                "--tone-parent-pad": "10px",
                "--tone-radius-concentric": "calc(var(--tone-radius-xl) - 10px)",
              } as CSSProperties
            }
            className="box-control-popover macos-titlebar-no-drag tone-glass-floating tone-popup-motion tn-prose-cjk tone-focus fixed z-tone-popover max-h-[calc(100dvh-56px)] w-[356px] max-w-[calc(100vw-20px)] overflow-visible rounded-[var(--tone-radius-xl)] border text-[var(--tone-ink)] focus:outline-none focus-visible:shadow-[var(--tone-shadow-focus)]"
          >
            <div className="tone-scrollbar relative z-10 flex max-h-[calc(100dvh-56px)] flex-col gap-2 overflow-y-auto overscroll-contain rounded-[inherit] p-2.5">
              <ToneGlassSurfaceContext.Provider value={true}>
                <ToneGlassTierContext.Provider value="floating">
                  {/* 1. Mini Glass-Box Hero Header + Primary Power Control + Offline Quick Actions */}
                  <div className="flex flex-col gap-2 rounded-[var(--tone-radius-lg)] bg-[var(--tone-glass-nested-bg)] p-2.5">
                    <div className="flex items-center gap-3">
                      <ToneButton
                        variant="ghost"
                        size="icon"
                        onClick={handleHeroTap}
                        title="轻敲玻璃盒互动"
                        aria-label="轻敲玻璃盒互动"
                        className="relative h-[48px] min-h-[48px] w-[48px] flex-none overflow-hidden rounded-[var(--tone-radius-md)] border-0 bg-[var(--tone-bg-subtle)] p-0 hover:bg-[var(--tone-bg-hover)]"
                      >
                        <span className="pointer-events-none absolute top-1 left-1 h-2 w-2 rounded-tl-[2px] border-t border-l border-[color-mix(in_srgb,var(--tone-accent)_50%,var(--tone-border-strong))]" />
                        <span className="pointer-events-none absolute top-1 right-1 h-2 w-2 rounded-tr-[2px] border-t border-r border-[color-mix(in_srgb,var(--tone-accent)_50%,var(--tone-border-strong))]" />
                        <span className="pointer-events-none absolute bottom-1 left-1 h-2 w-2 rounded-bl-[2px] border-b border-l border-[color-mix(in_srgb,var(--tone-accent)_50%,var(--tone-border-strong))]" />
                        <span className="pointer-events-none absolute right-1 bottom-1 h-2 w-2 rounded-br-[2px] border-r border-b border-[color-mix(in_srgb,var(--tone-accent)_50%,var(--tone-border-strong))]" />
                        <img
                          src={moodSprite}
                          alt=""
                          className="h-[40px] w-[40px] object-contain select-none"
                          draggable={false}
                        />
                      </ToneButton>

                      <div className="grid min-w-0 flex-1 gap-0.5">
                        <div className="flex min-w-0 items-center gap-1.5">
                          {renderStatusGlyph(13)}
                          <span className="truncate text-[13px] leading-tight font-semibold text-[var(--tone-ink)]">
                            {busy && status.job?.message ? status.job.message : popoverStatusTitle}
                          </span>
                        </div>
                        {popoverStatusSubtitle && (
                          <span className="truncate text-xs leading-tight text-[var(--tone-ink-muted)]">
                            {popoverStatusSubtitle}
                          </span>
                        )}
                      </div>

                      {!running && !busy && onStart ? (
                        <ToneButton
                          variant="primary"
                          size="xs"
                          className="h-7 shrink-0 rounded-[var(--tone-radius-pill)] px-3 text-xs whitespace-nowrap"
                          disabled={!canWake}
                          onClick={() => {
                            closePopover(false);
                            void onStart();
                          }}
                          title="启动隔离虚拟机"
                        >
                          <Power
                            size={12}
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                            aria-hidden="true"
                          />
                          <span>启动</span>
                        </ToneButton>
                      ) : (
                        <ToneButton
                          variant="secondary"
                          size="xs"
                          className="h-7 shrink-0 rounded-[var(--tone-radius-pill)] px-3 text-xs whitespace-nowrap hover:enabled:border-[var(--tone-danger-border)] hover:enabled:bg-[var(--tone-danger-soft)] hover:enabled:text-[var(--tone-danger-ink)]"
                          disabled={
                            Boolean(startRequest) ||
                            (!running && !busy) ||
                            (status.job?.kind === "stop" && busy)
                          }
                          onClick={() => {
                            closePopover(false);
                            void onStop();
                          }}
                          title="手动停止虚拟机，释放内存与 CPU"
                        >
                          <Power
                            size={12}
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                            aria-hidden="true"
                          />
                          <span>停止</span>
                        </ToneButton>
                      )}
                    </div>

                    {showOfflineQuickActions && (
                      <div className="flex items-center gap-1.5 border-t border-[var(--tone-border-subtle)] pt-2">
                        {showProviderQuickAction && (
                          <ToneButton
                            variant="secondary"
                            size="xs"
                            className="h-7 flex-1 rounded-[var(--tone-radius-pill)] px-2.5 text-xs whitespace-nowrap"
                            onClick={() => {
                              closePopover(false);
                              if (onOpenProviders) onOpenProviders();
                              else openSettings("providers");
                            }}
                          >
                            <Plug
                              size={12}
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                              aria-hidden="true"
                            />
                            <span>配置自定义供应商</span>
                          </ToneButton>
                        )}
                        <ToneButton
                          variant="secondary"
                          size="xs"
                          className={`h-7 rounded-[var(--tone-radius-pill)] px-2.5 text-xs whitespace-nowrap ${
                            showProviderQuickAction ? "shrink-0" : "flex-1"
                          }`}
                          onClick={() => {
                            closePopover(false);
                            openSafetyCenter("checks");
                          }}
                        >
                          <Shield
                            size={12}
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                            aria-hidden="true"
                          />
                          <span>查看网络检查</span>
                        </ToneButton>
                      </div>
                    )}
                  </div>

                  {/* 2. Box Capabilities & Environment Telemetry Rows */}
                  <div className="divide-y divide-[var(--tone-border-subtle)] overflow-hidden rounded-[var(--tone-radius-lg)] bg-[var(--tone-glass-nested-bg)]">
                    {/* Row 1: Isolated Browser + Split Toggle / claude.ai Shortcut */}
                    <div className="flex min-h-[40px] items-center transition-colors duration-[var(--tone-dur-instant)] hover:bg-[var(--tone-bg-hover)]">
                      <ToneButton
                        variant="ghost"
                        size="sm"
                        className="h-auto min-h-[40px] min-w-0 flex-1 justify-start gap-2.5 rounded-none border-0 bg-transparent px-3 py-2 text-left font-normal hover:bg-transparent disabled:opacity-55"
                        disabled={!browserReady || (!onOpenBrowser && !onToggleBrowser)}
                        onClick={() => {
                          closePopover(false);
                          (onOpenBrowser ?? onToggleBrowser)?.();
                        }}
                      >
                        <Globe2
                          size={14}
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                          className={
                            browserReady
                              ? "shrink-0 text-[var(--tone-ink)]"
                              : "shrink-0 text-[var(--tone-ink-muted)]"
                          }
                          aria-hidden="true"
                        />
                        <span className="shrink-0 text-xs font-medium whitespace-nowrap text-[var(--tone-ink)]">
                          隔离浏览器
                        </span>
                        {browserReady && !showSplitControl && !showClaudeWeb && (
                          <span className="tone-tabular min-w-0 flex-1 text-right font-sans text-xs whitespace-nowrap text-[var(--tone-ink-muted)]">
                            {browserBadge}
                          </span>
                        )}
                      </ToneButton>
                      {browserReady ? (
                        showSplitControl || showClaudeWeb ? (
                          <div className="mr-2.5 flex flex-none items-center gap-1.5">
                            {!showSplitControl && browserTabCount > 0 && (
                              <span className="tone-tabular font-sans text-xs whitespace-nowrap text-[var(--tone-ink-muted)]">
                                {browserBadge}
                              </span>
                            )}
                            {showSplitControl && (
                              <ToneButton
                                variant={isSplitBrowser ? "primary" : "secondary"}
                                size="xs"
                                className="h-6 rounded-[var(--tone-radius-pill)] px-2 text-xs whitespace-nowrap"
                                aria-pressed={isSplitBrowser}
                                onClick={() => {
                                  closePopover(false);
                                  onToggleBrowser?.();
                                }}
                              >
                                <Columns2
                                  size={12}
                                  strokeWidth={TONE_ICON_STROKE}
                                  absoluteStrokeWidth
                                  aria-hidden="true"
                                />
                                <span>{isSplitBrowser ? "收起分屏" : "分屏对照"}</span>
                              </ToneButton>
                            )}
                            {showClaudeWeb && (
                              <ToneButton
                                variant="secondary"
                                size="xs"
                                className="h-6 rounded-[var(--tone-radius-pill)] px-2 text-xs whitespace-nowrap"
                                onClick={() => {
                                  closePopover(false);
                                  onOpenClaudeWeb?.();
                                }}
                              >
                                <WarmRayMark
                                  size={12}
                                  className="shrink-0 text-[var(--tone-accent)]"
                                />
                                <span>claude.ai</span>
                              </ToneButton>
                            )}
                          </div>
                        ) : (
                          <ChevronRight
                            size={13}
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                            className="pointer-events-none mr-3 shrink-0 text-[var(--tone-ink-faint)]"
                            aria-hidden="true"
                          />
                        )
                      ) : (
                        <span className="mr-3 shrink-0 text-xs whitespace-nowrap text-[var(--tone-ink-faint)]">
                          {browserBadge}
                        </span>
                      )}
                    </div>

                    {/* Row 2: Claude Accounts */}
                    <ToneButton
                      variant="ghost"
                      size="sm"
                      className={popoverRowBtnClass}
                      onClick={() => {
                        closePopover(false);
                        if (onOpenAccounts) onOpenAccounts();
                        else openSettings("claude-accounts");
                      }}
                    >
                      <UsersRound
                        size={14}
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                        className="shrink-0 text-[var(--tone-ink-muted)]"
                        aria-hidden="true"
                      />
                      <span className="shrink-0 text-xs font-medium whitespace-nowrap text-[var(--tone-ink)]">
                        Claude 账号
                      </span>
                      <span className="flex min-w-0 flex-1 items-center justify-end gap-1.5">
                        <span
                          className="truncate text-xs text-[var(--tone-ink-muted)]"
                          title={accountSummary}
                        >
                          {accountSummary}
                        </span>
                        {typeof fiveHourPct === "number" && (
                          <span className="tone-tabular shrink-0 font-sans text-[length:var(--tone-text-xs)] whitespace-nowrap text-[var(--tone-ink-muted)]">
                            5h {fiveHourPct}%
                          </span>
                        )}
                      </span>
                      <ChevronRight
                        size={13}
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                        className="shrink-0 text-[var(--tone-ink-faint)]"
                        aria-hidden="true"
                      />
                    </ToneButton>

                    {/* Row 2.5: Custom Model Providers */}
                    <ToneButton
                      variant="ghost"
                      size="sm"
                      className={popoverRowBtnClass}
                      onClick={() => {
                        closePopover(false);
                        if (onOpenProviders) onOpenProviders();
                        else openSettings("providers");
                      }}
                    >
                      <Plug
                        size={14}
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                        className={
                          customProviderActive
                            ? "shrink-0 text-[var(--tone-success)]"
                            : "shrink-0 text-[var(--tone-ink-muted)]"
                        }
                        aria-hidden="true"
                      />
                      <span className="shrink-0 text-xs font-medium whitespace-nowrap text-[var(--tone-ink)]">
                        模型供应商
                      </span>
                      <span className="flex min-w-0 flex-1 items-center justify-end gap-1.5">
                        <span
                          className={`truncate text-xs ${
                            customProviderActive
                              ? "font-medium text-[var(--tone-ink)]"
                              : "text-[var(--tone-ink-muted)]"
                          }`}
                          title={providerSummary}
                        >
                          {providerSummary}
                        </span>
                      </span>
                      <ChevronRight
                        size={13}
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                        className="shrink-0 text-[var(--tone-ink-faint)]"
                        aria-hidden="true"
                      />
                    </ToneButton>

                    {/* Row 3: Safety Airlock */}
                    <ToneButton
                      variant="ghost"
                      size="sm"
                      className={popoverRowBtnClass}
                      onClick={() => {
                        closePopover(false);
                        openSafetyCenter(
                          safetyPill?.tone === "danger" || safetyPill?.tone === "warning"
                            ? "overview"
                            : "checks",
                        );
                      }}
                      title={safetyTitle || undefined}
                    >
                      {safetyPill?.tone === "danger" ? (
                        <ShieldAlert
                          size={14}
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                          className="shrink-0 text-[var(--tone-danger)]"
                          aria-hidden="true"
                        />
                      ) : healthy || safetyPill?.tone === "ok" ? (
                        <ShieldCheck
                          size={14}
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                          className="shrink-0 text-[var(--tone-success)]"
                          aria-hidden="true"
                        />
                      ) : (
                        <Shield
                          size={14}
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                          className={
                            safetyPill?.tone === "warning"
                              ? "shrink-0 text-[var(--tone-warning)]"
                              : "shrink-0 text-[var(--tone-ink-muted)]"
                          }
                          aria-hidden="true"
                        />
                      )}
                      <span className="shrink-0 text-xs font-medium whitespace-nowrap text-[var(--tone-ink)]">
                        网络安全
                      </span>
                      <span className="flex min-w-0 flex-1 items-center justify-end gap-1.5">
                        <span
                          className={`truncate text-xs font-medium whitespace-nowrap ${safetyTag.tone}`}
                        >
                          {safetyTag.label}
                        </span>
                        {safetyPill && safetyPill.pillLabel !== safetyTag.label && (
                          <>
                            <span
                              className="text-xs text-[var(--tone-ink-faint)]"
                              aria-hidden="true"
                            >
                              ·
                            </span>
                            <span
                              className={`tone-tabular shrink-0 text-xs font-medium whitespace-nowrap ${
                                safetyPill.tone === "danger"
                                  ? "text-[var(--tone-danger-ink)]"
                                  : safetyPill.tone === "warning"
                                    ? "text-[var(--tone-warning-ink)]"
                                    : safetyPill.tone === "ok"
                                      ? "text-[var(--tone-success-ink)]"
                                      : "text-[var(--tone-ink-muted)]"
                              }`}
                            >
                              {safetyPill.pillLabel}
                            </span>
                          </>
                        )}
                      </span>
                      <ChevronRight
                        size={13}
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                        className="shrink-0 text-[var(--tone-ink-faint)]"
                        aria-hidden="true"
                      />
                    </ToneButton>

                    {/* Row 4: Proxy Exit & Live Latency */}
                    <div className="flex min-h-[40px] items-center transition-colors duration-[var(--tone-dur-instant)] hover:bg-[var(--tone-bg-hover)]">
                      <ToneButton
                        variant="ghost"
                        size="sm"
                        className="h-auto min-h-[40px] min-w-0 flex-1 justify-start gap-2.5 rounded-none border-0 bg-transparent px-3 py-2 text-left font-normal hover:bg-transparent"
                        onClick={() => {
                          closePopover(false);
                          openSettings("network", setupProxy ? "add-proxy-source" : "");
                        }}
                      >
                        <MapPin
                          size={14}
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                          className="shrink-0 text-[var(--tone-ink-muted)]"
                          aria-hidden="true"
                        />
                        <span className="shrink-0 text-xs font-medium whitespace-nowrap text-[var(--tone-ink)]">
                          代理出口
                        </span>
                        {exitSummary ? (
                          <span
                            className="tone-tabular min-w-0 flex-1 truncate text-right text-xs text-[var(--tone-ink-muted)]"
                            title={exitSummary}
                          >
                            {exitSummary}
                          </span>
                        ) : !latencyEnabled ? (
                          <span className="min-w-0 flex-1 text-right text-xs whitespace-nowrap text-[var(--tone-ink-faint)]">
                            {setupProxy ? "未配置" : "未选择"}
                          </span>
                        ) : null}
                      </ToneButton>
                      {latencyEnabled ? (
                        <div className="tone-tabular flex-none pr-2.5 text-[var(--tone-ink-muted)]">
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
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                          className="pointer-events-none mr-3 shrink-0 text-[var(--tone-ink-faint)]"
                          aria-hidden="true"
                        />
                      )}
                    </div>

                    {/* Row 5: Environment Clock & Timezone */}
                    <ToneButton
                      variant="ghost"
                      size="sm"
                      className={popoverRowBtnClass}
                      onClick={() => {
                        closePopover(false);
                        openSettings("region");
                      }}
                    >
                      <Clock3
                        size={14}
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                        className="shrink-0 text-[var(--tone-ink-muted)]"
                        aria-hidden="true"
                      />
                      <span className="shrink-0 text-xs font-medium whitespace-nowrap text-[var(--tone-ink)]">
                        环境时间
                      </span>
                      <span className="flex min-w-0 flex-1 items-center justify-end gap-1.5">
                        {shortTimezone && (
                          <span
                            className="truncate text-xs text-[var(--tone-ink-muted)]"
                            title={settings.timezone}
                          >
                            {shortTimezone}
                          </span>
                        )}
                        <span className="tone-tabular shrink-0 text-xs whitespace-nowrap text-[var(--tone-ink)]">
                          <EnvironmentClock
                            timezone={settings.timezone}
                            clock12Hour={Boolean(settings.clock_12_hour)}
                            active={popoverOpen && windowVisible && !settingsOpen}
                          />
                        </span>
                      </span>
                      <ChevronRight
                        size={13}
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                        className="shrink-0 text-[var(--tone-ink-faint)]"
                        aria-hidden="true"
                      />
                    </ToneButton>

                    {/* Row 6: Global Command Palette */}
                    {onOpenCommandPalette && !connectionError && (
                      <ToneButton
                        variant="ghost"
                        size="sm"
                        data-testid="control-center-command-palette"
                        className={popoverRowBtnClass}
                        onClick={() => {
                          closePopover(false);
                          onOpenCommandPalette();
                        }}
                      >
                        <Search
                          size={14}
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                          className="shrink-0 text-[var(--tone-ink-muted)]"
                          aria-hidden="true"
                        />
                        <span className="shrink-0 text-xs font-medium whitespace-nowrap text-[var(--tone-ink)]">
                          命令面板
                        </span>
                        <span className="flex min-w-0 flex-1 items-center justify-end">
                          <ToneKbd>⌘K</ToneKbd>
                        </span>
                        <ChevronRight
                          size={13}
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                          className="shrink-0 text-[var(--tone-ink-faint)]"
                          aria-hidden="true"
                        />
                      </ToneButton>
                    )}
                  </div>

                  {/* 3. Live Hardware Resources (Recessed Borderless Well Inside Floating Glass) */}
                  {showResources && (
                    <ToneButton
                      variant="ghost"
                      size="sm"
                      className="h-auto w-full rounded-[var(--tone-radius-lg)] border-0 bg-[var(--tone-glass-nested-bg)] px-3 py-2.5 text-left font-normal hover:bg-[var(--tone-bg-hover)] [&_.tone-btn-label]:flex-col [&_.tone-btn-label]:items-stretch [&_.tone-btn-label]:gap-2"
                      onClick={() => {
                        closePopover(false);
                        openSettings("resources");
                      }}
                      title="资源配额"
                    >
                      {cpuPct !== null && (
                        <div className="grid min-w-0 gap-1">
                          <div className="flex items-center justify-between gap-2 text-xs">
                            <span className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-[var(--tone-ink-muted)]">
                              <Cpu
                                size={12}
                                strokeWidth={TONE_ICON_STROKE}
                                absoluteStrokeWidth
                                aria-hidden="true"
                              />
                              CPU
                            </span>
                            <span className="tone-tabular shrink-0 font-sans font-semibold whitespace-nowrap text-[var(--tone-ink)]">
                              {cpuPct}%
                            </span>
                          </div>
                          <ToneProgress
                            value={cpuPct}
                            tone={cpuPct >= 85 ? "danger" : "primary"}
                            size="sm"
                            ariaLabel="CPU 负载"
                          />
                        </div>
                      )}

                      {memPct !== null && (
                        <div
                          className="grid min-w-0 gap-1"
                          title={
                            balloonedMemory && memUsedLabel && memTotalLabel && memConfiguredLabel
                              ? `已用 ${memUsedLabel} / 弹性池 ${memTotalLabel}（上限 ${memConfiguredLabel}）`
                              : undefined
                          }
                        >
                          <div className="flex items-center justify-between gap-2 text-xs">
                            <span className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-[var(--tone-ink-muted)]">
                              <MemoryStick
                                size={12}
                                strokeWidth={TONE_ICON_STROKE}
                                absoluteStrokeWidth
                                aria-hidden="true"
                              />
                              <span>内存</span>
                              {balloonedMemory && memConfiguredLabel && (
                                <span className="tone-tabular font-sans text-xs text-[var(--tone-ink-faint)]">
                                  配额上限 {memConfiguredLabel}
                                </span>
                              )}
                            </span>
                            <span className="tone-tabular shrink-0 font-sans font-semibold whitespace-nowrap text-[var(--tone-ink)]">
                              {memDisplayLabel}
                            </span>
                          </div>
                          <ToneProgress
                            value={memPct}
                            tone={memPct >= 85 ? "danger" : "success"}
                            size="sm"
                            ariaLabel="内存用量"
                          />
                        </div>
                      )}
                    </ToneButton>
                  )}

                  {/* 4. Footer Links */}
                  <div className="flex items-center justify-between gap-2 px-0.5 pt-0.5">
                    {status.job?.log ? (
                      <ToneButton
                        variant="ghost"
                        size="xs"
                        className="h-7 rounded-[var(--tone-radius-sm)] px-2 text-xs text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
                        onClick={() => {
                          closePopover(false);
                          setDetails(true);
                        }}
                      >
                        <FileText
                          size={12}
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                          aria-hidden="true"
                        />
                        <span>操作详情</span>
                      </ToneButton>
                    ) : (
                      <span />
                    )}

                    <ToneButton
                      variant="ghost"
                      size="xs"
                      className="group h-7 rounded-[var(--tone-radius-sm)] px-2 text-xs font-medium text-[var(--tone-ink)]"
                      onClick={() => {
                        closePopover(false);
                        openManagementPage("box-status");
                      }}
                    >
                      <LadyBoxMark className="h-4 w-4 rounded-[var(--tone-radius-sm)]" />
                      <span>环境状态与分享</span>
                      <ArrowRight
                        size={12}
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                        className="text-[var(--tone-ink-muted)] transition-transform duration-[var(--tone-dur-micro)] group-hover:translate-x-0.5"
                        aria-hidden="true"
                      />
                    </ToneButton>
                  </div>
                </ToneGlassTierContext.Provider>
              </ToneGlassSurfaceContext.Provider>
            </div>
          </BaseDialog.Popup>
        </div>
      </BaseDialog.Portal>
    </BaseDialog.Root>
  );

  return (
    <header
      data-slot="topbar"
      data-tone-glass-edge="bar"
      className="workbench-topbar macos-titlebar-drag tone-glass-bar relative z-tone-header flex h-[var(--tone-titlebar-h,38px)] min-h-[var(--tone-titlebar-h,38px)] flex-none items-center justify-between gap-2 border-b border-[var(--tone-rail)] px-2.5 text-[var(--tone-ink)] select-none"
    >
      <span ref={portal.probeRef} style={{ display: "none" }} aria-hidden="true" />
      {/* Left zone: sidebar toggle (workspace only) + brand mark */}
      <div className="workbench-topbar-left flex min-w-0 flex-none items-center gap-1">
        {showSidebarToggle && (
          <ToneButton
            variant="ghost"
            size="icon-sm"
            className="h-7 min-h-7 w-7 rounded-[var(--tone-radius-sm)] text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
            onClick={onToggleSidebar}
            aria-label={sidebarCollapsed ? "展开侧栏" : "收起侧栏"}
            title={sidebarCollapsed ? "展开侧栏 ⌘B" : "收起侧栏 ⌘B"}
            aria-pressed={!sidebarCollapsed}
          >
            {sidebarCollapsed ? (
              <PanelLeftOpen
                size={15}
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
                aria-hidden="true"
              />
            ) : (
              <PanelLeftClose
                size={15}
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
                aria-hidden="true"
              />
            )}
          </ToneButton>
        )}

        <ToneButton
          variant="ghost"
          size="xs"
          aria-label="LadyBox"
          className="workbench-brand h-7 gap-1.5 rounded-[var(--tone-radius-sm)] px-1.5 font-sans text-[length:var(--tone-text-caption)] font-semibold tracking-[-0.02em] text-[var(--tone-ink)] active:bg-[var(--tone-bg-active)]"
          onClick={onBrandClick}
        >
          <LadyBoxMark className="h-[18px] w-[18px] flex-none" />
          <span className={`truncate ${unifiedTabsActive ? "max-[1080px]:hidden" : ""}`}>
            LadyBox
          </span>
        </ToneButton>
      </div>

      {/* Center zone: unified Workspace + Browser tab strip when active, otherwise quiet drag region */}
      {unifiedTabsActive &&
      onSelectWorkspace &&
      onSelectBrowserTab &&
      onNewBrowserTab &&
      onCloseBrowserTab ? (
        <WorkbenchTabStrip
          projectLabel={activeProjectLabel}
          browserTabs={browserTabs}
          activeBrowserTabId={activeBrowserTabId}
          browserActive={browserActive}
          browserDisplayMode={browserDisplayMode}
          onSelectWorkspace={onSelectWorkspace}
          onSelectBrowserTab={onSelectBrowserTab}
          onNewBrowserTab={onNewBrowserTab}
          onNewIncognitoBrowserTab={onNewIncognitoBrowserTab}
          onCloseBrowserTab={onCloseBrowserTab}
          onCloseOtherBrowserTabs={onCloseOtherBrowserTabs}
          onReloadBrowserTab={onReloadBrowserTab}
          onSetBrowserDisplayMode={onSetBrowserDisplayMode}
          onCopyBrowserUrl={onCopyBrowserUrl}
        />
      ) : (
        <div className="workbench-topbar-center pointer-events-none flex min-w-0 flex-1 items-center justify-center px-2">
          <AnimatePresence mode="wait" initial={false}>
            {busy && status.job?.message && (
              <m.div
                key={status.job.message}
                initial={{ opacity: 0, y: -3 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -3 }}
                transition={{ duration: reducedMotion ? 0 : 0.15, ease: MOTION_EASE }}
                className="pointer-events-auto max-w-[min(360px,42vw)]"
              >
                {status.job.log ? (
                  <ToneButton
                    variant="ghost"
                    size="xs"
                    onClick={() => setDetails(true)}
                    className="h-6 max-w-full rounded-[var(--tone-radius-pill)] bg-[var(--tone-bg-subtle)]/80 px-2.5 text-xs text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
                    title="操作详情"
                  >
                    <ToneSpinner
                      size={12}
                      animated={animateSprites}
                      className="text-[var(--tone-accent)]"
                    />
                    <span className="truncate">{status.job.message}</span>
                  </ToneButton>
                ) : (
                  <span className="inline-flex h-6 max-w-full items-center gap-1.5 rounded-[var(--tone-radius-pill)] bg-[var(--tone-bg-subtle)]/80 px-2.5 text-xs text-[var(--tone-ink-muted)]">
                    <ToneSpinner
                      size={12}
                      animated={animateSprites}
                      className="text-[var(--tone-accent)]"
                    />
                    <span className="truncate">{status.job.message}</span>
                  </span>
                )}
              </m.div>
            )}
          </AnimatePresence>
        </div>
      )}

      {/* Right zone: optional app update badge + danger-only alert / split-exit icon + single minimal status capsule */}
      <div className="workbench-topbar-right relative flex flex-none items-center gap-1">
        <AppUpdateButton updates={appUpdates} />

        {safetyPill?.tone === "danger" && (
          <ToneButton
            variant="ghost"
            size="xs"
            className="topbar-armor-pill tone-tabular h-[26px] rounded-[var(--tone-radius-pill)] bg-[var(--tone-danger-soft)] px-2.5 text-xs font-medium text-[var(--tone-danger-ink)] hover:bg-[var(--tone-danger-soft)] hover:brightness-[0.97]"
            onClick={() => {
              closePopover(false);
              openSafetyCenter("overview");
            }}
            aria-label={safetyPill.pillAriaLabel}
            title={safetyTitle}
          >
            <ShieldAlert
              size={13.5}
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
              className="shrink-0 text-[var(--tone-danger)]"
              aria-hidden="true"
            />
            <span className="tone-tabular text-xs leading-none font-medium">
              {safetyPill.pillLabel}
            </span>
          </ToneButton>
        )}

        <AnimatePresence initial={false}>
          {browserReady && isSplitBrowser && (onToggleBrowser || onOpenBrowser) && (
            <m.div
              key="topbar-browser-btn"
              initial={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.94 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={
                reducedMotion
                  ? { opacity: 0, transition: { duration: 0.08 } }
                  : { opacity: 0, scale: 0.94, transition: TONE_EXIT_TRANSITION }
              }
              transition={{ duration: reducedMotion ? 0.08 : 0.14, ease: MOTION_EASE }}
              className="inline-flex shrink-0"
            >
              <ToneButton
                variant="ghost"
                size="icon-sm"
                className="topbar-browser-button h-7 min-h-7 w-7 shrink-0 rounded-[var(--tone-radius-md)] border-0 bg-[var(--tone-bg-active)] text-[var(--tone-ink)] hover:bg-[var(--tone-bg-hover)]"
                onClick={() => {
                  closePopover(false);
                  (onToggleBrowser ?? onOpenBrowser)?.();
                }}
                aria-pressed={true}
                aria-label="收起分屏浏览器"
                title="收起右侧分屏"
              >
                <Columns2
                  size={14}
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                  className="shrink-0"
                  aria-hidden="true"
                />
              </ToneButton>
            </m.div>
          )}
        </AnimatePresence>

        <ToneButton
          ref={triggerRef}
          variant="ghost"
          size="xs"
          className={`box-status-pill group tone-tabular ml-0.5 h-[26px] min-h-[26px] gap-1.5 rounded-[var(--tone-radius-pill)] border pr-2 pl-2.5 text-xs whitespace-nowrap transition-[transform,border-color,background-color,color] duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)] ${
            popoverOpen
              ? "border-[var(--tone-border)] bg-[var(--tone-bg-active)] text-[var(--tone-ink)]"
              : "border-transparent bg-[var(--tone-bg-subtle)]/80 text-[var(--tone-ink)] hover:border-[var(--tone-border)] hover:bg-[var(--tone-bg-hover)]"
          }`}
          onClick={() => setPopoverOpen((prev) => !prev)}
          aria-haspopup="dialog"
          aria-expanded={popoverOpen}
          aria-controls={popoverId}
          aria-label={`环境状态：${pillLabel}`}
          title={`控制中心 · ${moodMeta.label}`}
        >
          {renderStatusGlyph(12.5)}

          <span className="text-xs leading-none font-medium text-[var(--tone-ink)]">
            {pillLabel}
          </span>

          {running && (safetyPill?.tone === "danger" || safetyPill?.tone === "warning") && (
            <span
              aria-hidden="true"
              data-testid="topbar-safety-dot"
              className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                safetyPill.tone === "danger"
                  ? "bg-[var(--tone-danger)]"
                  : "bg-[var(--tone-warning)]"
              }`}
            />
          )}

          <ChevronDown
            size={12}
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
            className={`shrink-0 text-[var(--tone-ink-faint)] transition-transform duration-[var(--tone-dur-control)] ${
              popoverOpen
                ? "rotate-180 text-[var(--tone-ink)]"
                : "group-hover:text-[var(--tone-ink-muted)]"
            }`}
            aria-hidden="true"
          />
        </ToneButton>

        {/* Control Center Popover portaled outside header backdrop-filter root */}
        {popoverOverlay}
      </div>

      {busy && <div className="progress-line" />}
    </header>
  );
}
