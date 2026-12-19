import { useQuery } from "@tanstack/react-query";
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  Camera,
  Check,
  CheckCircle2,
  ChevronDown,
  Cpu,
  Download,
  Flame,
  HardDrive,
  LoaderCircle,
  Lock,
  Moon,
  Plug,
  Power,
  RotateCcw,
  UsersRound,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { apiClient, nativeAvailable, unwrapApi } from "../../api";
import { queryKeys } from "../../api/query-client";
import { useAppearance } from "../../appearance";
import type { UseClaudeAccountsResult } from "../../claude-accounts";
import {
  ToneBadge,
  ToneButton,
  ToneFluidPill,
  ToneProgress,
  ToneSpinner,
} from "../../components/tone";
import { WarmRayMark } from "../../components/WarmRayMark";
import { reducedMotionMode, useReducedMotionActive } from "../../motion";
import { useNetworkLatency } from "../../network-latency";
import { useActiveQueryClient } from "../../panel-helpers";
import type { EnvironmentResources } from "../../resources";
import type { NetworkStateResult } from "../../safety-state";
import type { SetupProgressDetails } from "../../setup-progress";
import {
  type ProjectGroup,
  useWorkbenchStore,
  useWorkspaceStore,
  type WorkspaceTab,
} from "../../stores";
import type { ProxyState, WorkbenchStatus } from "../../types/workbench";
import { useWindowVisibility } from "../../window-visibility";
import type { IdeStatus } from "../ide/useIdeWorkspace";
import type { ClaudeProvidersState } from "../providers/types";
import { downloadBlob, renderBoxShareCardBlob } from "./BoxShareCard";
import {
  type DerivedBoxState,
  deriveBoxState,
  isPlayfulPose,
  LADY_BOX_MOOD_ORDER,
  LADY_BOX_MOODS,
  LADY_BOX_PLAYFUL_META,
  LADY_BOX_PLAYFUL_ORDER,
  type LadyBoxMood,
  type LadyBoxSpriteId,
} from "./boxStateMachine";
import { LadyBoxTerrarium, resolveSelectedProxyNodeLabel } from "./LadyBoxTerrarium";
import { useBoxResources } from "./useBoxResources";

export interface BoxStatusPageProps {
  status: WorkbenchStatus;
  proxy?: ProxyState | null;
  network: NetworkStateResult;
  runtimeLabel: string;
  setupProgress?: SetupProgressDetails;
  setupProxy: boolean;
  projects: readonly string[];
  projectGroups: readonly ProjectGroup[];
  browserTabs: readonly WorkspaceTab[];
  terminalCount?: number;
  claudeProfiles: UseClaudeAccountsResult;
  providersState?: ClaudeProvidersState;
  ideStatus?: IdeStatus;
  windowVisible: boolean;
  onBackToWorkspace: () => void;
  onSelectProject?: (path: string) => void;
  onStartEnvironment: (options?: Record<string, unknown>) => Promise<void>;
  onStopEnvironment: () => Promise<void>;
  onOpenProject: (path?: string) => void;
  onOpenBrowser: () => Promise<unknown>;
  onOpenSafety: () => void;
  onOpenSettings: (section?: string, intent?: string) => void;
  onOpenAccounts: () => void;
  onOpenProviders?: () => void;
  onNotify: (message: string) => void;
}

declare global {
  interface Window {
    cageNativeDownloadAvailable?: boolean;
  }
}

interface NativeDownloadDetail {
  status?: "saved" | "canceled" | "failed";
  filename?: string;
  suggestedFilename?: string;
  error?: string;
}

const TOTAL_SPRITE_COUNT = LADY_BOX_MOOD_ORDER.length + LADY_BOX_PLAYFUL_ORDER.length;

function renderMoodOptionIcon(moodId: LadyBoxMood, color: string) {
  const props = {
    size: 12,
    strokeWidth: 1.5,
    absoluteStrokeWidth: true,
    style: { color },
    "aria-hidden": true as const,
  };
  switch (moodId) {
    case "ready_idle":
      return <CheckCircle2 {...props} />;
    case "working":
      return <Activity {...props} />;
    case "overloaded":
      return <Flame {...props} />;
    case "checking":
      return <LoaderCircle {...props} />;
    case "locked":
      return <Lock {...props} />;
    case "booting":
      return <Power {...props} />;
    case "installing":
      return <Download {...props} />;
    case "sleeping":
      return <Moon {...props} />;
    case "recovery":
      return <AlertTriangle {...props} />;
  }
}

