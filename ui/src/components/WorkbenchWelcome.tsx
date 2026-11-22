import {
  Box,
  Folder,
  FolderOpen,
  Globe2,
  LoaderCircle,
  Plus,
  RefreshCw,
  Sparkles,
  TerminalSquare,
} from "lucide-react";
import type { ReactNode } from "react";
import { useMemo } from "react";
import { useAppearance } from "../appearance";
import type { CLISession } from "../cli-sessions";
import { deriveBoxState } from "../features/box-status/boxStateMachine";
import { LadyBoxTerrarium } from "../features/box-status/LadyBoxTerrarium";
import { useBoxResources } from "../features/box-status/useBoxResources";
import { AnimatedView, isReducedMotionActive, MOTION_EASE, m, reducedMotionMode } from "../motion";
import { BTN_PRIMARY, BTN_TEXT } from "../panel-ui";
import { ProjectRecovery } from "../project-recovery";
import { SafetyMessage } from "../safety-message";
import type { NetworkStateResult } from "../safety-state";
import { SetupProgress, type SetupProgressDetails } from "../setup-progress";
import {
  type ProjectGroup,
  projectName,
  tabName,
  useOverlayStore,
  useWorkbenchStore,
  type WorkspaceMetadata,
  type WorkspaceTab,
} from "../stores";
import type { WorkbenchStatus } from "../types/workbench";

const WARM_PRIMARY_BTN =
  "inline-flex items-center justify-center gap-1.5 min-h-[36px] px-5 py-1.5 rounded-pill border border-amber-400/45 bg-[linear-gradient(135deg,#f59e0b_0%,#ea580c_100%)] text-white text-sm font-medium whitespace-nowrap cursor-pointer shadow-[0_8px_20px_-8px_rgba(234,88,12,0.55)] hover:enabled:brightness-105 disabled:opacity-45 disabled:cursor-default transition-all";

const SUBTLE_PILL_BTN =
  "inline-flex items-center justify-center gap-1.5 min-h-[34px] px-3.5 py-1 rounded-pill border border-ds-card-border bg-ds-card text-ink text-xs font-medium whitespace-nowrap cursor-pointer hover:enabled:bg-hover hover:enabled:text-strong disabled:opacity-45 disabled:cursor-default transition-colors";

export interface WorkbenchWelcomeProps {
  status: WorkbenchStatus;
  running: boolean;
  busy: boolean;
  storageRecovery: boolean;
  setupProgress: SetupProgressDetails | undefined;
  setupProxy: boolean;
  network: NetworkStateResult;
  runtimeLabel: string;
  workspace: string;
  contentWorkspace: string;
  projects: string[];
  groups: ProjectGroup[];
  displayTabs: WorkspaceTab[];
  browserTabs: WorkspaceTab[];
  cliSessions: CLISession[];
  metadata: WorkspaceMetadata;
  terminalMenuAt: (location: string) => ReactNode;
  onStartEnvironment: (options?: Record<string, unknown>) => Promise<void>;
  onStop: () => Promise<void>;
  onNewTerminal: (path?: string, anchor?: HTMLElement | null) => void;
  onNewTerminalHere: () => void;
  onOpenBrowser: () => Promise<unknown>;
  onSelectTab: (id: string) => Promise<void>;
  onOpenSessionTerminal: (session: CLISession) => Promise<void>;
}

/**
 * Single-focus home dashboard built around the Glass Box Terrarium:
 * Clean header -> Glass Box mental model -> Single primary CTA -> Active projects/sessions when running.
 */
