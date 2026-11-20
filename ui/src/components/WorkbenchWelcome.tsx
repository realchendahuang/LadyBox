import {
  ExternalLink,
  FileCode2,
  Folder,
  FolderOpen,
  Globe2,
  LoaderCircle,
  Plus,
  Power,
  RefreshCw,
  TerminalSquare,
} from "lucide-react";
import { type Dispatch, type ReactNode, type SetStateAction, useCallback } from "react";
import { api, native } from "../api";
import type { CLISession } from "../cli-sessions";
import { EnvironmentShield } from "../environment-shield";
import {
  GuestSystemPicker,
  type GuestSystemPickerChoice,
  validGuestChoice,
} from "../guest-system-picker";
import logo from "../logo.png";
import { MacOSLogin } from "../macos-login";
import { AnimatedView, MOTION_EASE, m } from "../motion";
import { BTN_ICON, BTN_PRIMARY, BTN_TEXT } from "../panel-ui";
import { ProjectRecovery } from "../project-recovery";
import { SafetyMessage } from "../safety-message";
import type { NetworkStateResult } from "../safety-state";
import { SetupProgress, type SetupProgressDetails } from "../setup-progress";
import {
  isRemoteClient,
  type ProjectGroup,
  projectName,
  tabName,
  useOverlayStore,
  useWorkbenchStore,
  type WorkspaceMetadata,
  type WorkspaceTab,
} from "../stores";
import type { WorkbenchStatus } from "../types/workbench";

const SHORTCUT_BTN =
  "inline-flex items-center justify-center gap-1.5 bg-ds-control-bg border border-ds-card-border rounded-pill text-ink text-sm min-h-control-md px-3.5 py-[5px] cursor-[var(--control-cursor,default)] hover:enabled:bg-hover hover:enabled:text-strong disabled:opacity-45 disabled:cursor-default focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-1";

export interface WorkbenchWelcomeProps {
  status: WorkbenchStatus;
  running: boolean;
  busy: boolean;
  storageRecovery: boolean;
  setupProgress: SetupProgressDetails | undefined;
  setupProxy: boolean;
  nativeGuestLabel?: string;
  macGuest: boolean;
  network: NetworkStateResult;
  runtimeLabel: string;
  workspace: string;
  contentWorkspace: string;
  projectsAvailable: boolean;
  editorAvailable: boolean;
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
  onOpenEditor: (path?: string) => Promise<void>;
  onOpenBrowser: () => Promise<unknown>;
  onSelectTab: (id: string) => Promise<void>;
  onOpenSessionTerminal: (session: CLISession) => Promise<void>;
}

/**
 * Renders the home/welcome overview dashboard: storage recovery, guest OS install progress,
 * isolated runtime summary & start button, quick actions, and project/session overview cards.
 */