interface PreviewMoodSpec {
  running: boolean;
  cpuPercent: number | null;
  memoryPercent: number | null;
  exitRegionFallback: string;
  memoryFallback: string;
}

const PREVIEW_MOOD_SPECS: Record<LadyBoxMood, PreviewMoodSpec> = {
  ready_idle: {
    running: true,
    cpuPercent: 8,
    memoryPercent: 24,
    exitRegionFallback: "代理出口已就绪（预览）",
    memoryFallback: "已配 8.0 GB",
  },
  working: {
    running: true,
    cpuPercent: 46,
    memoryPercent: 58,
    exitRegionFallback: "代理出口已就绪（预览）",
    memoryFallback: "已配 8.0 GB",
  },
  overloaded: {
    running: true,
    cpuPercent: 94,
    memoryPercent: 91,
    exitRegionFallback: "代理出口已就绪（预览）",
    memoryFallback: "已配 8.0 GB",
  },
  checking: {
    running: true,
    cpuPercent: 16,
    memoryPercent: 22,
    exitRegionFallback: "正在核验代理出口…",
    memoryFallback: "已配 8.0 GB",
  },
  locked: {
    running: true,
    cpuPercent: 6,
    memoryPercent: 20,
    exitRegionFallback: "外网已关闭（离线保护）",
    memoryFallback: "已配 8.0 GB",
  },
  booting: {
    running: true,
    cpuPercent: 32,
    memoryPercent: 18,
    exitRegionFallback: "等待环境启动",
    memoryFallback: "已配 8.0 GB",
  },
  installing: {
    running: true,
    cpuPercent: 42,
    memoryPercent: 34,
    exitRegionFallback: "环境安装中",
    memoryFallback: "已配 8.0 GB",
  },
  sleeping: {
    running: false,
    cpuPercent: null,
    memoryPercent: null,
    exitRegionFallback: "环境未启动",
    memoryFallback: "",
  },
  recovery: {
    running: false,
    cpuPercent: null,
    memoryPercent: null,
    exitRegionFallback: "离线保护（待修复）",
    memoryFallback: "存储目录待修复",
  },
};

const OFFLINE_EXIT_LABELS = new Set(["未配置代理（离线）", "未连外网", "出口待确认"]);

/** Builds a self-consistent simulated DerivedBoxState when auditioning a system mood on BoxStatusPage. */
export function buildPreviewBoxState(
  liveDerived: DerivedBoxState,
  previewMood: LadyBoxMood,
  resources?: EnvironmentResources | null,
): DerivedBoxState {
  const meta = LADY_BOX_MOODS[previewMood];
  const spec = PREVIEW_MOOD_SPECS[previewMood];
  const capGiB =
    typeof resources?.configured_memory_bytes === "number" && resources.configured_memory_bytes > 0
      ? resources.configured_memory_bytes / 1073741824
      : typeof resources?.memory_gib === "number" && resources.memory_gib > 0
        ? resources.memory_gib
        : 8;
  const memorySummary =
    spec.running && spec.memoryPercent !== null
      ? `${((capGiB * spec.memoryPercent) / 100).toFixed(1)} GB / 上限 ${capGiB.toFixed(1)} GB（模拟 ${spec.memoryPercent}%）`
      : spec.memoryFallback;
  const liveHasOnlineRegion =
    liveDerived.meta.valveOpen &&
    Boolean(liveDerived.exitRegionLabel) &&
    !OFFLINE_EXIT_LABELS.has(liveDerived.exitRegionLabel);
  const exitRegionLabel =
    meta.valveOpen && liveHasOnlineRegion ? liveDerived.exitRegionLabel : spec.exitRegionFallback;
  const criticalChecksPassed =
    meta.valveOpen && liveHasOnlineRegion ? liveDerived.criticalChecksPassed : 0;
  const criticalChecksTotal =
    meta.valveOpen && liveHasOnlineRegion ? liveDerived.criticalChecksTotal : 0;

  return {
    ...liveDerived,
    mood: previewMood,
    meta,
    running: spec.running,
    busy: previewMood === "booting" || previewMood === "installing",
    cpuPercent: spec.cpuPercent,
    memoryPercent: spec.memoryPercent,
    memorySummary,
    criticalChecksPassed,
    criticalChecksTotal,
    exitRegionLabel,
    exitDetailLabel: exitRegionLabel,
  };
}

