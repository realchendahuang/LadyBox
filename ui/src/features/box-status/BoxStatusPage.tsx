import {
  ArrowLeft,
  Camera,
  Check,
  Cpu,
  Download,
  FolderOpen,
  Globe2,
  HardDrive,
  LoaderCircle,
  Power,
  RotateCcw,
  ShieldCheck,
  TerminalSquare,
  UsersRound,
} from "lucide-react";
import { useMemo, useState } from "react";
import { useAppearance } from "../../appearance";
import type { UseClaudeAccountsResult } from "../../claude-accounts";
import type { CLISession } from "../../cli-sessions";
import { WarmRayMark } from "../../components/WarmRayMark";
import { reducedMotionMode, useReducedMotionActive } from "../../motion";
import { NetworkLatency } from "../../network-latency";
import { BTN_BASE, BTN_PRIMARY, BTN_TEXT } from "../../panel-ui";
import type { NetworkStateResult } from "../../safety-state";
import type { SetupProgressDetails } from "../../setup-progress";
import { type ProjectGroup, useWorkbenchStore, type WorkspaceTab } from "../../stores";
import type { ProxyState, WorkbenchStatus } from "../../types/workbench";
import { downloadBlob, renderBoxShareCardBlob } from "./BoxShareCard";
import {
  deriveBoxState,
  isPlayfulPose,
  LADY_BOX_MOOD_ORDER,
  LADY_BOX_MOODS,
  LADY_BOX_PLAYFUL_META,
  LADY_BOX_PLAYFUL_ORDER,
  type LadyBoxSpriteId,
} from "./boxStateMachine";
import { LadyBoxTerrarium } from "./LadyBoxTerrarium";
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
  tabs: readonly WorkspaceTab[];
  browserTabs: readonly WorkspaceTab[];
  cliSessions: readonly CLISession[];
  claudeProfiles: UseClaudeAccountsResult;
  windowVisible: boolean;
  ideAvailable: boolean;
  onBackToWorkspace: () => void;
  onOpenClaudeWorkspace?: () => void;
  onStartEnvironment: (options?: Record<string, unknown>) => Promise<void>;
  onStopEnvironment: () => Promise<void>;
  onOpenProject: (path?: string) => void;
  onNewTerminal: (path?: string) => void;
  onOpenBrowser: () => Promise<unknown>;
  onOpenSafety: () => void;
  onOpenSettings: (section?: string) => void;
  onOpenAccounts: () => void;
  onNotify: (message: string) => void;
}

const TOTAL_SPRITE_COUNT = LADY_BOX_MOOD_ORDER.length + LADY_BOX_PLAYFUL_ORDER.length;

