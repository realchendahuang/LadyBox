import { Box, LoaderCircle, Power, RefreshCw } from "lucide-react";
import { useMemo } from "react";
import { useAppearance } from "../appearance";
import { deriveBoxState } from "../features/box-status/boxStateMachine";
import { LadyBoxTerrarium } from "../features/box-status/LadyBoxTerrarium";
import { useBoxResources } from "../features/box-status/useBoxResources";
import { AnimatedView, MOTION_EASE, m, reducedMotionMode, useReducedMotionActive } from "../motion";
import { BTN_BASE, BTN_PRIMARY, BTN_STONE, BTN_TEXT } from "../panel-ui";
import { ProjectRecovery } from "../project-recovery";
import { SafetyMessage } from "../safety-message";
import type { NetworkStateResult } from "../safety-state";
import { SetupProgress, type SetupProgressDetails } from "../setup-progress";
import {
  type ProjectGroup,
  projectName,
  useOverlayStore,
  useWorkbenchStore,
  type WorkspaceTab,
} from "../stores";
import type { WorkbenchStatus } from "../types/workbench";

export interface WorkbenchWelcomeProps {
  status: WorkbenchStatus;
  running: boolean;
  busy: boolean;
  storageRecovery: boolean;
  setupProgress: SetupProgressDetails | undefined;
  setupProxy: boolean;
  customProviderActive?: boolean;
  activeProviderName?: string;
  activeProviderModel?: string;
  network: NetworkStateResult;
  runtimeLabel: string;
  projects: string[];
  groups: ProjectGroup[];
  browserTabs: WorkspaceTab[];
  onStartEnvironment: (options?: Record<string, unknown>) => Promise<void>;
  onStop: () => Promise<void>;
  onOpenBrowser: () => Promise<unknown>;
}

/**
 * Centered single-focus standby/setup screen shown while the isolated VM is stopped,
 * installing, recovering storage, or waiting for readiness.
 */