/**
 * Dedicated visual "LadyBox Status" dashboard presenting the Glass Terrarium mental model,
 * live VM/network/account/workspace telemetry bento cards, 15-sprite gallery auditioning,
 * and redacted share card export.
 */
export function BoxStatusPage({
  status,
  proxy,
  network,
  runtimeLabel,
  setupProgress,
  setupProxy,
  projects,
  projectGroups,
  browserTabs,
  terminalCount,
  claudeProfiles,
  providersState,
  ideStatus,
  windowVisible,
  onBackToWorkspace,
  onSelectProject,
  onStartEnvironment,
  onStopEnvironment,
  onOpenProject,
  onOpenBrowser,
  onOpenSafety,
  onOpenSettings,
  onOpenAccounts,
  onOpenProviders,
  onNotify,
}: BoxStatusPageProps) {
  const activeQueryClient = useActiveQueryClient();
  const { appearance } = useAppearance();
  const connectionError = useWorkbenchStore((state) => state.connectionError);
  const settingsOpen = useWorkbenchStore((state) => state.settingsOpen);
  const storeTerminalCount = useWorkspaceStore(
    (state) => state.tabs.filter((tab) => tab.kind === "terminal" && !tab.closed).length,
  );
  const nativeWindowVisible = useWindowVisibility();
  const effectiveVisible = windowVisible && nativeWindowVisible && !settingsOpen;
  const [previewSprite, setPreviewSprite] = useState<LadyBoxSpriteId | null>(null);
  const [showcaseOpen, setShowcaseOpen] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [copiedCard, setCopiedCard] = useState(false);
  const [starting, setStarting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingExportFilenameRef = useRef("");

  useEffect(() => {
    const onNativeDownload = (event: Event) => {
      const detail = (event as CustomEvent<NativeDownloadDetail | undefined>).detail;
      if (!detail || !pendingExportFilenameRef.current) return;
      const matchedName = detail.suggestedFilename || detail.filename;
      if (matchedName && matchedName !== pendingExportFilenameRef.current) return;
      pendingExportFilenameRef.current = "";
      if (detail.status === "saved") {
        onNotify("已保存脱敏后的 LadyBox 状态名片 PNG");
      } else if (detail.status === "failed") {
        onNotify(detail.error || "保存状态名片 PNG 失败，请稍后重试");
      }
    };
    window.addEventListener("cage-native-download", onNativeDownload);
    return () => {
      window.removeEventListener("cage-native-download", onNativeDownload);
      if (copiedTimerRef.current !== null) {
        clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
    };
  }, [onNotify]);

  const running = Boolean(status.vm_running);
  const busy = Boolean(status.job?.running);
  const resources = useBoxResources(running && effectiveVisible && !connectionError, {
    fetchConfiguredWhenStopped: !connectionError,
  });
  const { delayMs } = useNetworkLatency({
    enabled: Boolean(running && !busy && !connectionError && !setupProxy && effectiveVisible),
    revision: proxy?.revision,
    selected: proxy?.selected,
  });

  const terminalsQuery = useQuery<Array<{ closed?: boolean; workspace?: string }>>(
    {
      queryKey: queryKeys.terminals.list(),
      enabled: Boolean(running && effectiveVisible && !connectionError),
      retry: false,
      staleTime: 10_000,
      queryFn: async ({ signal }) => {
        try {
          const list = await unwrapApi(
            apiClient.GET("/api/terminals", { signal }),
            "/terminals",
            "GET",
          );
          return Array.isArray(list)
            ? (list as Array<{ closed?: boolean; workspace?: string }>)
            : [];
        } catch {
          return [];
        }
      },
    },
    activeQueryClient,
  );

  const activeTerminals = useMemo(
    () => (terminalsQuery.data ?? []).filter((item) => item && item.closed !== true),
    [terminalsQuery.data],
  );
  const resolvedTerminalCount =
    typeof terminalCount === "number"
      ? terminalCount
      : activeTerminals.length > 0
        ? activeTerminals.length
        : storeTerminalCount;
  const terminalCountsByProject = useMemo(() => {
    if (activeTerminals.length === 0) return undefined;
    const map = new Map<string, number>();
    for (const term of activeTerminals) {
      const ws = typeof term.workspace === "string" ? term.workspace.trim() : "";
      if (!ws) continue;
      map.set(ws, (map.get(ws) ?? 0) + 1);
    }
    return map.size > 0 ? map : undefined;
  }, [activeTerminals]);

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

  const liveDerived = useMemo(
    () =>
      deriveBoxState({
        status,
        network,
        resources,
        setupProgress,
        activeTerminalCount: resolvedTerminalCount,
        activeSessionCount: ideStatus?.running ? 1 : 0,
        setupProxy,
        customProviderActive,
        activeProviderName,
        activeProviderModel,
      }),
    [
      status,
      network,
      resources,
      setupProgress,
      resolvedTerminalCount,
      ideStatus?.running,
      setupProxy,
      customProviderActive,
      activeProviderName,
      activeProviderModel,
    ],
  );

  const previewingMood = Boolean(previewSprite && !isPlayfulPose(previewSprite));

  const derived = useMemo(() => {
    if (!previewSprite || isPlayfulPose(previewSprite)) return liveDerived;
    return buildPreviewBoxState(liveDerived, previewSprite, resources);
  }, [liveDerived, previewSprite, resources]);

  const previewLabel = previewSprite
    ? isPlayfulPose(previewSprite)
      ? LADY_BOX_PLAYFUL_META[previewSprite].label
      : LADY_BOX_MOODS[previewSprite].label
    : undefined;

  const reducedMotion = useReducedMotionActive(reducedMotionMode(appearance));
  const animateSprites = effectiveVisible && !reducedMotion;
  const displayRuntimeLabel = previewingMood ? `模拟预览 · ${derived.meta.label}` : runtimeLabel;
  const effectiveLatencyLabel = previewingMood
    ? derived.meta.valveOpen && liveDerived.meta.valveOpen && delayMs !== null
      ? `${delayMs} ms`
      : undefined
    : delayMs !== null
      ? `${delayMs} ms`
      : undefined;

  const accounts = claudeProfiles.accounts ?? [];
  const enabledAccountCount = accounts.filter((a) => a.enabled).length;
  const primaryAccount = accounts.find((a) => a.enabled && a.status === "ready") ?? accounts[0];
  const fiveHourPct = primaryAccount?.quota?.five_hour?.used_percentage;
  const sevenDayPct = primaryAccount?.quota?.seven_day?.used_percentage;

  const handleShareCard = async (mode: "copy" | "download") => {
    if (exporting) return;
    setExporting(true);
    try {
      const blob = await renderBoxShareCardBlob({
        derived,
        spriteId: previewSprite ?? derived.mood,
        runtimeLabel: displayRuntimeLabel,
        projectCount: projects.length,
        terminalCount: resolvedTerminalCount,
        browserTabCount: browserTabs.length,
        accountCount: accounts.length,
        latencyLabel: effectiveLatencyLabel,
      });
      if (mode === "copy" && typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
        try {
          await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
          setCopiedCard(true);
          onNotify("已复制脱敏后的 LadyBox 状态名片到剪贴板");
          if (copiedTimerRef.current !== null) clearTimeout(copiedTimerRef.current);
          copiedTimerRef.current = setTimeout(() => {
            copiedTimerRef.current = null;
            setCopiedCard(false);
          }, 2600);
          return;
        } catch {
          // Fall back to direct download if clipboard image write is denied in WebView
        }
      }
      const filename = `ladybox-status-${previewSprite ?? derived.mood}.png`;
      if (window.cageNativeDownloadAvailable) {
        pendingExportFilenameRef.current = filename;
        downloadBlob(blob, filename);
      } else if (nativeAvailable()) {
        downloadBlob(blob, filename);
        onNotify("已发起 PNG 导出；若未弹出保存面板，请使用「复制分享名片」");
      } else {
        downloadBlob(blob, filename);
        onNotify("已开始下载脱敏后的 LadyBox 状态名片 PNG");
      }
    } catch {
      onNotify("生成状态名片失败，请稍后重试");
    } finally {
      setExporting(false);
    }
  };

  const activeSelection: LadyBoxSpriteId = previewSprite ?? liveDerived.mood;
  const hasLiveComputeTelemetry = Boolean(
    derived.running && (derived.cpuPercent !== null || derived.memoryPercent !== null),
  );
  const configuredCpus =
    typeof resources?.configured_cpus === "number" && resources.configured_cpus > 0
      ? resources.configured_cpus
      : typeof resources?.cpus === "number" && resources.cpus > 0
        ? resources.cpus
        : null;
  const configuredMemGb =
    typeof resources?.configured_memory_bytes === "number" && resources.configured_memory_bytes > 0
      ? (resources.configured_memory_bytes / 1073741824).toFixed(1)
      : typeof resources?.memory_gib === "number" && resources.memory_gib > 0
        ? resources.memory_gib.toFixed(1)
        : null;
  const configuredQuotaHeadline = [
    configuredCpus !== null ? `${configuredCpus} 核 CPU` : "",
    configuredMemGb !== null ? `${configuredMemGb} GB 内存` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const hasComputeBody = hasLiveComputeTelemetry || Boolean(configuredQuotaHeadline);

  const ghostToolbarBtnClass =
    "rounded-[var(--tone-radius-pill)] text-[var(--tone-ink-muted)] hover:enabled:text-[var(--tone-ink)]";
  const ghostDrawerBtnClass =
    "h-7 rounded-[var(--tone-radius-pill)] px-2.5 text-xs text-[var(--tone-ink-muted)] hover:enabled:text-[var(--tone-ink)]";

  return (
    <div className="box-status-page tn-prose-cjk mx-auto my-auto flex w-[min(100%,920px)] flex-col gap-5 py-2 pb-6">
      {/* Quiet Frameless Header: Back on left, progressive Showcase/Share toggle + Power on right */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-1">
        <ToneButton
          type="button"
          variant="ghost"
          size="md"
          className={ghostToolbarBtnClass}
          onClick={onBackToWorkspace}
        >
          <ArrowLeft size={14} strokeWidth={1.5} aria-hidden="true" />
          <span>返回工作区</span>
        </ToneButton>

        <div className="flex flex-wrap items-center gap-1.5">
          <ToneButton
            type="button"
            variant="ghost"
            size="md"
            className={`${ghostToolbarBtnClass} tone-tabular font-sans tabular-nums ${
              showcaseOpen ? "bg-[var(--tone-bg-selected)] text-[var(--tone-ink)]" : ""
            }`}
            onClick={() => {
              setShowcaseOpen((open) => {
                if (open) setPreviewSprite(null);
                return !open;
              });
            }}
            aria-expanded={showcaseOpen}
          >
            <WarmRayMark size={13} className="text-[var(--tone-accent)]" />
            <span>{showcaseOpen ? "收起预览" : `状态预览 · ${TOTAL_SPRITE_COUNT}`}</span>
            <ChevronDown
              size={13}
              strokeWidth={1.5}
              aria-hidden="true"
              className={`transition-transform duration-150 ${showcaseOpen ? "rotate-180" : ""}`}
            />
          </ToneButton>

          {!running ? (
            <ToneButton
              type="button"
              variant="primary"
              size="md"
              className="rounded-[var(--tone-radius-pill)]"
              disabled={busy || starting || Boolean(connectionError)}
              aria-busy={busy || starting || undefined}
              onClick={() => {
                setStarting(true);
                void Promise.resolve(onStartEnvironment({})).finally(() => setStarting(false));
              }}
            >
              {busy || starting ? (
                <ToneSpinner size={14} animated={animateSprites} />
              ) : (
                <Power size={14} strokeWidth={1.5} aria-hidden="true" />
              )}
              <span>{busy || starting ? "正在启动…" : "启动隔离环境"}</span>
            </ToneButton>
          ) : (
            <ToneButton
              type="button"
              variant="ghost"
              size="md"
              className={`${ghostToolbarBtnClass} hover:enabled:bg-[var(--tone-danger-soft)] hover:enabled:text-[var(--tone-danger-ink)]`}
              disabled={busy || stopping || Boolean(connectionError)}
              aria-busy={busy || stopping || undefined}
              title="手动停止虚拟机，释放内存与 CPU"
              onClick={() => {
                setStopping(true);
                void Promise.resolve(onStopEnvironment()).finally(() => setStopping(false));
              }}
            >
              {stopping ? (
                <ToneSpinner size={14} animated={animateSprites} />
              ) : (
                <Power size={14} strokeWidth={1.5} aria-hidden="true" />
              )}
              <span>{stopping ? "正在停止…" : "停止虚拟机"}</span>
            </ToneButton>
          )}
        </div>
      </div>

      {/* Collapsible 15-Sprite Interactive Audition & Share Card Drawer */}
      <div
        className={`grid transition-[grid-template-rows,opacity] duration-200 ease-out motion-reduce:transition-none ${
          showcaseOpen
            ? "grid-rows-[1fr] opacity-100"
            : "pointer-events-none grid-rows-[0fr] opacity-0"
        }`}
        aria-hidden={!showcaseOpen}
      >
        <div className="min-h-0 overflow-hidden">
          {showcaseOpen && (
            <section
              className="tone-card flex flex-col gap-3 rounded-[var(--tone-radius-lg)] bg-[var(--tone-bg-surface)] px-4 py-3.5"
              aria-label="状态预览切换栏"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="tone-tabular font-sans text-xs font-medium text-[var(--tone-ink)] tabular-nums">
                    全部 {TOTAL_SPRITE_COUNT} 种状态预览
                  </span>
                  {previewSprite && (
                    <ToneButton
                      type="button"
                      variant="link"
                      size="xs"
                      onClick={() => setPreviewSprite(null)}
                    >
                      <RotateCcw size={12} strokeWidth={1.5} aria-hidden="true" />
                      <span>恢复实时状态</span>
                    </ToneButton>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-1">
                  <ToneButton
                    type="button"
                    variant="ghost"
                    size="xs"
                    className={ghostDrawerBtnClass}
                    disabled={exporting}
                    onClick={() => void handleShareCard("copy")}
                  >
                    {exporting ? (
                      <ToneSpinner size={13} animated={animateSprites} />
                    ) : copiedCard ? (
                      <Check size={13} strokeWidth={1.5} className="text-[var(--tone-success)]" />
                    ) : (
                      <Camera size={13} strokeWidth={1.5} />
                    )}
                    <span>{copiedCard ? "已复制名片" : "复制分享名片"}</span>
                  </ToneButton>
                  <ToneButton
                    type="button"
                    variant="ghost"
                    size="xs"
                    className={ghostDrawerBtnClass}
                    disabled={exporting}
                    onClick={() => void handleShareCard("download")}
                  >
                    <Download size={13} strokeWidth={1.5} aria-hidden="true" />
                    <span>保存 PNG</span>
                  </ToneButton>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <span className="w-[68px] shrink-0 text-xs font-medium text-[var(--tone-ink-muted)]">
                  系统状态
                </span>
                {LADY_BOX_MOOD_ORDER.map((moodId) => {
                  const item = LADY_BOX_MOODS[moodId];
                  const selected = activeSelection === moodId;
                  return (
                    <ToneFluidPill
                      key={moodId}
                      surface="subtle"
                      size="xs"
                      active={selected}
                      layoutId="box-status-preview-pill"
                      aria-pressed={selected}
                      onClick={() => setPreviewSprite(moodId)}
                      icon={renderMoodOptionIcon(moodId, item.auraColor)}
                      className="text-xs"
                    >
                      {item.shortLabel}
                    </ToneFluidPill>
                  );
                })}
              </div>

              <div className="flex flex-wrap items-center gap-1.5 border-t border-[var(--tone-border-subtle)] pt-2">
                <span className="w-[68px] shrink-0 text-xs font-medium text-[var(--tone-ink-muted)]">
                  场景预览
                </span>
                {LADY_BOX_PLAYFUL_ORDER.map((poseId) => {
                  const item = LADY_BOX_PLAYFUL_META[poseId];
                  const selected = activeSelection === poseId;
                  return (
                    <ToneFluidPill
                      key={poseId}
                      surface="subtle"
                      size="xs"
                      active={selected}
                      layoutId="box-status-preview-pill"
                      aria-pressed={selected}
                      onClick={() => setPreviewSprite(poseId)}
                      icon={
                        <span
                          className="inline-flex items-center"
                          style={{ color: item.auraColor }}
                          aria-hidden="true"
                        >
                          <WarmRayMark size={11} />
                        </span>
                      }
                      className="text-xs"
                    >
                      {item.shortLabel}
                    </ToneFluidPill>
                  );
                })}
              </div>
            </section>
          )}
        </div>
      </div>

      {/* Center Stage: Glass Terrarium Mental Model (owns Projects, Environment Dome & Network/Bridge conduits once) */}
      <LadyBoxTerrarium
        derived={derived}
        runtimeLabel={displayRuntimeLabel}
        projects={projects}
        projectGroups={projectGroups}
        terminalCountsByProject={terminalCountsByProject}
        browserTabCount={browserTabs.length}
        latencyLabel={effectiveLatencyLabel}
        animateSprites={animateSprites}
        visible={effectiveVisible}
        spriteOverride={previewSprite}
        previewActive={Boolean(previewSprite)}
        previewLabel={previewLabel}
        hideMicroBar
        bridgeActive={previewingMood ? false : customProviderActive}
        previewingMood={previewingMood}
        selectedProxyNode={resolveSelectedProxyNodeLabel(proxy)}
        proxyPort={typeof proxy?.port === "number" && proxy.port > 0 ? proxy.port : undefined}
        onAddProject={() => onOpenProject("")}
        onSelectProject={(path) => {
          if (!running) {
            onOpenProject(path);
            return;
          }
          if (onSelectProject) {
            onSelectProject(path);
          } else {
            onBackToWorkspace();
          }
        }}
        onOpenSafety={onOpenSafety}
        onOpenNetwork={() => onOpenSettings("network", setupProxy ? "add-proxy-source" : "")}
        onOpenResources={() => onOpenSettings("resources")}
        onOpenBrowser={() => void onOpenBrowser()}
      />

      {/* Focused 2-Card Detail Strip (only details not already shown in Terrarium above) */}
      <div
        className={`grid grid-cols-1 gap-3.5 md:grid-cols-2 ${
          hasComputeBody ? "items-stretch" : "items-start"
        }`}
      >
        {/* Card 1: Compute Resources & Power */}
        <section className="tone-card flex flex-col justify-between gap-3 rounded-[var(--tone-radius-lg)] bg-[var(--tone-bg-surface)] p-4">
          <div className="flex flex-col gap-3">
            <div className="flex min-h-6 items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--tone-ink)]">
                <Cpu
                  size={14}
                  strokeWidth={1.5}
                  absoluteStrokeWidth
                  className="text-[var(--tone-ink-muted)]"
                  aria-hidden="true"
                />
                <span>计算资源</span>
              </div>
              <ToneButton
                type="button"
                variant="link"
                size="xs"
                onClick={() => onOpenSettings("resources")}
              >
                调整配额
              </ToneButton>
            </div>

            {hasLiveComputeTelemetry ? (
              <div className="grid grid-cols-2 gap-4">
                {derived.cpuPercent !== null && (
                  <div className="min-w-0 space-y-2">
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="text-xs text-[var(--tone-ink-muted)]">CPU</span>
                      <span className="tone-tabular font-sans text-[21px] leading-tight font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)] tabular-nums">
                        {derived.cpuPercent}%
                      </span>
                    </div>
                    <ToneProgress
                      value={derived.cpuPercent}
                      tone="primary"
                      size="sm"
                      ariaLabel="CPU 占用"
                    />
                  </div>
                )}
                {derived.memoryPercent !== null && (
                  <div className="min-w-0 space-y-2" title={derived.memorySummary || undefined}>
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="text-xs text-[var(--tone-ink-muted)]">内存</span>
                      <span className="tone-tabular truncate font-sans text-[21px] leading-tight font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)] tabular-nums">
                        {derived.memoryPercent}%
                      </span>
                    </div>
                    <ToneProgress
                      value={derived.memoryPercent}
                      tone="success"
                      size="sm"
                      ariaLabel="内存占用"
                    />
                  </div>
                )}
              </div>
            ) : configuredQuotaHeadline ? (
              <div className="flex flex-col gap-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="tone-tabular truncate font-sans text-sm font-medium text-[var(--tone-ink)] tabular-nums">
                    {configuredQuotaHeadline}
                  </span>
                  <span className="shrink-0 text-xs text-[var(--tone-ink-muted)]">
                    {resources?.automatic ? "自动配额" : "固定配额"}
                  </span>
                </div>
                {resources?.runtime && (
                  <div className="truncate font-mono text-xs text-[var(--tone-ink-muted)]">
                    {resources.runtime === "vz" ? "Apple Virtualization (vz)" : resources.runtime}
                  </div>
                )}
              </div>
            ) : null}
          </div>

          <div className="flex min-h-[28px] items-center justify-between gap-2 border-t border-[var(--tone-border-subtle)] pt-2.5 text-xs text-[var(--tone-ink-muted)]">
            <span className="inline-flex items-center gap-1.5 truncate">
              <HardDrive size={12} strokeWidth={1.5} aria-hidden="true" />
              <span className="tone-tabular truncate font-sans tabular-nums">
                {derived.running && derived.memorySummary
                  ? `${displayRuntimeLabel} · ${derived.memorySummary}`
                  : displayRuntimeLabel}
              </span>
            </span>
          </div>
        </section>

        {/* Card 2: Active Model Source (Custom Provider Bridge or Official Claude Accounts) */}
        <section className="tone-card flex flex-col justify-between gap-3 rounded-[var(--tone-radius-lg)] bg-[var(--tone-bg-surface)] p-4">
          <div className="flex flex-col gap-3">
            <div className="flex min-h-6 items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--tone-ink)]">
                {customProviderActive ? (
                  <Plug
                    size={14}
                    strokeWidth={1.5}
                    absoluteStrokeWidth
                    className="text-[var(--tone-success)]"
                    aria-hidden="true"
                  />
                ) : (
                  <UsersRound
                    size={14}
                    strokeWidth={1.5}
                    absoluteStrokeWidth
                    className="text-[var(--tone-ink-muted)]"
                    aria-hidden="true"
                  />
                )}
                <span>{customProviderActive ? "模型供应商桥接" : "Claude 账号与模型"}</span>
              </div>
              <ToneButton
                type="button"
                variant="link"
                size="xs"
                onClick={() =>
                  customProviderActive
                    ? onOpenProviders
                      ? onOpenProviders()
                      : onOpenSettings("providers")
                    : onOpenAccounts()
                }
              >
                {customProviderActive ? "管理供应商" : "管理账号"}
              </ToneButton>
            </div>

            {customProviderActive ? (
              (() => {
                const bridgeError = providersState?.bridge_error?.trim() || "";
                const bridgeRunning = Boolean(providersState?.bridge_running);
                const bridgeTone = !running
                  ? ("neutral" as const)
                  : bridgeError
                    ? ("destructive" as const)
                    : bridgeRunning
                      ? ("success" as const)
                      : ("warning" as const);
                const bridgeLabel = !running
                  ? "待启动生效"
                  : bridgeError
                    ? "桥接异常"
                    : bridgeRunning
                      ? "桥接运行中"
                      : "桥接连接中";
                const bridgeIcon =
                  running && !bridgeError && !bridgeRunning ? (
                    <ToneSpinner size={12} animated={animateSprites} />
                  ) : undefined;

                return (
                  <div className="flex flex-col gap-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-sm font-medium text-[var(--tone-ink)]">
                        {activeProviderName || "自定义供应商"}
                      </span>
                      <ToneBadge
                        tone={bridgeTone}
                        size="sm"
                        icon={bridgeIcon}
                        className="shrink-0"
                        title={running && bridgeError ? bridgeError : undefined}
                      >
                        {bridgeLabel}
                      </ToneBadge>
                    </div>
                    {activeProviderModel && (
                      <div className="truncate font-mono text-xs text-[var(--tone-ink-muted)]">
                        {activeProviderModel}
                      </div>
                    )}
                    {running && bridgeError && (
                      <div
                        role="alert"
                        className="text-xs leading-relaxed break-words text-[var(--tone-danger-ink)]"
                      >
                        {bridgeError}
                      </div>
                    )}
                  </div>
                );
              })()
            ) : (
              <div className="flex flex-col gap-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate text-sm font-medium text-[var(--tone-ink)]">
                    {primaryAccount ? primaryAccount.label || primaryAccount.email : "未登录"}
                  </span>
                  <span className="tone-tabular shrink-0 font-sans text-xs text-[var(--tone-ink-muted)] tabular-nums">
                    {accounts.length > 0 ? `${accounts.length} 个` : "官方订阅"}
                  </span>
                </div>
                {(typeof fiveHourPct === "number" || typeof sevenDayPct === "number") && (
                  <div className="tone-tabular flex items-center gap-3 font-sans text-xs text-[var(--tone-ink-muted)] tabular-nums">
                    {typeof fiveHourPct === "number" && <span>5h {fiveHourPct}%</span>}
                    {typeof sevenDayPct === "number" && <span>7d {sevenDayPct}%</span>}
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="flex min-h-[28px] items-center justify-between gap-2 border-t border-[var(--tone-border-subtle)] pt-2.5 text-xs text-[var(--tone-ink-muted)]">
            <span className="tone-tabular truncate font-sans tabular-nums">
              {!customProviderActive && accounts.length > 0 ? `${enabledAccountCount} 个启用` : ""}
            </span>
            <ToneButton
              type="button"
              variant="link"
              size="xs"
              onClick={() =>
                customProviderActive
                  ? onOpenAccounts()
                  : onOpenProviders
                    ? onOpenProviders()
                    : onOpenSettings("providers")
              }
            >
              {customProviderActive ? "官方账号" : "自定义供应商"}
            </ToneButton>
          </div>
        </section>
      </div>
    </div>
  );
}