/**
 * Dedicated visual "Lady Box Status" dashboard presenting the Glass Terrarium mental model,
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
  tabs,
  browserTabs,
  cliSessions,
  claudeProfiles,
  windowVisible,
  ideAvailable,
  onBackToWorkspace,
  onOpenClaudeWorkspace,
  onStartEnvironment,
  onStopEnvironment,
  onOpenProject,
  onNewTerminal,
  onOpenBrowser,
  onOpenSafety,
  onOpenSettings,
  onOpenAccounts,
  onNotify,
}: BoxStatusPageProps) {
  const { appearance } = useAppearance();
  const connectionError = useWorkbenchStore((state) => state.connectionError);
  const [previewSprite, setPreviewSprite] = useState<LadyBoxSpriteId | null>(null);
  const [showcaseOpen, setShowcaseOpen] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [copiedCard, setCopiedCard] = useState(false);

  const running = Boolean(status.vm_running);
  const busy = Boolean(status.job?.running);
  const resources = useBoxResources(running && windowVisible && !connectionError);

  const terminalTabs = useMemo(() => tabs.filter((t) => t.kind === "terminal"), [tabs]);
  const activeSessions = useMemo(() => cliSessions.filter((s) => s.running), [cliSessions]);

  const terminalCountsByProject = useMemo(() => {
    const map = new Map<string, number>();
    for (const tab of terminalTabs) {
      if (!tab.workspace) continue;
      map.set(tab.workspace, (map.get(tab.workspace) ?? 0) + 1);
    }
    return map;
  }, [terminalTabs]);

  const liveDerived = useMemo(
    () =>
      deriveBoxState({
        status,
        network,
        resources,
        setupProgress,
        activeTerminalCount: terminalTabs.length,
        activeSessionCount: activeSessions.length,
        setupProxy,
      }),
    [
      status,
      network,
      resources,
      setupProgress,
      terminalTabs.length,
      activeSessions.length,
      setupProxy,
    ],
  );

  const derived = useMemo(() => {
    if (!previewSprite || isPlayfulPose(previewSprite)) return liveDerived;
    const meta = LADY_BOX_MOODS[previewSprite];
    return {
      ...liveDerived,
      mood: previewSprite,
      meta,
      subtitle: meta.caption,
      running: previewSprite !== "sleeping" && previewSprite !== "recovery",
      cpuPercent:
        previewSprite === "overloaded"
          ? 94
          : previewSprite === "working"
            ? 46
            : previewSprite === "sleeping"
              ? 0
              : liveDerived.cpuPercent,
      memoryPercent:
        previewSprite === "overloaded"
          ? 91
          : previewSprite === "working"
            ? 58
            : previewSprite === "sleeping"
              ? 0
              : liveDerived.memoryPercent,
    };
  }, [liveDerived, previewSprite]);

  const previewLabel = previewSprite
    ? isPlayfulPose(previewSprite)
      ? LADY_BOX_PLAYFUL_META[previewSprite].label
      : LADY_BOX_MOODS[previewSprite].label
    : undefined;

  const reducedMotion = useReducedMotionActive(reducedMotionMode(appearance));
  const animateSprites = windowVisible && !reducedMotion;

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
        runtimeLabel,
        projectCount: projects.length,
        terminalCount: terminalTabs.length,
        browserTabCount: browserTabs.length,
        accountCount: accounts.length,
      });
      if (mode === "copy" && typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
        try {
          await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
          setCopiedCard(true);
          onNotify("已复制脱敏后的 Lady Box 状态名片到剪贴板");
          window.setTimeout(() => setCopiedCard(false), 2600);
          return;
        } catch {
          // Fall back to direct download if clipboard image write is denied in WebView
        }
      }
      downloadBlob(blob, `ladybox-status-${previewSprite ?? derived.mood}.png`);
      onNotify("已导出脱敏后的 Lady Box 状态名片 PNG");
    } catch {
      onNotify("生成状态名片失败，请稍后重试");
    } finally {
      setExporting(false);
    }
  };

  const activeSelection: LadyBoxSpriteId = previewSprite ?? liveDerived.mood;

  return (
    <div className="box-status-page tn-prose-cjk w-[min(100%,920px)] mx-auto my-auto flex flex-col gap-5 py-2 pb-6">
      {/* Action & Showcase Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <button type="button" className={BTN_BASE} onClick={onBackToWorkspace}>
            <ArrowLeft size={14} strokeWidth={1.5} aria-hidden="true" />
            <span>返回工作区</span>
          </button>
          <button
            type="button"
            className={`${BTN_BASE} ${showcaseOpen ? "bg-selected text-strong" : ""}`}
            onClick={() => {
              setShowcaseOpen((open) => {
                if (open) setPreviewSprite(null);
                return !open;
              });
            }}
            aria-expanded={showcaseOpen}
          >
            <WarmRayMark size={13} className="text-accent" />
            <span>{showcaseOpen ? "收起动图图鉴" : `动图图鉴 · ${TOTAL_SPRITE_COUNT} 套`}</span>
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className={BTN_BASE}
            disabled={exporting}
            onClick={() => void handleShareCard("copy")}
            title="生成自动脱敏（隐藏本机路径/IP/邮箱）的分享卡片并复制"
          >
            {exporting ? (
              <LoaderCircle size={14} strokeWidth={1.65} className="spin" />
            ) : copiedCard ? (
              <Check size={14} strokeWidth={1.65} className="text-success" />
            ) : (
              <Camera size={14} strokeWidth={1.5} />
            )}
            <span>{copiedCard ? "已复制名片" : "复制分享名片"}</span>
          </button>
          <button
            type="button"
            className={BTN_BASE}
            disabled={exporting}
            onClick={() => void handleShareCard("download")}
            title="下载高清 PNG 状态分享名片"
          >
            <Download size={14} strokeWidth={1.5} aria-hidden="true" />
            <span>保存 PNG</span>
          </button>

          {!running ? (
            <button
              type="button"
              className={BTN_PRIMARY}
              disabled={busy || Boolean(connectionError)}
              onClick={() => (setupProxy ? onOpenSettings("network") : void onStartEnvironment({}))}
            >
              <Power size={14} strokeWidth={1.5} aria-hidden="true" />
              <span>{setupProxy ? "先配置代理" : "唤醒玻璃盒"}</span>
            </button>
          ) : ideAvailable && onOpenClaudeWorkspace ? (
            <button type="button" className={BTN_PRIMARY} onClick={onOpenClaudeWorkspace}>
              <WarmRayMark size={14} />
              <span>进入 Claude 工作区</span>
            </button>
          ) : (
            <button
              type="button"
              className={BTN_PRIMARY}
              disabled={busy}
              onClick={() => onNewTerminal(status.workspace || projects[0])}
            >
              <TerminalSquare size={14} strokeWidth={1.5} aria-hidden="true" />
              <span>新建终端</span>
            </button>
          )}
        </div>
      </div>

      {/* Collapsible 15-Sprite Interactive Audition Gallery */}
      {showcaseOpen && (
        <section
          className="rounded-[12px] border border-ds-card-border bg-ds-card px-4 py-3.5 flex flex-col gap-2.5"
          aria-label="状态与互动动图切换栏"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium text-strong">
              全部 {TOTAL_SPRITE_COUNT} 套透明循环动图
            </span>
            {previewSprite && (
              <button
                type="button"
                className={`${BTN_TEXT} text-xs`}
                onClick={() => setPreviewSprite(null)}
              >
                <RotateCcw size={12} strokeWidth={1.65} aria-hidden="true" />
                <span>恢复实时状态</span>
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-2xs font-medium text-muted w-[68px] shrink-0">系统状态</span>
            {LADY_BOX_MOOD_ORDER.map((moodId) => {
              const item = LADY_BOX_MOODS[moodId];
              const selected = activeSelection === moodId;
              return (
                <button
                  key={moodId}
                  type="button"
                  onClick={() => setPreviewSprite(moodId)}
                  className={`claude-spring-press inline-flex items-center gap-1.5 h-6 px-2.5 rounded-pill border text-xs cursor-pointer ${
                    selected
                      ? "bg-selected border-[var(--claude-border-strong)] text-strong font-medium"
                      : "bg-paper dark:bg-chrome-dark border-ds-card-border text-muted hover:bg-hover hover:text-strong"
                  }`}
                >
                  <span
                    className="inline-block w-1.5 h-1.5 rounded-full"
                    style={{ backgroundColor: item.auraColor }}
                    aria-hidden="true"
                  />
                  {item.shortLabel}
                </button>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center gap-1.5 pt-2 border-t border-ds-hairline">
            <span className="text-2xs font-medium text-muted w-[68px] shrink-0">互动日常</span>
            {LADY_BOX_PLAYFUL_ORDER.map((poseId) => {
              const item = LADY_BOX_PLAYFUL_META[poseId];
              const selected = activeSelection === poseId;
              return (
                <button
                  key={poseId}
                  type="button"
                  onClick={() => setPreviewSprite(poseId)}
                  className={`claude-spring-press inline-flex items-center gap-1.5 h-6 px-2.5 rounded-pill border text-xs cursor-pointer ${
                    selected
                      ? "bg-selected border-[var(--claude-border-strong)] text-strong font-medium"
                      : "bg-paper dark:bg-chrome-dark border-ds-card-border text-muted hover:bg-hover hover:text-strong"
                  }`}
                >
                  <span
                    className="inline-block w-1.5 h-1.5 rounded-full"
                    style={{ backgroundColor: item.auraColor }}
                    aria-hidden="true"
                  />
                  {item.shortLabel}
                </button>
              );
            })}
          </div>
        </section>
      )}

      {/* Center Stage: Glass Terrarium Mental Model */}
      <LadyBoxTerrarium
        derived={derived}
        runtimeLabel={runtimeLabel}
        projects={projects}
        projectGroups={projectGroups}
        terminalCountsByProject={terminalCountsByProject}
        browserTabCount={browserTabs.length}
        animateSprites={animateSprites}
        spriteOverride={previewSprite}
        previewActive={Boolean(previewSprite)}
        previewLabel={previewLabel}
        onAddProject={() => onOpenProject("")}
        onSelectProject={(path) => onNewTerminal(path)}
        onOpenSafety={onOpenSafety}
        onOpenNetwork={() => onOpenSettings("network")}
        onOpenResources={() => onOpenSettings("resources")}
        onOpenBrowser={() => void onOpenBrowser()}
      />

      {/* Bottom 4-Card Telemetry Bento Grid (strictly aligned headers & footers) */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5 items-stretch">
        {/* Card 1: Box Engine (VM Compute & Storage) */}
        <section className="rounded-[12px] border border-ds-card-border bg-ds-card p-4 flex flex-col justify-between gap-3">
          <div className="flex flex-col gap-3">
            <div className="flex items-center justify-between gap-2 min-h-6">
              <div className="flex items-center gap-1.5 text-xs font-medium text-strong">
                <Cpu size={14} strokeWidth={1.65} className="text-accent" aria-hidden="true" />
                <span>盒子引擎 · 算力与底座</span>
              </div>
              <button
                type="button"
                className={BTN_TEXT}
                onClick={() => onOpenSettings("resources")}
              >
                调整配额
              </button>
            </div>

            {running && (derived.cpuPercent !== null || derived.memoryPercent !== null) ? (
              <div className="grid grid-cols-2 gap-2.5">
                {derived.cpuPercent !== null && (
                  <div className="rounded-[8px] border border-ds-card-border bg-paper dark:bg-chrome-dark px-3 py-2.5">
                    <div className="text-2xs text-muted">CPU 实时占用</div>
                    <div className="mt-1 font-serif text-[19px] leading-tight font-medium text-strong tabular-nums">
                      {derived.cpuPercent}%
                    </div>
                    <div className="mt-2 h-1.5 rounded-full bg-chrome-dark dark:bg-paper overflow-hidden">
                      <div
                        className="h-full rounded-full bg-accent transition-all duration-500"
                        style={{ width: `${derived.cpuPercent}%` }}
                      />
                    </div>
                  </div>
                )}
                {derived.memoryPercent !== null && (
                  <div className="rounded-[8px] border border-ds-card-border bg-paper dark:bg-chrome-dark px-3 py-2.5">
                    <div className="text-2xs text-muted">内存水位</div>
                    <div className="mt-1 font-serif text-[19px] leading-tight font-medium text-strong tabular-nums truncate">
                      {derived.memoryPercent}%
                    </div>
                    <div className="mt-2 h-1.5 rounded-full bg-chrome-dark dark:bg-paper overflow-hidden">
                      <div
                        className="h-full rounded-full bg-success transition-all duration-500"
                        style={{ width: `${derived.memoryPercent}%` }}
                      />
                    </div>
                  </div>
                )}
              </div>
            ) : (
              <div className="rounded-[8px] border border-ds-card-border bg-paper dark:bg-chrome-dark px-3 py-2.5 text-xs text-muted">
                {running
                  ? "正在采集盒内算力遥测…"
                  : "环境当前休眠中，唤醒后展示实时 CPU 与内存占用。"}
              </div>
            )}
          </div>

          <div className="flex items-center justify-between gap-2 text-xs text-muted pt-2.5 border-t border-ds-hairline min-h-[28px]">
            <span className="inline-flex items-center gap-1.5 truncate">
              <HardDrive size={12} strokeWidth={1.65} aria-hidden="true" />
              <span className="truncate tabular-nums">
                {runtimeLabel} · {derived.memorySummary}
              </span>
            </span>
            {running && (
              <button
                type="button"
                className={`${BTN_TEXT} text-muted hover:text-danger`}
                disabled={busy}
                onClick={() => void onStopEnvironment()}
              >
                让盒子休眠
              </button>
            )}
          </div>
        </section>

        {/* Card 2: Network Airlock & Safety Gate */}
        <section className="rounded-[12px] border border-ds-card-border bg-ds-card p-4 flex flex-col justify-between gap-3">
          <div className="flex flex-col gap-3">
            <div className="flex items-center justify-between gap-2 min-h-6">
              <div className="flex items-center gap-1.5 text-xs font-medium text-strong">
                <ShieldCheck
                  size={14}
                  strokeWidth={1.65}
                  className={derived.meta.valveOpen ? "text-success" : "text-accent"}
                  aria-hidden="true"
                />
                <span>网络气闸 · 代理与防泄漏</span>
              </div>
              <button type="button" className={BTN_TEXT} onClick={onOpenSafety}>
                安检详情
              </button>
            </div>

            <div className="rounded-[8px] border border-ds-card-border bg-paper dark:bg-chrome-dark px-3 py-2.5 flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-medium text-strong truncate">
                  {derived.exitDetailLabel}
                </span>
                <span className="text-2xs text-muted shrink-0">{network.label}</span>
              </div>
              <div className="flex items-center justify-between gap-2 text-2xs text-muted tabular-nums">
                <span>
                  {derived.criticalChecksTotal > 0
                    ? `关键检查 ${derived.criticalChecksPassed}/${derived.criticalChecksTotal} 通过`
                    : "关键检查未通过时外网保持锁闭"}
                </span>
                <NetworkLatency
                  enabled={running && !busy && !connectionError}
                  revision={proxy?.revision}
                  selected={proxy?.selected}
                />
              </div>
            </div>
          </div>

          <div className="flex items-center justify-between gap-2 text-xs text-muted pt-2.5 border-t border-ds-hairline min-h-[28px]">
            <span className="truncate">Mihomo 出口</span>
            <button type="button" className={BTN_TEXT} onClick={() => onOpenSettings("network")}>
              切换节点
            </button>
          </div>
        </section>

        {/* Card 3: Claude Accounts & Quota */}
        <section className="rounded-[12px] border border-ds-card-border bg-ds-card p-4 flex flex-col justify-between gap-3">
          <div className="flex flex-col gap-3">
            <div className="flex items-center justify-between gap-2 min-h-6">
              <div className="flex items-center gap-1.5 text-xs font-medium text-strong">
                <UsersRound
                  size={14}
                  strokeWidth={1.65}
                  className="text-accent"
                  aria-hidden="true"
                />
                <span>Claude 账号</span>
              </div>
              <button type="button" className={BTN_TEXT} onClick={onOpenAccounts}>
                管理账号
              </button>
            </div>

            <div className="rounded-[8px] border border-ds-card-border bg-paper dark:bg-chrome-dark px-3 py-2.5 flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-medium text-strong truncate">
                  {primaryAccount ? primaryAccount.label || primaryAccount.email : "默认客机登录态"}
                </span>
                <span className="text-2xs text-muted shrink-0 tabular-nums">
                  {accounts.length > 0 ? `共 ${accounts.length} 个` : "单账号"}
                </span>
              </div>
              <div className="flex items-center gap-3 text-2xs text-muted font-mono tabular-nums">
                <span>5h：{typeof fiveHourPct === "number" ? `${fiveHourPct}%` : "—"}</span>
                <span>7d：{typeof sevenDayPct === "number" ? `${sevenDayPct}%` : "—"}</span>
              </div>
            </div>
          </div>

          <div className="flex items-center justify-between gap-2 text-xs text-muted pt-2.5 border-t border-ds-hairline min-h-[28px]">
            <span className="truncate tabular-nums">
              {accounts.length > 0
                ? `${enabledAccountCount} 个账号参与自动调度`
                : "在隔离客机内安全维护登录凭据"}
            </span>
            <button type="button" className={BTN_TEXT} onClick={onOpenAccounts}>
              配额详情
            </button>
          </div>
        </section>

        {/* Card 4: Active Workspace & Isolated Browser */}
        <section className="rounded-[12px] border border-ds-card-border bg-ds-card p-4 flex flex-col justify-between gap-3">
          <div className="flex flex-col gap-3">
            <div className="flex items-center justify-between gap-2 min-h-6">
              <div className="flex items-center gap-1.5 text-xs font-medium text-strong">
                <FolderOpen
                  size={14}
                  strokeWidth={1.65}
                  className="text-success"
                  aria-hidden="true"
                />
                <span>盒内现场</span>
              </div>
              <button type="button" className={BTN_TEXT} onClick={() => onOpenProject("")}>
                管理项目
              </button>
            </div>

            <div className="grid grid-cols-3 gap-2">
              <div className="rounded-[8px] border border-ds-card-border bg-paper dark:bg-chrome-dark px-2.5 py-2.5 text-center">
                <div className="font-serif text-[19px] leading-tight font-medium text-strong tabular-nums">
                  {projects.length}
                </div>
                <div className="mt-0.5 text-2xs text-muted">授权项目</div>
              </div>
              <div className="rounded-[8px] border border-ds-card-border bg-paper dark:bg-chrome-dark px-2.5 py-2.5 text-center">
                <div className="font-serif text-[19px] leading-tight font-medium text-strong tabular-nums">
                  {terminalTabs.length}
                </div>
                <div className="mt-0.5 text-2xs text-muted">活跃终端</div>
              </div>
              <div className="rounded-[8px] border border-ds-card-border bg-paper dark:bg-chrome-dark px-2.5 py-2.5 text-center">
                <div className="font-serif text-[19px] leading-tight font-medium text-strong tabular-nums">
                  {browserTabs.length}
                </div>
                <div className="mt-0.5 text-2xs text-muted">隔离网页</div>
              </div>
            </div>
          </div>

          <div className="flex items-center justify-between gap-2 text-xs text-muted pt-2.5 border-t border-ds-hairline min-h-[28px]">
            <span className="truncate">隔离沙箱与浏览器上下文</span>
            <button
              type="button"
              className={BTN_TEXT}
              disabled={!running || busy}
              onClick={() => void onOpenBrowser()}
            >
              <Globe2 size={12} strokeWidth={1.65} aria-hidden="true" />
              <span>打开隔离浏览器</span>
            </button>
          </div>
        </section>
      </div>
    </div>
  );
}