export function WorkbenchWelcome({
  status,
  running,
  busy,
  storageRecovery,
  setupProgress,
  setupProxy,
  customProviderActive = false,
  activeProviderName = "",
  activeProviderModel = "",
  network,
  runtimeLabel,
  projects,
  groups,
  browserTabs,
  onStartEnvironment,
  onStop,
  onOpenBrowser,
}: WorkbenchWelcomeProps) {
  const { appearance } = useAppearance();
  const connectionError = useWorkbenchStore((state) => state.connectionError);
  const windowVisible = useWorkbenchStore((state) => state.windowVisible);
  const settingsOpen = useWorkbenchStore((state) => state.settingsOpen);
  const managementPage = useWorkbenchStore((state) => state.managementPage);
  const openSettings = useWorkbenchStore((state) => state.openSettings);
  const openManagementPage = useWorkbenchStore((state) => state.openManagementPage);
  const setSelectedProject = useWorkbenchStore((state) => state.setSelectedProject);

  const openProjectDialog = useOverlayStore((state) => state.openProjectDialog);
  const setDetails = useOverlayStore((state) => state.setDetails);
  const setSafetyOpen = useOverlayStore((state) => state.setSafetyOpen);

  const effectiveVisible = windowVisible && !settingsOpen && !managementPage;
  const resources = useBoxResources(running && effectiveVisible && !connectionError);

  const derivedBox = useMemo(
    () =>
      deriveBoxState({
        status,
        network,
        resources,
        setupProgress,
        activeTerminalCount: 0,
        activeSessionCount: 0,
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
      setupProxy,
      customProviderActive,
      activeProviderName,
      activeProviderModel,
    ],
  );
  const reducedMotion = useReducedMotionActive(reducedMotionMode(appearance));
  const animateSprites = effectiveVisible && !reducedMotion;

  const viewKey = storageRecovery
    ? "recovery"
    : setupProgress
      ? "setup"
      : running
        ? "ready"
        : "idle";

  const showStorageEntry = !running && Boolean(status.local_vm_storage);
  const startButtonDisabled = busy || Boolean(connectionError);

  const pageTitle = storageRecovery
    ? "环境存储需要恢复"
    : setupProgress
      ? status.job?.error
        ? "环境安装未完成"
        : "正在安装 LadyBox 环境"
      : busy
        ? status.job?.kind === "stop"
          ? "正在停止 LadyBox 环境"
          : status.job?.kind === "restart"
            ? "正在重启 LadyBox 环境"
            : status.job?.kind === "storage"
              ? "正在调整环境存储"
              : status.job?.kind === "project"
                ? "正在打开项目"
                : "正在准备 LadyBox 环境"
        : running
          ? "LadyBox 环境正在连接"
          : "启动 LadyBox 隔离环境";

  return (
    <m.div
      className="welcome tn-prose-cjk absolute inset-0 overflow-y-auto bg-paper flex flex-col items-center px-8 pt-6 pb-8 max-[720px]:px-4 max-[720px]:py-5"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ duration: 0.18, ease: MOTION_EASE }}
    >
      <AnimatedView
        viewKey={viewKey}
        variant="rise"
        className="welcome-content my-auto w-full max-w-[820px] flex flex-col items-center gap-6"
      >
        <header className="welcome-header flex flex-col items-center text-center gap-2.5 max-w-[60ch]">
          <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full border border-ds-card-border bg-ds-card text-xs font-medium text-muted">
            <span
              className={`inline-block w-1.5 h-1.5 rounded-full ${
                derivedBox.meta.scanning || derivedBox.mood === "working"
                  ? "claude-thinking-pulse"
                  : ""
              }`}
              style={{ backgroundColor: derivedBox.meta.auraColor }}
              aria-hidden="true"
            />
            <span>{derivedBox.meta.label}</span>
          </span>

          <h1 className="font-serif text-[clamp(24px,2.7vw,31px)] leading-[1.28] font-medium tracking-[-0.01em] m-0 text-strong text-balance [overflow-wrap:anywhere]">
            {pageTitle}
          </h1>
        </header>

        <LadyBoxTerrarium
          derived={derivedBox}
          runtimeLabel={runtimeLabel}
          projects={projects}
          projectGroups={groups}
          browserTabCount={browserTabs.length}
          compact
          animateSprites={animateSprites}
          visible={effectiveVisible}
          bridgeActive={customProviderActive}
          onAddProject={() => openProjectDialog("")}
          onSelectProject={(path) => {
            setSelectedProject(path);
            openProjectDialog(path);
          }}
          onOpenSafety={() => setSafetyOpen(true)}
          onOpenNetwork={() => openSettings("network", setupProxy ? "add-proxy-source" : "")}
          onOpenResources={() => openSettings("resources")}
          onOpenBrowser={() => void onOpenBrowser()}
        />

        {storageRecovery ? (
          <div className="welcome-recovery-card w-full border border-ds-card-border rounded-lg px-5 py-4 bg-ds-card flex flex-wrap items-center justify-between gap-3">
            <p className="m-0 text-sm text-muted flex-1 min-w-[200px] leading-[1.6]">
              <SafetyMessage message={status.storage_recovery?.error} />
            </p>
            <button type="button" className={BTN_PRIMARY} onClick={() => openSettings("project")}>
              恢复环境存储
            </button>
          </div>
        ) : setupProgress ? (
          <div className="welcome-setup-card w-full">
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
              onConfigureProxy={() => openSettings("network", setupProxy ? "add-proxy-source" : "")}
              disconnected={Boolean(connectionError)}
            />
          </div>
        ) : (
          <div className="flex flex-wrap items-center justify-center gap-2.5">
            <button
              type="button"
              className={`${BTN_PRIMARY} min-h-[38px] px-5 text-sm`}
              disabled={startButtonDisabled}
              aria-busy={busy || undefined}
              onClick={() => void onStartEnvironment({})}
            >
              {busy ? (
                <LoaderCircle size={15} strokeWidth={1.65} className="spin" aria-hidden="true" />
              ) : !running ? (
                <Power size={15} strokeWidth={1.5} aria-hidden="true" />
              ) : (
                <RefreshCw size={15} strokeWidth={1.5} aria-hidden="true" />
              )}
              <span>{busy ? "正在处理…" : !running ? "启动隔离环境" : "恢复连接"}</span>
            </button>

            {showStorageEntry && (
              <button
                type="button"
                className={`${BTN_STONE} storage-entry min-h-[38px] px-4 text-sm`}
                disabled={busy}
                onClick={() => openSettings("project")}
              >
                选择存储位置
              </button>
            )}

            <button
              type="button"
              className={`${BTN_BASE} min-h-[38px] px-4 text-sm`}
              onClick={() => openManagementPage("box-status")}
            >
              <Box size={14} strokeWidth={1.5} aria-hidden="true" />
              <span>状态与分享</span>
            </button>
          </div>
        )}

        {status.project_error && (
          <div
            className="start-error w-full bg-[color-mix(in_srgb,var(--danger)_6%,var(--paper))] border border-[color-mix(in_srgb,var(--danger)_32%,var(--line))] border-l-[3px] border-l-danger rounded-md text-left px-3.5 py-2.5 text-sm leading-[1.55] [overflow-wrap:anywhere]"
            role="alert"
          >
            <strong className="text-danger font-medium">部分项目文件夹尚未连接</strong>
            {status.project_errors?.length ? (
              <ul className="project-connection-errors list-none p-0 mt-2 mb-0">
                {status.project_errors.map(({ path, message, recovery }) => (
                  <li key={path} className="[&+&]:border-t [&+&]:border-line [&+&]:mt-2 [&+&]:pt-2">
                    <strong className="text-danger font-medium">{projectName(path, groups)}</strong>
                    <span className="project-error-path block text-muted text-xs font-mono">
                      {path}
                    </span>
                    <p className="my-1">{message}</p>
                    <ProjectRecovery
                      recovery={recovery}
                      disabled={!status.ready || busy}
                      onRetry={() => openProjectDialog(path)}
                      onSettings={(section) => openSettings(section)}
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
            className="start-error w-full bg-[color-mix(in_srgb,var(--danger)_6%,var(--paper))] border border-[color-mix(in_srgb,var(--danger)_32%,var(--line))] border-l-[3px] border-l-danger rounded-md text-left px-3.5 py-2.5 text-sm leading-[1.55] [overflow-wrap:anywhere]"
            role="alert"
          >
            <strong className="text-danger font-medium">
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
            className={`${BTN_TEXT} details-link text-xs text-muted`}
            onClick={() => setDetails(true)}
          >
            查看操作详情
          </button>
        )}
      </AnimatedView>
    </m.div>
  );
}
