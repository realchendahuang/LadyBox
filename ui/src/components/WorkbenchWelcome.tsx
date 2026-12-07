import { Check, LoaderCircle, RefreshCw } from "lucide-react";
import { type DragEvent, useMemo, useRef, useState } from "react";
import { useAppearance } from "../appearance";
import { playBoxSound } from "../features/box-status/boxSound";
import { deriveBoxState } from "../features/box-status/boxStateMachine";
import { LadyBoxTerrarium } from "../features/box-status/LadyBoxTerrarium";
import { useBoxResources } from "../features/box-status/useBoxResources";
import { AnimatedView, MOTION_EASE, m, reducedMotionMode, useReducedMotionActive } from "../motion";
import { BTN_PRIMARY, BTN_TEXT } from "../panel-ui";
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
import { TONE_ICON_STROKE } from "./tone";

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

const LIFECYCLE_STEPS = {
  start: ["唤醒虚拟机", "挂载与网络", "服务就绪"],
  stop: ["保存工作区", "停止服务", "安全休眠"],
  restart: ["安全停止", "重新挂载", "服务就绪"],
} as const;

function resolveLifecycleStepIndex(kind: "start" | "stop" | "restart", message: string): number {
  const text = message.toLowerCase();
  if (kind === "stop") {
    if (/(休眠|关机|退出|完成|shutdown|halt)/.test(text)) return 2;
    if (/(停止|关闭|断开|释放|stop|vm)/.test(text)) return 1;
    return 0;
  }
  if (kind === "restart") {
    if (/(浏览器|工作台|服务|就绪|ide|ready)/.test(text)) return 2;
    if (/(启动|挂载|目录|网络|代理|start|mount)/.test(text)) return 1;
    return 0;
  }
  if (/(浏览器|工作台|服务|就绪|ide|ready|端口)/.test(text)) return 2;
  if (/(挂载|目录|网络|代理|同步|mount|proxy|network)/.test(text)) return 1;
  return 0;
}