export function WorkbenchWelcome({
  status,
  running,
  busy,
  storageRecovery,
  setupProgress,
  setupProxy,
  nativeGuestLabel,
  macGuest,
  network,
  runtimeLabel,
  workspace,
  contentWorkspace,
  projectsAvailable,
  editorAvailable,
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
  onNewTerminalHere,
  onOpenEditor,
  onOpenBrowser,
  onSelectTab,
  onOpenSessionTerminal,
}: WorkbenchWelcomeProps) {
  const connectionError = useWorkbenchStore((state) => state.connectionError);
  const guestSystem = useWorkbenchStore((state) => state.guestSystem);
  const openingSession = useWorkbenchStore((state) => state.openingSession);
  const openSettings = useWorkbenchStore((state) => state.openSettings);
  const setGuestSystem = useWorkbenchStore((state) => state.setGuestSystem);
  const setSelectedProject = useWorkbenchStore((state) => state.setSelectedProject);

  const openProjectDialog = useOverlayStore((state) => state.openProjectDialog);
  const setDetails = useOverlayStore((state) => state.setDetails);
  const notify = useOverlayStore((state) => state.notify);

  const handleGuestSystemChange: Dispatch<SetStateAction<GuestSystemPickerChoice | undefined>> =
    useCallback(
      (next) => {
        const currentChoice = useWorkbenchStore.getState().guestSystem;
        setGuestSystem(typeof next === "function" ? next(currentChoice) : next);
      },
      [setGuestSystem],
    );

  const viewKey = storageRecovery
    ? "recovery"
    : setupProgress
      ? "setup"
      : running
        ? "ready"
        : "idle";

  const showInstallPicker =
    !busy && !running && !nativeGuestLabel && Boolean(status.local_vm_storage) && !isRemoteClient();

  const showStorageEntry =
    !running && !nativeGuestLabel && Boolean(status.local_vm_storage) && !isRemoteClient();

  const startButtonDisabled =
    busy ||
    Boolean(connectionError) ||
    (!running &&
      !setupProxy &&
      ((!nativeGuestLabel &&
        Boolean(status.local_vm_storage) &&
        !isRemoteClient() &&
        guestSystem === undefined) ||
        !validGuestChoice(guestSystem)));

  const statusDotColor =
    network.mode === "open"
      ? "bg-success"
      : network.mode === "checking"
        ? "bg-warning animate-pulse motion-reduce:animate-none"
        : "bg-inactive";

  const visibleSessions = cliSessions
    .filter((s) => !s.running && !displayTabs.some((t) => t.cli_session_id === s.id))
    .slice(0, 3);

  return (
    <m.div
      className="welcome absolute inset-0 flex flex-col items-center justify-start px-7 pt-[clamp(24px,5.5vh,52px)] pb-7 max-[720px]:p-[18px_16px] overflow-auto bg-paper"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ duration: 0.18, ease: MOTION_EASE }}
    >
      <AnimatedView
        viewKey={viewKey}
        variant="rise"
        className="welcome-content w-[min(100%,720px)] flex flex-col gap-3.5"
      >
        {storageRecovery ? (
          <div className="welcome-recovery-card border border-ds-card-border rounded-lg px-5 py-[18px] bg-ds-card grid gap-3">
            <div className="welcome-header flex items-center gap-3.5 text-left">
              <img
                className="welcome-logo block w-9 h-9 flex-none object-contain rounded-md"
                src={brandLogoOrFallback()}
                alt="Lady Box"
              />
              <div>
                <h1 className="text-[clamp(18px,2vw,22px)] font-semibold tracking-[-0.02em] m-0 text-strong [overflow-wrap:anywhere]">
                  环境存储需要恢复
                </h1>
                <p className="welcome-subtitle text-sm leading-[1.5] mt-[3px] mb-0 text-muted">
                  <SafetyMessage message={status.storage_recovery?.error} />
                </p>
              </div>
            </div>
            <button type="button" className={BTN_PRIMARY} onClick={() => openSettings("project")}>
              恢复环境存储
            </button>
          </div>
        ) : setupProgress ? (
          <div className="welcome-setup-card border border-ds-card-border rounded-lg px-5 py-[18px] bg-ds-card grid gap-3">
            <div className="welcome-header flex items-center gap-3.5 text-left">
              <img
                className="welcome-logo block w-9 h-9 flex-none object-contain rounded-md"
                src={brandLogoOrFallback()}
                alt="Lady Box"
              />
              <h1 className="text-[clamp(18px,2vw,22px)] font-semibold tracking-[-0.02em] m-0 text-strong [overflow-wrap:anywhere]">
                {status.job?.error ? "环境安装未完成" : "正在安装 Lady Box 环境"}
              </h1>
            </div>
            <SetupProgress
              job={{
                kind: status.job.kind,
                running: status.job.running,
                error: status.job.error,
                setup_progress: setupProgress,
              }}
              onDetails={() => setDetails(true)}
              onStop={() => void onStop()}
              onRetry={() =>
                void onStartEnvironment(
                  status.job?.kind === "guest-install"
                    ? { guest_system: setupProgress.system }
                    : {},
                )
              }
              disconnected={Boolean(connectionError)}
            />
          </div>
        ) : (
          <>
            <header className="welcome-header flex items-center gap-3.5 text-left">
              <img
                className="welcome-logo block w-9 h-9 flex-none object-contain rounded-md"
                src={brandLogoOrFallback()}
                alt="Lady Box"
              />
              <div className="welcome-title-group min-w-0 flex-1">
                <h1 className="text-[clamp(18px,2vw,22px)] font-semibold tracking-[-0.02em] m-0 text-strong [overflow-wrap:anywhere]">
                  {busy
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
                        : "先启动 Lady Box 环境"}
                </h1>
                {(busy || (running && (!status.ready || network.mode !== "open"))) && (
                  <p className="welcome-subtitle text-sm leading-[1.5] mt-[3px] mb-0 text-muted">
                    <SafetyMessage
                      message={
                        busy
                          ? status.job?.message
                          : !status.ready
                            ? status.environment_update_error ||
                              "浏览器连接尚未就绪，可恢复连接或继续使用终端。"
                            : `${network.label}`
                      }
                    />
                  </p>
                )}
              </div>
            </header>

            <div className="start-project-box text-left border border-ds-card-border rounded-lg bg-ds-card overflow-hidden">
              <div className="environment-summary flex items-center flex-wrap gap-3 px-5 py-4 text-left">
                <EnvironmentShield healthy={status.ready && network.mode === "open"} size={18} />
                <span className="environment-summary-text grid gap-0.5 flex-1 min-w-40">
                  <strong className="text-strong text-base font-[550]">Lady Box 隔离环境</strong>
                  {(running || nativeGuestLabel) && (
                    <small className="text-muted text-xs">
                      {running
                        ? [
                            runtimeLabel,
                            (status.safety?.exit_ip || status.location?.ip) &&
                              `${status.safety?.exit_ip || status.location?.ip}${status.location?.country ? ` (${status.location.country})` : ""}`,
                          ]
                            .filter(Boolean)
                            .join(" · ")
                        : nativeGuestLabel}
                    </small>
                  )}
                </span>
                <span className="environment-status-pill inline-flex items-center gap-1.5 px-2.5 py-1 rounded-pill bg-paper border border-ds-card-border text-muted text-xs">
                  <i
                    className={`status-dot ${network.mode} inline-block w-1.5 h-1.5 rounded-full flex-none ${statusDotColor}`}
                  />
                  {busy
                    ? runtimeLabel
                    : running
                      ? network.label
                      : setupProxy
                        ? "待配代理"
                        : "已停止"}
                </span>
                <button
                  type="button"
                  className={BTN_PRIMARY}
                  data-terminal-location="start"
                  disabled={startButtonDisabled}
                  onClick={(event) => {
                    if (!running && guestSystem?.activate) {
                      api("/environment/guest-systems/activate", {})
                        .then(() => native("reconnect"))
                        .catch((error: unknown) =>
                          notify(error instanceof Error ? error.message : String(error)),
                        );
                    } else if (!running && setupProxy) {
                      openSettings("network");
                    } else if (!running || !status.ready) {
                      void onStartEnvironment(
                        !running && guestSystem?.guest_system === "debian-13" && !guestSystem.clone
                          ? { guest_system: "debian-13" }
                          : !running && guestSystem
                            ? {
                                guest_system: guestSystem.guest_system,
                                media: guestSystem.media,
                                sha256: guestSystem.sha256,
                                clone_key: guestSystem.clone_key,
                                editor_terms: guestSystem.editor_terms,
                              }
                            : {},
                      );
                    } else if (!workspace && projectsAvailable) {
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
                    <Power size={14} />
                  ) : !status.ready ? (
                    <RefreshCw size={14} />
                  ) : !workspace && projectsAvailable ? (
                    <FolderOpen size={14} />
                  ) : (
                    <TerminalSquare size={14} />
                  )}
                  {busy
                    ? "正在处理…"
                    : !running
                      ? setupProxy
                        ? "配置网络与代理"
                        : guestSystem?.activate
                          ? "打开工作台"
                          : guestSystem?.pending
                            ? "继续安装"
                            : guestSystem && guestSystem.guest_system !== "debian-13"
                              ? "安装客户机"
                              : "启动 Lady Box 环境"
                      : !status.ready
                        ? "恢复浏览器"
                        : !workspace && projectsAvailable
                          ? "打开项目"
                          : "新建终端"}
                </button>
              </div>
              {showInstallPicker && (
                <GuestSystemPicker system={guestSystem} onChange={handleGuestSystemChange} />
              )}
              {showStorageEntry && (
                <div className="start-project-subbar px-5 pb-3.5">
                  <button
                    type="button"
                    className={`${BTN_TEXT} storage-entry m-0`}
                    disabled={busy}
                    onClick={() => openSettings("project")}
                  >
                    选择环境存储位置
                  </button>
                </div>
              )}
              {terminalMenuAt("start")}
            </div>

            {running && (
              <>
                <div className="welcome-shortcuts flex flex-wrap items-center gap-2">
                  {macGuest && <MacOSLogin disabled={!status.ready || busy} />}
                  <button
                    type="button"
                    className={SHORTCUT_BTN}
                    onClick={onNewTerminalHere}
                    data-terminal-location="shortcuts"
                    aria-haspopup="menu"
                    disabled={busy}
                  >
                    <TerminalSquare size={14} />
                    新建终端
                  </button>
                  <button
                    type="button"
                    className={SHORTCUT_BTN}
                    onClick={() => void onOpenEditor(contentWorkspace)}
                    disabled={!status.ready || busy || !editorAvailable}
                    title={
                      editorAvailable
                        ? undefined
                        : "当前环境尚未接通文件编辑器，可使用 PowerShell 管理隔离工作目录中的文件"
                    }
                  >
                    <FileCode2 size={14} />
                    浏览文件
                  </button>
                </div>
                {terminalMenuAt("shortcuts")}

                <div className="workbench-overview-grid grid grid-cols-2 max-[720px]:grid-cols-1 gap-3 min-w-0">
                  <section className="overview-card border border-ds-card-border rounded-lg bg-ds-card px-4 py-3.5 flex flex-col gap-2 min-w-0 overflow-hidden">
                    <div className="overview-card-head flex items-center justify-between gap-2">
                      <strong className="text-xs font-semibold text-muted">已连接项目</strong>
                      {projectsAvailable && (
                        <button
                          type="button"
                          className={BTN_TEXT}
                          disabled={busy}
                          onClick={() => openProjectDialog("")}
                        >
                          <Plus size={12} />
                          添加
                        </button>
                      )}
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
                              className="overview-row flex items-center gap-0.5 rounded-sm min-w-0 overflow-hidden hover:bg-[color-mix(in_srgb,var(--ink)_5%,transparent)]"
                            >
                              <button
                                type="button"
                                className="overview-row-main flex-1 min-w-0 overflow-hidden min-h-7 h-7 px-2 border-0 rounded-sm bg-transparent inline-flex items-center justify-start gap-[7px] text-sm text-ink cursor-[var(--control-cursor,default)] hover:enabled:bg-transparent disabled:opacity-45"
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
                              {editorAvailable && (
                                <button
                                  type="button"
                                  className={`${BTN_ICON} shrink-0`}
                                  title={`打开 ${name} 编辑器`}
                                  disabled={!status.ready || busy}
                                  onClick={() => void onOpenEditor(path)}
                                >
                                  <ExternalLink size={12} />
                                </button>
                              )}
                            </li>
                          );
                        })}
                      </ul>
                    ) : (
                      <p className="overview-empty my-1 text-xs text-muted leading-[1.5]">
                        暂无项目
                      </p>
                    )}
                  </section>

                  <section className="overview-card border border-ds-card-border rounded-lg bg-ds-card px-4 py-3.5 flex flex-col gap-2 min-w-0 overflow-hidden">
                    <div className="overview-card-head flex items-center justify-between gap-2">
                      <strong className="text-xs font-semibold text-muted">活跃终端与会话</strong>
                      {browserTabs.length > 0 && (
                        <button
                          type="button"
                          className={BTN_TEXT}
                          onClick={() => void onOpenBrowser()}
                        >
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
                              className="overview-row flex items-center gap-0.5 rounded-sm min-w-0 overflow-hidden hover:bg-[color-mix(in_srgb,var(--ink)_5%,transparent)]"
                            >
                              <button
                                type="button"
                                className="overview-row-main flex-1 min-w-0 overflow-hidden min-h-7 h-7 px-2 border-0 rounded-sm bg-transparent inline-flex items-center justify-start gap-[7px] text-sm text-ink cursor-[var(--control-cursor,default)] hover:enabled:bg-transparent disabled:opacity-45"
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
                            className="overview-row flex items-center gap-0.5 rounded-sm min-w-0 overflow-hidden hover:bg-[color-mix(in_srgb,var(--ink)_5%,transparent)]"
                          >
                            <button
                              type="button"
                              className="overview-row-main flex-1 min-w-0 overflow-hidden min-h-7 h-7 px-2 border-0 rounded-sm bg-transparent inline-flex items-center justify-start gap-[7px] text-sm text-ink cursor-[var(--control-cursor,default)] hover:enabled:bg-transparent disabled:opacity-45"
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
              </>
            )}
          </>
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

function brandLogoOrFallback(): string {
  return logo;
}