export function WorkbenchWelcome({
  status,
  running,
  busy,
  storageRecovery,
  setupProgress,
  setupProxy,
  network,
  runtimeLabel,
  workspace,
  contentWorkspace: _contentWorkspace,
  projects,
  groups,
  displayTabs,
  browserTabs,
  cliSessions,
  metadata,
  terminalMenuAt,
  onStartEnvironment,
  onStop,
  onNewTerminal,
  onNewTerminalHere: _onNewTerminalHere,
  onOpenBrowser,
  onSelectTab,
  onOpenSessionTerminal,
}: WorkbenchWelcomeProps) {
  const { appearance } = useAppearance();
  const connectionError = useWorkbenchStore((state) => state.connectionError);
  const openingSession = useWorkbenchStore((state) => state.openingSession);
  const windowVisible = useWorkbenchStore((state) => state.windowVisible);
  const openSettings = useWorkbenchStore((state) => state.openSettings);
  const openManagementPage = useWorkbenchStore((state) => state.openManagementPage);
  const setSelectedProject = useWorkbenchStore((state) => state.setSelectedProject);

  const openProjectDialog = useOverlayStore((state) => state.openProjectDialog);
  const setDetails = useOverlayStore((state) => state.setDetails);
  const setSafetyOpen = useOverlayStore((state) => state.setSafetyOpen);

  const resources = useBoxResources(running && windowVisible && !connectionError);
  const terminalCountsByProject = useMemo(() => {
    const map = new Map<string, number>();
    for (const tab of displayTabs) {
      if (tab.kind !== "terminal" || !tab.workspace) continue;
      map.set(tab.workspace, (map.get(tab.workspace) ?? 0) + 1);
    }
    return map;
  }, [displayTabs]);

  const activeTerminalCount = useMemo(
    () => displayTabs.filter((t) => t.kind === "terminal").length,
    [displayTabs],
  );
  const activeSessionCount = useMemo(
    () => cliSessions.filter((s) => s.running).length,
    [cliSessions],
  );
  const derivedBox = useMemo(
    () =>
      deriveBoxState({
        status,
        network,
        resources,
        setupProgress,
        activeTerminalCount,
        activeSessionCount,
        setupProxy,
      }),
    [
      status,
      network,
      resources,
      setupProgress,
      activeTerminalCount,
      activeSessionCount,
      setupProxy,
    ],
  );
  const animateSprites = windowVisible && !isReducedMotionActive(reducedMotionMode(appearance));

  const viewKey = storageRecovery
    ? "recovery"
    : setupProgress
      ? "setup"
      : running
        ? "ready"
        : "idle";

  const showStorageEntry = !running && Boolean(status.local_vm_storage);
  const startButtonDisabled = busy || Boolean(connectionError);

  const visibleSessions = cliSessions
    .filter((s) => !s.running && !displayTabs.some((t) => t.cli_session_id === s.id))
    .slice(0, 3);

  const pageTitle = storageRecovery
    ? "环境存储需要恢复"
    : setupProgress
      ? status.job?.error
        ? "环境安装未完成"
        : "正在安装 Lady Box 环境"
      : busy
        ? status.job?.kind === "stop"
          ? "正在停止 Lady Box 环境"
          : status.job?.kind === "storage"
            ? "正在调整环境存储"
            : status.job?.kind === "project"
              ? "正在打开项目"
              : "正在准备 Lady Box 环境"
        : running
          ? !status.ready
            ? "Lady Box 环境正在连接"
            : "Lady Box 环境已就绪"
          : setupProxy
            ? "为 Claude 准备独立工作区"
            : "先启动 Lady Box 环境";

  return (
    <m.div
      className="welcome absolute inset-0 flex flex-col items-center justify-start px-7 pt-[clamp(24px,5.5vh,48px)] pb-8 max-[720px]:p-[18px_16px] overflow-auto bg-paper"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ duration: 0.18, ease: MOTION_EASE }}
    >
      <AnimatedView
        viewKey={viewKey}
        variant="rise"
        className="welcome-content w-[min(100%,780px)] flex flex-col gap-4"
      >
        {/* 1. Clean Top Header (Single Status Source) */}
        <header className="welcome-header flex items-center justify-between gap-3 text-left px-1">
          <div className="min-w-0 flex items-center flex-wrap gap-2.5">
            <h1 className="text-[clamp(18px,2vw,21px)] font-semibold tracking-[-0.02em] m-0 text-strong [overflow-wrap:anywhere]">
              {pageTitle}
            </h1>
            <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-pill border border-ds-card-border bg-ds-card text-2xs font-medium text-muted">
              <span
                className={`inline-block w-1.5 h-1.5 rounded-full ${
                  derivedBox.meta.scanning || derivedBox.mood === "working"
                    ? "animate-pulse motion-reduce:animate-none"
                    : ""
                }`}
                style={{ backgroundColor: derivedBox.meta.auraColor }}
                aria-hidden="true"
              />
              {derivedBox.meta.label}
            </span>
          </div>

          <button
            type="button"
            className={SUBTLE_PILL_BTN}
            onClick={() => openManagementPage("box-status")}
            title="打开完整盒子状态页、演示动画或导出分享名片"
          >
            <Box size={13} aria-hidden="true" />
            <span>状态与分享</span>
          </button>
        </header>

        {/* Optional single-line warning/progress subtitle only when active */}
        {(busy || (running && (!status.ready || network.mode !== "open"))) && !setupProgress && (
          <p className="welcome-subtitle text-xs leading-[1.5] -mt-2 mb-0 px-1 text-muted">
            <SafetyMessage
              message={
                busy
                  ? status.job?.message
                  : !status.ready
                    ? status.environment_update_error ||
                      "浏览器连接尚未就绪，可恢复连接或继续使用终端。"
                    : network.label
              }
            />
          </p>
        )}

        {/* 2. Center Hero: Minimal Glass Box Terrarium */}
        <LadyBoxTerrarium
          derived={derivedBox}
          runtimeLabel={runtimeLabel}
          projects={projects}
          projectGroups={groups}
          terminalCountsByProject={terminalCountsByProject}
          browserTabCount={browserTabs.length}
          compact
          animateSprites={animateSprites}
          onAddProject={() => openProjectDialog("")}
          onSelectProject={(path) => {
            setSelectedProject(path);
            onNewTerminal(path);
          }}
          onOpenSafety={() => setSafetyOpen(true)}
          onOpenNetwork={() => openSettings("network")}
          onOpenResources={() => openSettings("resources")}
          onOpenBrowser={() => void onOpenBrowser()}
        />

        {/* 3. Contextual Action Bar (One clean action, zero duplicate cards) */}
        {storageRecovery ? (
          <div className="welcome-recovery-card border border-ds-card-border rounded-xl px-5 py-4 bg-ds-card flex flex-wrap items-center justify-between gap-3">
            <p className="m-0 text-sm text-muted flex-1 min-w-[200px]">
              <SafetyMessage message={status.storage_recovery?.error} />
            </p>
            <button type="button" className={BTN_PRIMARY} onClick={() => openSettings("project")}>
              恢复环境存储
            </button>
          </div>
        ) : setupProgress ? (
          <div className="welcome-setup-card border border-ds-card-border rounded-xl px-5 py-4 bg-ds-card grid gap-3">
            <SetupProgress
              job={{
                kind: status.job.kind,
                running: status.job.running,
                error: status.job.error,
                setup_progress: setupProgress,
              }}
              onDetails={() => setDetails(true)}
              onStop={() => void onStop()}
              onRetry={() => void onStartEnvironment({})}
              disconnected={Boolean(connectionError)}
            />
          </div>
        ) : (
          <div className="flex flex-col items-center gap-2 pt-0.5">
            <div className="flex flex-wrap items-center justify-center gap-2.5">
              <button
                type="button"
                className={!running ? WARM_PRIMARY_BTN : BTN_PRIMARY}
                data-terminal-location="start"
                disabled={startButtonDisabled}
                onClick={(event) => {
                  if (!running && setupProxy) {
                    openSettings("network");
                  } else if (!running || !status.ready) {
                    void onStartEnvironment({});
                  } else if (!workspace) {
                    openProjectDialog("");
                  } else {
                    onNewTerminal(workspace, event.currentTarget);
                  }
                }}
              >
                {busy ? (
                  <LoaderCircle size={14} className="spin" />
                ) : !running && setupProxy ? (
                  <Globe2 size={14} />
                ) : !running ? (
                  <Sparkles size={14} />
                ) : !status.ready ? (
                  <RefreshCw size={14} />
                ) : !workspace ? (
                  <FolderOpen size={14} />
                ) : (
                  <TerminalSquare size={14} />
                )}
                {busy
                  ? "正在处理…"
                  : !running
                    ? setupProxy
                      ? "配置代理气闸"
                      : "唤醒玻璃盒"
                    : !status.ready
                      ? "恢复浏览器"
                      : !workspace
                        ? "授权项目文件夹"
                        : "新建终端"}
              </button>

              {showStorageEntry && (
                <button
                  type="button"
                  className={`${SUBTLE_PILL_BTN} storage-entry`}
                  disabled={busy}
                  onClick={() => openSettings("project")}
                >
                  选择存储位置
                </button>
              )}
            </div>
            {terminalMenuAt("start")}
          </div>
        )}

        {/* 4. Running Workspace Overview (Projects & Active Terminals) */}
        {running && !storageRecovery && !setupProgress && (
          <div className="workbench-overview-grid grid grid-cols-2 max-[720px]:grid-cols-1 gap-3 min-w-0">
            <section className="overview-card border border-ds-card-border rounded-xl bg-ds-card px-4 py-3.5 flex flex-col gap-2 min-w-0 overflow-hidden">
              <div className="overview-card-head flex items-center justify-between gap-2">
                <strong className="text-xs font-semibold text-muted">已连接项目</strong>
                <button
                  type="button"
                  className={BTN_TEXT}
                  disabled={busy}
                  onClick={() => openProjectDialog("")}
                >
                  <Plus size={12} />
                  添加
                </button>
              </div>
              {projects.length ? (
                <ul className="overview-list list-none m-0 p-0 flex flex-col gap-0.5 min-w-0">
                  {projects.slice(0, 5).map((path) => {
                    const name = projectName(path, groups);
                    const count = displayTabs.filter(
                      (t) => t.kind === "terminal" && t.workspace === path,
                    ).length;
                    return (
                      <li
                        key={path}
                        className="overview-row flex items-center gap-0.5 rounded-md min-w-0 overflow-hidden hover:bg-[color-mix(in_srgb,var(--ink)_5%,transparent)]"
                      >
                        <button
                          type="button"
                          className="overview-row-main flex-1 min-w-0 overflow-hidden min-h-7 h-7 px-2 border-0 rounded-md bg-transparent inline-flex items-center justify-start gap-[7px] text-sm text-ink cursor-[var(--control-cursor,default)] hover:enabled:bg-transparent disabled:opacity-45"
                          title={path}
                          disabled={busy}
                          onClick={(event) => {
                            setSelectedProject(path);
                            onNewTerminal(path, event.currentTarget);
                          }}
                        >
                          <Folder size={13} className="shrink-0 text-muted" />
                          <span className="flex-1 min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-left">
                            {name}
                          </span>
                          {count > 0 && (
                            <small className="overview-badge shrink-0 ml-auto text-2xs text-muted whitespace-nowrap px-[7px] py-0.5 rounded-pill border border-ds-card-border bg-paper">
                              {count} 终端
                            </small>
                          )}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <p className="overview-empty my-1 text-xs text-muted leading-[1.5]">暂无项目</p>
              )}
            </section>

            <section className="overview-card border border-ds-card-border rounded-xl bg-ds-card px-4 py-3.5 flex flex-col gap-2 min-w-0 overflow-hidden">
              <div className="overview-card-head flex items-center justify-between gap-2">
                <strong className="text-xs font-semibold text-muted">活跃终端与会话</strong>
                {browserTabs.length > 0 && (
                  <button type="button" className={BTN_TEXT} onClick={() => void onOpenBrowser()}>
                    {browserTabs.length} 个网页
                  </button>
                )}
              </div>
              {displayTabs.some((t) => t.kind === "terminal") || cliSessions.length ? (
                <ul className="overview-list list-none m-0 p-0 flex flex-col gap-0.5 min-w-0">
                  {displayTabs
                    .filter((t) => t.kind === "terminal")
                    .slice(0, 4)
                    .map((tab) => (
                      <li
                        key={tab.id}
                        className="overview-row flex items-center gap-0.5 rounded-md min-w-0 overflow-hidden hover:bg-[color-mix(in_srgb,var(--ink)_5%,transparent)]"
                      >
                        <button
                          type="button"
                          className="overview-row-main flex-1 min-w-0 overflow-hidden min-h-7 h-7 px-2 border-0 rounded-md bg-transparent inline-flex items-center justify-start gap-[7px] text-sm text-ink cursor-[var(--control-cursor,default)] hover:enabled:bg-transparent disabled:opacity-45"
                          onClick={() => void onSelectTab(tab.id)}
                        >
                          <TerminalSquare size={13} className="shrink-0 text-muted" />
                          <span className="flex-1 min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-left">
                            {tabName(tab, metadata, projectName(tab.workspace, groups))}
                          </span>
                          <small className="overview-meta shrink-0 ml-auto text-2xs text-muted whitespace-nowrap">
                            {projectName(tab.workspace, groups)}
                          </small>
                        </button>
                      </li>
                    ))}
                  {visibleSessions.map((session) => (
                    <li
                      key={session.id}
                      className="overview-row flex items-center gap-0.5 rounded-md min-w-0 overflow-hidden hover:bg-[color-mix(in_srgb,var(--ink)_5%,transparent)]"
                    >
                      <button
                        type="button"
                        className="overview-row-main flex-1 min-w-0 overflow-hidden min-h-7 h-7 px-2 border-0 rounded-md bg-transparent inline-flex items-center justify-start gap-[7px] text-sm text-ink cursor-[var(--control-cursor,default)] hover:enabled:bg-transparent disabled:opacity-45"
                        disabled={busy || openingSession === session.id}
                        onClick={() => void onOpenSessionTerminal(session)}
                      >
                        <TerminalSquare size={13} className="shrink-0 text-muted" />
                        <span className="flex-1 min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-left">
                          {session.title || "Claude 会话"}
                        </span>
                        <small className="overview-meta shrink-0 ml-auto text-2xs text-muted whitespace-nowrap">
                          恢复
                        </small>
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="overview-empty my-1 text-xs text-muted leading-[1.5]">
                  暂无打开的终端
                </p>
              )}
            </section>
          </div>
        )}

        {status.project_error && (
          <div
            className="start-error bg-[color-mix(in_srgb,var(--danger)_4%,transparent)] border border-[color-mix(in_srgb,var(--danger)_28%,var(--line))] border-l-[3px] border-l-danger rounded-md text-left px-3 py-2.5 text-sm leading-[1.5] [overflow-wrap:anywhere]"
            role="alert"
          >
            <strong className="text-danger font-[550]">部分项目文件夹尚未连接</strong>
            {status.project_errors?.length ? (
              <ul className="project-connection-errors list-none p-0 mt-2 mb-0">
                {status.project_errors.map(({ path, message, recovery }) => (
                  <li key={path} className="[&+&]:border-t [&+&]:border-line [&+&]:mt-2 [&+&]:pt-2">
                    <strong className="text-danger font-[550]">{projectName(path, groups)}</strong>
                    <span className="project-error-path block text-muted text-xs">{path}</span>
                    <p className="my-1">{message}</p>
                    <ProjectRecovery
                      recovery={recovery}
                      disabled={!status.ready || busy}
                      onRetry={() => openProjectDialog(path)}
                      onSettings={() => openSettings("project")}
                    />
                  </li>
                ))}
              </ul>
            ) : (
              <p className="my-1">{status.project_error}</p>
            )}
          </div>
        )}

        {!storageRecovery && !setupProgress && status.job?.error && (
          <div
            className="start-error bg-[color-mix(in_srgb,var(--danger)_4%,transparent)] border border-[color-mix(in_srgb,var(--danger)_28%,var(--line))] border-l-[3px] border-l-danger rounded-md text-left px-3 py-2.5 text-sm leading-[1.5] [overflow-wrap:anywhere]"
            role="alert"
          >
            <strong className="text-danger font-[550]">
              {status.job?.message || "本次操作未完成"}
            </strong>
            <p className="my-1">
              <SafetyMessage message={status.job.error} />
            </p>
            {status.can_restore && (
              <button type="button" className={BTN_TEXT} onClick={() => openSettings("project")}>
                查看恢复选项
              </button>
            )}
          </div>
        )}

        {!setupProgress && status.job?.log && (
          <button
            type="button"
            className={`${BTN_TEXT} details-link self-start text-xs text-muted`}
            onClick={() => setDetails(true)}
          >
            查看操作详情
          </button>
        )}
      </AnimatedView>
    </m.div>
  );
}