/**
 * Centered single-focus standby/setup screen shown while the isolated VM is stopped,
 * installing, recovering storage, starting, stopping, or restarting.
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
  const [dragProjectHover, setDragProjectHover] = useState(false);
  const dragDepthRef = useRef(0);

  const hasDraggedFiles = (event: DragEvent<HTMLDivElement>) =>
    Array.from(event.dataTransfer?.types ?? []).includes("Files");

  const extractDroppedHostPath = (event: DragEvent<HTMLDivElement>): string => {
    const firstFile = event.dataTransfer?.files?.[0];
    if (firstFile) {
      const bridge = (window as Window & { ladyboxFilePath?: (file: File) => string })
        .ladyboxFilePath;
      const fromBridge = typeof bridge === "function" ? bridge(firstFile).trim() : "";
      if (fromBridge) return fromBridge;
      const legacyPath = (firstFile as File & { path?: unknown }).path;
      if (typeof legacyPath === "string" && legacyPath.trim()) {
        return legacyPath.trim();
      }
    }
    const uriList = event.dataTransfer?.getData("text/uri-list") || "";
    const firstLine = uriList
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line && !line.startsWith("#"));
    if (firstLine?.startsWith("file://")) {
      try {
        return decodeURIComponent(new URL(firstLine).pathname);
      } catch {
        return "";
      }
    }
    return "";
  };

  const handleWelcomeDragEnter = (event: DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(event)) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    setDragProjectHover(true);
  };

  const handleWelcomeDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(event)) return;
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = "copy";
    }
    if (!dragProjectHover) setDragProjectHover(true);
  };

  const handleWelcomeDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(event) && !dragProjectHover) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setDragProjectHover(false);
    }
  };

  const handleWelcomeDrop = (event: DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(event) && !dragProjectHover) return;
    event.preventDefault();
    dragDepthRef.current = 0;
    setDragProjectHover(false);
    const droppedPath = extractDroppedHostPath(event);
    playBoxSound("drop", appearance.soundEffects);
    openProjectDialog(droppedPath);
  };

  const viewKey = storageRecovery
    ? "recovery"
    : setupProgress
      ? "setup"
      : running
        ? "ready"
        : "idle";

  const startButtonDisabled = busy || Boolean(connectionError);
  const showVisibleHeader = Boolean(storageRecovery || setupProgress || busy || running);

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
      className="welcome tn-prose-cjk absolute inset-0 overflow-y-auto bg-[var(--tone-bg)] text-[var(--tone-ink)] flex flex-col items-center px-8 pt-6 pb-8 max-[720px]:px-4 max-[720px]:py-5"
      onDragEnter={handleWelcomeDragEnter}
      onDragOver={handleWelcomeDragOver}
      onDragLeave={handleWelcomeDragLeave}
      onDrop={handleWelcomeDrop}
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ duration: 0.18, ease: MOTION_EASE }}
    >
      {/* Crisp 40px radial-faded Tone UI optical grid backing the physical WebGL2 glass cards */}
      <div
        aria-hidden="true"
        className="pointer-events-none fixed inset-0 tone-optical-grid opacity-80 dark:opacity-70"
      />
      <AnimatedView
        viewKey={viewKey}
        variant="rise"
        className="welcome-content relative z-10 my-auto w-full max-w-[880px] flex flex-col items-center justify-center gap-6"
      >
        {showVisibleHeader ? (
          <header className="welcome-header flex flex-col items-center text-center max-w-[60ch]">
            <h1 className="tone-display-heading dh-display-heading font-sans text-[clamp(24px,2.7vw,30px)] leading-[1.3] font-semibold tracking-[-0.025em] m-0 text-[var(--tone-ink)] text-balance [overflow-wrap:anywhere]">
              {pageTitle}
            </h1>
          </header>
        ) : (
          <h1 className="sr-only">{pageTitle}</h1>
        )}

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
          dragProjectHover={dragProjectHover}
          onAddProject={() => openProjectDialog("")}
          onSelectProject={(path) => {
            setSelectedProject(path);
            openProjectDialog(path);
          }}
          onOpenSafety={() => setSafetyOpen(true)}
          onOpenNetwork={() => openSettings("network", setupProxy ? "add-proxy-source" : "")}
          onOpenResources={() => openSettings("resources")}
          onOpenBrowser={() => void onOpenBrowser()}
          onWakeStart={
            !running && !storageRecovery && !setupProgress
              ? () => void onStartEnvironment({})
              : undefined
          }
          wakeDisabled={startButtonDisabled}
        />

        {storageRecovery ? (
          <div className="welcome-recovery-card tone-card dh-card w-full px-5 py-4 flex flex-wrap items-center justify-between gap-3">
            <p className="tone-wrap-phrase dh-wrap-phrase m-0 text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)] flex-1 min-w-[200px] leading-[1.65]">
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
        ) : busy ? (
          (() => {
            const jobKind: "start" | "stop" | "restart" =
              status.job?.kind === "stop"
                ? "stop"
                : status.job?.kind === "restart"
                  ? "restart"
                  : "start";
            const steps = LIFECYCLE_STEPS[jobKind];
            const liveMessage =
              status.job?.message ||
              (jobKind === "stop"
                ? "正在安全停止隔离环境…"
                : jobKind === "restart"
                  ? "正在重启隔离环境…"
                  : "正在唤醒隔离环境…");
            const currentStepIdx = resolveLifecycleStepIndex(jobKind, liveMessage);
            const badgeText =
              jobKind === "stop" ? "停止中" : jobKind === "restart" ? "重启中" : "启动中";

            return (
              <m.div
                key={`lifecycle-progress-${jobKind}`}
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.18, ease: MOTION_EASE }}
                role="status"
                aria-live="polite"
                className="welcome-lifecycle-card tone-card dh-card w-full max-w-[540px] px-5 py-4 flex flex-col gap-3 text-left"
              >
                <ol className="list-none m-0 p-0 grid grid-cols-3 gap-2.5">
                  {steps.map((stepLabel, idx) => {
                    const isDone = idx < currentStepIdx;
                    const isCurrent = idx === currentStepIdx;
                    return (
                      <li
                        key={stepLabel}
                        className={`border-t-2 pt-1.5 text-xs leading-[1.35] flex items-center gap-1 transition-colors duration-200 ${
                          isCurrent
                            ? "text-[var(--tone-ink)] font-medium border-[var(--tone-primary)]"
                            : isDone
                              ? "text-[var(--tone-ink-secondary)] border-[var(--tone-success)]"
                              : "text-[var(--tone-ink-muted)] border-[var(--tone-border)]"
                        }`}
                      >
                        {isDone && (
                          <Check
                            size={11}
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                            className="text-[var(--tone-success)] shrink-0"
                            aria-hidden="true"
                          />
                        )}
                        <span className="truncate">{stepLabel}</span>
                      </li>
                    );
                  })}
                </ol>

                <div className="flex items-center justify-between gap-2.5 min-w-0">
                  <div className="flex items-center gap-2 min-w-0">
                    <LoaderCircle
                      size={14}
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                      className="spin shrink-0 text-[var(--tone-accent)]"
                      aria-hidden="true"
                    />
                    <span className="text-[13px] font-medium text-[var(--tone-ink)] truncate">
                      {liveMessage}
                    </span>
                  </div>
                  <span className="text-[11px] font-medium text-[var(--tone-ink-muted)] shrink-0 whitespace-nowrap">
                    {badgeText}
                  </span>
                </div>

                <div
                  role="progressbar"
                  aria-label={liveMessage}
                  className="setup-meter setup-meter-active h-1.5 overflow-hidden rounded-full bg-[var(--tone-bg-muted)]"
                >
                  <span className="block h-full rounded-[inherit] bg-[var(--tone-primary)] motion-reduce:transition-none" />
                </div>

                {status.job?.log && (
                  <div className="flex items-center justify-end pt-0.5">
                    <button
                      type="button"
                      className={`${BTN_TEXT} details-link text-xs text-[var(--tone-ink-muted)]`}
                      onClick={() => setDetails(true)}
                    >
                      查看操作详情
                    </button>
                  </div>
                )}
              </m.div>
            );
          })()
        ) : running ? (
          <div className="flex flex-wrap items-center justify-center gap-2.5">
            <button
              type="button"
              className={`${BTN_PRIMARY} min-h-[38px] px-5 text-sm`}
              disabled={startButtonDisabled}
              onClick={() => void onStartEnvironment({})}
            >
              <RefreshCw
                size={15}
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
                aria-hidden="true"
              />
              <span>恢复连接</span>
            </button>
          </div>
        ) : null}

        {status.project_error && (
          <div
            className="start-error tone-wrap-phrase dh-wrap-phrase w-full bg-[var(--tone-danger-soft)] border border-[var(--tone-danger-border)] border-l-[3px] border-l-[var(--tone-danger)] rounded-[var(--tone-radius-md)] text-left px-3.5 py-2.5 text-[length:var(--tone-text-caption)] text-[var(--tone-ink)] leading-[1.6] [overflow-wrap:anywhere]"
            role="alert"
          >
            <strong className="text-[var(--tone-danger-ink)] font-medium">
              部分项目文件夹尚未连接
            </strong>
            {status.project_errors?.length ? (
              <ul className="project-connection-errors list-none p-0 mt-2 mb-0">
                {status.project_errors.map(({ path, message, recovery }) => (
                  <li
                    key={path}
                    className="[&+&]:border-t [&+&]:border-[var(--tone-danger-border)] [&+&]:mt-2 [&+&]:pt-2"
                  >
                    <strong className="text-[var(--tone-danger-ink)] font-medium">
                      {projectName(path, groups)}
                    </strong>
                    <span className="project-error-path block text-[var(--tone-ink-muted)] text-[length:var(--tone-text-xs)] font-mono">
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
            className="start-error tone-wrap-phrase dh-wrap-phrase w-full bg-[var(--tone-danger-soft)] border border-[var(--tone-danger-border)] border-l-[3px] border-l-[var(--tone-danger)] rounded-[var(--tone-radius-md)] text-left px-3.5 py-2.5 text-[length:var(--tone-text-caption)] text-[var(--tone-ink)] leading-[1.6] [overflow-wrap:anywhere]"
            role="alert"
          >
            <strong className="text-[var(--tone-danger-ink)] font-medium">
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

        {!setupProgress && !busy && status.job?.log && (
          <button
            type="button"
            className={`${BTN_TEXT} details-link text-xs text-[var(--tone-ink-muted)]`}
            onClick={() => setDetails(true)}
          >
            查看操作详情
          </button>
        )}
      </AnimatedView>
    </m.div>
  );
}
