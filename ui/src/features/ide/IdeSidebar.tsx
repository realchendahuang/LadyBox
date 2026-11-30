import {
  ChevronDown,
  ChevronRight,
  Folder,
  FolderMinus,
  FolderOpen,
  LoaderCircle,
  MessageSquarePlus,
  MoreHorizontal,
  PencilLine,
  Plus,
  RefreshCw,
  Settings,
  SquareTerminal,
  UsersRound,
} from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import type { ClaudeAccountProfile, ClaudeExitNode } from "../../claude-accounts";
import { VirtiofsUpgradeCard } from "../../components/VirtiofsUpgradeCard";
import { isKeyboardModality } from "../../focus-modality";
import { BTN_ICON } from "../../panel-ui";
import { shortcut } from "../../platform";
import { useIdeStore } from "../../stores/ide";
import { projectName } from "../../workspace-state";
import { ProviderIconBadge } from "../providers/providerIcons";
import type { ClaudeProviderRecord, ProviderActiveMode } from "../providers/types";
import type { IdeProjectSessions, IdeStatus } from "./useIdeWorkspace";

const SESSION_PREVIEW_LIMIT = 6;

function getEnabledMenuItems(container: HTMLElement | null): HTMLElement[] {
  if (!container) return [];
  return Array.from(
    container.querySelectorAll<HTMLElement>(
      '[role="menuitem"]:not(:disabled):not([aria-disabled="true"])',
    ),
  );
}

function handleMenuArrowNavigation(
  event: ReactKeyboardEvent<HTMLDivElement>,
  container: HTMLElement | null,
  onClose: () => void,
): void {
  const items = getEnabledMenuItems(container);
  if (!items.length) return;
  const currentIndex = items.indexOf(document.activeElement as HTMLElement);
  if (event.key === "ArrowDown") {
    event.preventDefault();
    items[(currentIndex + 1 + items.length) % items.length]?.focus();
  } else if (event.key === "ArrowUp") {
    event.preventDefault();
    items[(currentIndex - 1 + items.length) % items.length]?.focus();
  } else if (event.key === "Home") {
    event.preventDefault();
    items[0]?.focus();
  } else if (event.key === "End") {
    event.preventDefault();
    items.at(-1)?.focus();
  } else if (event.key === "Tab") {
    onClose();
  }
}

function formatRelativeTime(timestampSeconds: number): string {
  if (!Number.isFinite(timestampSeconds) || timestampSeconds <= 0) return "";
  const ms = timestampSeconds > 1_000_000_000_000 ? timestampSeconds : timestampSeconds * 1000;
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return "刚刚";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} 天前`;
  return new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric" }).format(ms);
}

function accountGuestId(account: ClaudeAccountProfile): string {
  if (account.source === "default") return "default";
  return account.profile_id || account.id;
}

function resolveExitNodeLabel(boundRaw: string, exitNodes: readonly ClaudeExitNode[]): string {
  const matched = exitNodes.find((node) => node.id === boundRaw || node.name === boundRaw);
  if (matched) return matched.name;
  if (/^[0-9a-f]{24,}$/i.test(boundRaw)) return "已绑定节点（当前订阅未找到）";
  return boundRaw;
}

export interface IdeSidebarProps {
  projects: readonly IdeProjectSessions[];
  activeProject: string;
  activeSessionId: string;
  ideStatus: IdeStatus | undefined;
  accounts: readonly ClaudeAccountProfile[];
  exitNodes?: readonly ClaudeExitNode[];
  accountSignedIn?: boolean;
  providers?: readonly ClaudeProviderRecord[];
  activeMode?: ProviderActiveMode;
  activeProviderId?: string;
  activeProviderName?: string;
  activeProviderModel?: string;
  providerSwitching?: boolean;
  sessionsLoading?: boolean;
  sessionsError?: string;
  running?: boolean;
  busy?: boolean;
  projectMountModes?: Readonly<Record<string, string>>;
  virtiofsUpgradeAvailable?: boolean;
  onRestartEnvironment?: () => Promise<void> | void;
  onNewConversation: (project?: string) => void;
  onSelectProject: (project: string) => void;
  onSelectSession: (project: string, sessionId: string) => void;
  onRefreshSessions: () => void;
  onOpenProject: () => void;
  onCreateProject?: () => void;
  onManageProject?: (project: string, action?: "edit" | "remove") => void;
  onSwitchAccount: (accountId: string) => void;
  onActivateProvider?: (providerId: string) => void;
  onRefreshProviders?: () => void;
  onManageAccounts: () => void;
  onManageProviders?: () => void;
  onOpenProjectTerminal?: (project: string) => void;
  onOpenSettings: () => void;
}

export function IdeSidebar({
  projects,
  activeProject,
  activeSessionId,
  ideStatus,
  accounts,
  exitNodes = [],
  accountSignedIn,
  providers = [],
  activeMode,
  activeProviderId = "",
  activeProviderName = "",
  activeProviderModel = "",
  providerSwitching = false,
  sessionsLoading = false,
  sessionsError = "",
  running = true,
  busy = false,
  virtiofsUpgradeAvailable = false,
  onRestartEnvironment,
  onNewConversation,
  onSelectProject,
  onSelectSession,
  onRefreshSessions,
  onOpenProject,
  onCreateProject,
  onManageProject,
  onSwitchAccount,
  onActivateProvider,
  onRefreshProviders,
  onManageAccounts,
  onManageProviders,
  onOpenProjectTerminal,
  onOpenSettings,
}: IdeSidebarProps) {
  const collapsedProjects = useIdeStore((state) => state.collapsedProjects);
  const toggleProjectCollapsed = useIdeStore((state) => state.toggleProjectCollapsed);
  const [expandedAll, setExpandedAll] = useState<Record<string, boolean>>({});
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const [projectMenu, setProjectMenu] = useState<{
    workspace: string;
    name: string;
    x: number;
    y: number;
  } | null>(null);
  const accountMenuId = useId();
  const accountTriggerRef = useRef<HTMLButtonElement | null>(null);
  const accountMenuRef = useRef<HTMLDivElement | null>(null);
  const projectMenuRef = useRef<HTMLDivElement | null>(null);
  const hasDefaultAccountEntry = accounts.some((item) => item.source === "default");

  useEffect(() => {
    if (!accountMenuOpen && !projectMenu) return undefined;
    const frameId = requestAnimationFrame(() => {
      if (accountMenuOpen) {
        if (isKeyboardModality()) {
          (getEnabledMenuItems(accountMenuRef.current)[0] ?? accountMenuRef.current)?.focus();
        } else {
          accountMenuRef.current?.focus();
        }
      } else if (projectMenu) {
        if (isKeyboardModality()) {
          (getEnabledMenuItems(projectMenuRef.current)[0] ?? projectMenuRef.current)?.focus();
        } else {
          projectMenuRef.current?.focus();
        }
      }
    });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        const restoreAccount = accountMenuOpen;
        setAccountMenuOpen(false);
        setProjectMenu(null);
        if (restoreAccount) accountTriggerRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      cancelAnimationFrame(frameId);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [accountMenuOpen, projectMenu]);

  const openProjectContextMenu = (
    workspace: string,
    name: string,
    clientX: number,
    clientY: number,
  ) => {
    setAccountMenuOpen(false);
    const maxX = Math.max(8, (typeof window !== "undefined" ? window.innerWidth : 1024) - 176);
    const maxY = Math.max(8, (typeof window !== "undefined" ? window.innerHeight : 768) - 136);
    setProjectMenu({
      workspace,
      name,
      x: Math.max(8, Math.min(clientX, maxX)),
      y: Math.max(8, Math.min(clientY, maxY)),
    });
  };

  const activeAccountId = ideStatus?.active_account_id || "default";
  const activeAccount = accounts.find((item) => accountGuestId(item) === activeAccountId);
  const officialAccountSignedIn =
    accountSignedIn ?? accounts.some((item) => item.status !== "signed_out");
  const defaultAccountLabel = officialAccountSignedIn ? "默认账号" : "默认账号（未登录）";
  const activeAccountLabel = activeAccount
    ? activeAccount.label || activeAccount.email
    : activeAccountId === "default"
      ? defaultAccountLabel
      : "Claude 账号";

  const isProviderMode = activeMode === "provider";
  const activeProvider = isProviderMode
    ? (providers.find((item) => item.id === activeProviderId) ?? null)
    : null;
  const resolvedProviderName = activeProvider?.name || activeProviderName;
  const resolvedProviderModel = activeProvider?.default_model || activeProviderModel;

  return (
    <aside
      className="ide-sidebar w-[248px] flex-none flex flex-col bg-transparent select-none px-2.5"
      aria-label="Claude 项目与对话"
    >
      <div className="pt-0.5 pb-2.5 flex-none">
        <button
          type="button"
          className="claude-spring-press w-full h-8 flex items-center justify-between gap-2 px-2.5 rounded-md border border-ds-card-border bg-paper dark:bg-chrome text-strong text-sm font-medium hover:enabled:bg-hover disabled:opacity-45 disabled:cursor-default cursor-[var(--control-cursor,pointer)]"
          disabled={busy || !activeProject}
          onClick={() => onNewConversation()}
          title={activeProject ? shortcut("新建对话 ⌘N") : "请先添加工作项目"}
        >
          <span className="flex items-center gap-2 min-w-0">
            <MessageSquarePlus
              size={15}
              strokeWidth={1.5}
              className="flex-none text-accent"
              aria-hidden="true"
            />
            <span className="truncate">新建对话</span>
          </span>
          <kbd className="text-2xs text-subtle font-mono tabular-nums font-normal shrink-0">
            {shortcut("⌘N").split(" ").at(-1)}
          </kbd>
        </button>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto overflow-x-clip pb-3 [scrollbar-width:thin]">
        <div className="flex items-center justify-between h-6 pl-2 pr-0.5 text-xs font-medium text-muted">
          <span>项目</span>
          <span className="flex items-center gap-0.5">
            <button
              type="button"
              className={`${BTN_ICON} w-[22px] h-[22px] min-h-[22px] text-muted`}
              onClick={onRefreshSessions}
              disabled={sessionsLoading}
              aria-label="刷新对话列表"
              title="刷新对话列表"
            >
              <RefreshCw
                size={12}
                strokeWidth={1.65}
                className={sessionsLoading ? "spin" : ""}
                aria-hidden="true"
              />
            </button>
            <button
              type="button"
              className={`${BTN_ICON} w-[22px] h-[22px] min-h-[22px] text-muted`}
              onClick={onCreateProject ?? onOpenProject}
              disabled={busy}
              aria-label="添加项目"
              title="添加本机项目"
            >
              <Plus size={13} strokeWidth={1.65} aria-hidden="true" />
            </button>
          </span>
        </div>

        {sessionsError && (
          <p
            role="alert"
            className="mx-1 mt-1 mb-2 px-2.5 py-2 rounded-sm bg-paper border border-ds-card-border text-xs text-muted leading-snug"
          >
            {sessionsError}
          </p>
        )}

        <div className="mt-1 space-y-0.5">
          {projects.map((proj) => {
            const isActiveProject = proj.workspace === activeProject;
            const collapsed = Boolean(collapsedProjects[proj.workspace]);
            const showAll = Boolean(expandedAll[proj.workspace]);
            const visibleSessions = showAll
              ? proj.sessions
              : proj.sessions.slice(0, SESSION_PREVIEW_LIMIT);
            const displayName = proj.name || projectName(proj.workspace);

            return (
              <section key={proj.workspace} aria-label={`项目 ${displayName}`}>
                <div
                  className={`group flex items-center rounded-md hover:bg-hover ${
                    isActiveProject
                      ? "ide-sidebar-selected bg-selected/70 text-strong font-medium"
                      : "text-ink"
                  }`}
                >
                  <button
                    type="button"
                    className="w-5 h-sidebar-row flex items-center justify-center text-muted bg-transparent border-0 p-0"
                    aria-label={collapsed ? `展开 ${displayName}` : `收起 ${displayName}`}
                    aria-expanded={!collapsed}
                    onClick={() => toggleProjectCollapsed(proj.workspace)}
                  >
                    {collapsed ? (
                      <ChevronRight size={13} strokeWidth={1.65} aria-hidden="true" />
                    ) : (
                      <ChevronDown size={13} strokeWidth={1.65} aria-hidden="true" />
                    )}
                  </button>
                  <button
                    type="button"
                    className="flex-1 min-w-0 min-h-sidebar-row h-sidebar-row flex items-center gap-1.5 pr-1 text-left bg-transparent border-0 text-sm text-inherit"
                    title={proj.workspace}
                    onClick={() => onSelectProject(proj.workspace)}
                    onContextMenu={(event) => {
                      event.preventDefault();
                      openProjectContextMenu(
                        proj.workspace,
                        displayName,
                        event.clientX,
                        event.clientY,
                      );
                    }}
                  >
                    {!collapsed ? (
                      <FolderOpen
                        size={14}
                        strokeWidth={1.65}
                        className="flex-none text-muted"
                        aria-hidden="true"
                      />
                    ) : (
                      <Folder
                        size={14}
                        strokeWidth={1.65}
                        className="flex-none text-muted"
                        aria-hidden="true"
                      />
                    )}
                    <span className="truncate">{displayName}</span>
                  </button>
                  {onOpenProjectTerminal && (
                    <button
                      type="button"
                      className={`${BTN_ICON} w-[22px] h-[22px] min-h-[22px] text-muted opacity-0 group-hover:opacity-100 focus-visible:opacity-100`}
                      aria-label={`在 ${displayName} 打开终端`}
                      title="打开工作区内置终端"
                      onClick={() => onOpenProjectTerminal(proj.workspace)}
                    >
                      <SquareTerminal size={12.5} strokeWidth={1.65} aria-hidden="true" />
                    </button>
                  )}
                  <button
                    type="button"
                    className={`${BTN_ICON} w-[22px] h-[22px] min-h-[22px] text-muted opacity-0 group-hover:opacity-100 focus-visible:opacity-100`}
                    aria-label={`在 ${displayName} 新建对话`}
                    title="在此项目新建对话"
                    onClick={() => onNewConversation(proj.workspace)}
                  >
                    <Plus size={13} strokeWidth={1.65} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className={`${BTN_ICON} w-[22px] h-[22px] min-h-[22px] mr-0.5 text-muted opacity-0 group-hover:opacity-100 focus-visible:opacity-100 ${
                      projectMenu?.workspace === proj.workspace
                        ? "opacity-100 bg-hover text-strong"
                        : ""
                    }`}
                    aria-label={`管理项目 ${displayName}`}
                    title="更多操作（编辑或移除项目）"
                    aria-haspopup="menu"
                    aria-expanded={projectMenu?.workspace === proj.workspace}
                    onClick={(event) => {
                      event.stopPropagation();
                      const rect = event.currentTarget.getBoundingClientRect();
                      openProjectContextMenu(
                        proj.workspace,
                        displayName,
                        rect.right - 160,
                        rect.bottom + 4,
                      );
                    }}
                  >
                    <MoreHorizontal size={13} strokeWidth={1.65} aria-hidden="true" />
                  </button>
                </div>

                {!collapsed && visibleSessions.length === 0 && (
                  <div className="pl-7 pr-2 py-1 text-xs text-subtle">暂无历史对话</div>
                )}

                {!collapsed && visibleSessions.length > 0 && (
                  <div className="pl-5 pr-0.5 py-0.5 space-y-px">
                    {visibleSessions.map((sess) => {
                      const isCurrent = isActiveProject && activeSessionId === sess.id;
                      const relTime = formatRelativeTime(sess.updated_at);
                      return (
                        <button
                          key={sess.id}
                          type="button"
                          aria-current={isCurrent ? "page" : undefined}
                          className={`w-full flex items-center gap-2 min-h-[28px] px-2 py-1 rounded-md border-0 text-left text-xs transition-colors duration-[60ms] ${
                            isCurrent
                              ? "ide-sidebar-selected bg-selected text-strong font-medium"
                              : "bg-transparent text-ink hover:bg-hover"
                          }`}
                          onClick={() => onSelectSession(proj.workspace, sess.id)}
                          title={sess.title}
                        >
                          <span className="flex-1 min-w-0 truncate">{sess.title}</span>
                          {sess.active && (
                            <span
                              className="w-1.5 h-1.5 rounded-full bg-success claude-thinking-pulse flex-none"
                              role="status"
                              aria-label="运行中"
                              title="对话活跃中"
                            />
                          )}
                          {!sess.active && sess.running && (
                            <span
                              className="w-1.5 h-1.5 rounded-full bg-accent flex-none"
                              role="status"
                              aria-label="后台运行中"
                              title="后台运行中"
                            />
                          )}
                          {relTime && (
                            <span className="text-xs text-subtle flex-none tabular-nums">
                              {relTime}
                            </span>
                          )}
                        </button>
                      );
                    })}
                    {proj.sessions.length > SESSION_PREVIEW_LIMIT && (
                      <button
                        type="button"
                        className="w-full text-left px-2 py-1 text-xs text-muted hover:text-strong bg-transparent border-0 rounded-xs"
                        onClick={() =>
                          setExpandedAll((prev) => ({
                            ...prev,
                            [proj.workspace]: !showAll,
                          }))
                        }
                      >
                        {showAll ? "收起对话" : `查看全部（${proj.sessions.length}）`}
                      </button>
                    )}
                  </div>
                )}
              </section>
            );
          })}

          {projects.length === 0 && (
            <button
              type="button"
              className="claude-spring-press w-full mt-1.5 px-3 py-2.5 rounded-lg border border-dashed border-[var(--claude-border-strong)] bg-paper/75 dark:bg-chrome/55 hover:bg-paper dark:hover:bg-chrome hover:border-accent/55 text-left grid gap-1 cursor-[var(--control-cursor,default)] disabled:opacity-50"
              disabled={busy}
              onClick={onCreateProject ?? onOpenProject}
            >
              <span className="flex items-center gap-1.5 text-xs font-medium text-strong">
                <FolderOpen
                  size={13}
                  strokeWidth={1.65}
                  className="text-accent flex-none"
                  aria-hidden="true"
                />
                <span>添加第一个项目</span>
              </span>
            </button>
          )}
        </div>

        {running && !busy && virtiofsUpgradeAvailable && (
          <VirtiofsUpgradeCard busy={busy} onRestart={onRestartEnvironment} />
        )}
      </div>

      {projectMenu && (
        <>
          <div
            className="fixed inset-0 z-[39] bg-transparent"
            aria-hidden="true"
            onPointerDown={(event) => {
              event.stopPropagation();
              setProjectMenu(null);
            }}
          />
          <div
            ref={projectMenuRef}
            tabIndex={-1}
            className="fixed z-40 w-44 p-1 rounded-lg bg-paper dark:bg-chrome border border-[var(--claude-border-strong)] shadow-popover space-y-0.5 focus:outline-none"
            style={{ left: projectMenu.x, top: projectMenu.y }}
            role="menu"
            aria-label={`项目 ${projectMenu.name} 操作菜单`}
            onKeyDown={(event) =>
              handleMenuArrowNavigation(event, projectMenuRef.current, () => setProjectMenu(null))
            }
          >
            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-sm text-xs text-left whitespace-nowrap text-ink hover:bg-hover focus-visible:bg-hover focus-visible:outline-none bg-transparent border-0 cursor-[var(--control-cursor,pointer)]"
              onClick={() => {
                const target = projectMenu.workspace;
                setProjectMenu(null);
                onNewConversation(target);
              }}
            >
              <MessageSquarePlus size={13} strokeWidth={1.65} aria-hidden="true" />
              <span>新建对话</span>
            </button>
            {onOpenProjectTerminal && (
              <button
                type="button"
                role="menuitem"
                tabIndex={-1}
                className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-sm text-xs text-left whitespace-nowrap text-ink hover:bg-hover focus-visible:bg-hover focus-visible:outline-none bg-transparent border-0 cursor-[var(--control-cursor,pointer)]"
                onClick={() => {
                  const target = projectMenu.workspace;
                  setProjectMenu(null);
                  onOpenProjectTerminal(target);
                }}
              >
                <SquareTerminal size={13} strokeWidth={1.65} aria-hidden="true" />
                <span>打开内置终端</span>
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-sm text-xs text-left whitespace-nowrap text-ink hover:bg-hover focus-visible:bg-hover focus-visible:outline-none bg-transparent border-0 cursor-[var(--control-cursor,pointer)]"
              onClick={() => {
                const target = projectMenu.workspace;
                setProjectMenu(null);
                if (onManageProject) onManageProject(target, "edit");
                else onOpenProject();
              }}
            >
              <PencilLine size={13} strokeWidth={1.65} aria-hidden="true" />
              <span>编辑项目…</span>
            </button>
            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-sm text-xs text-left whitespace-nowrap text-ink hover:bg-hover focus-visible:bg-hover focus-visible:outline-none hover:text-danger bg-transparent border-0 cursor-[var(--control-cursor,pointer)]"
              onClick={() => {
                const target = projectMenu.workspace;
                setProjectMenu(null);
                if (onManageProject) onManageProject(target, "remove");
                else onOpenProject();
              }}
            >
              <FolderMinus size={13} strokeWidth={1.65} aria-hidden="true" />
              <span>移除项目…</span>
            </button>
          </div>
        </>
      )}

      <div className="pt-2 pb-2.5 border-t border-ds-hairline/70 space-y-0.5 relative flex-none">
        {accountMenuOpen && (
          <>
            <div
              className="fixed inset-0 z-[39] bg-transparent"
              aria-hidden="true"
              onPointerDown={(event) => {
                event.stopPropagation();
                setAccountMenuOpen(false);
              }}
            />
            <div
              ref={accountMenuRef}
              id={accountMenuId}
              tabIndex={-1}
              className="absolute bottom-full left-0 right-0 mb-1.5 p-1 rounded-md bg-paper dark:bg-chrome border border-ds-card-border shadow-popover z-40 max-h-[min(360px,55vh)] overflow-y-auto space-y-0.5 focus:outline-none"
              role="menu"
              aria-label="切换 Claude 账号与模型供应商"
              onKeyDown={(event) =>
                handleMenuArrowNavigation(event, accountMenuRef.current, () =>
                  setAccountMenuOpen(false),
                )
              }
            >
              <div className="px-2.5 pt-1 pb-0.5 text-[11px] font-medium text-subtle">
                Claude 官方订阅
              </div>
              {!hasDefaultAccountEntry && (
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  className={`w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-sm text-xs border-0 text-left cursor-[var(--control-cursor,pointer)] focus-visible:outline-none ${
                    !isProviderMode && activeAccountId === "default"
                      ? "bg-selected text-strong font-medium"
                      : "bg-transparent text-ink hover:bg-hover focus-visible:bg-hover"
                  }`}
                  onClick={() => {
                    setAccountMenuOpen(false);
                    onSwitchAccount("default");
                  }}
                >
                  <span className="truncate">{defaultAccountLabel}</span>
                  {!isProviderMode && activeAccountId === "default" && (
                    <span className="text-strong font-medium shrink-0">当前</span>
                  )}
                </button>
              )}
              {accounts.map((acc) => {
                const targetGuestId = accountGuestId(acc);
                const selected = !isProviderMode && activeAccountId === targetGuestId;
                const boundExitLabel = acc.bound_exit_node
                  ? resolveExitNodeLabel(acc.bound_exit_node, exitNodes)
                  : "";
                return (
                  <button
                    key={acc.id}
                    type="button"
                    role="menuitem"
                    tabIndex={-1}
                    className={`w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-sm text-xs border-0 text-left cursor-[var(--control-cursor,pointer)] focus-visible:outline-none ${
                      selected
                        ? "bg-selected text-strong font-medium"
                        : "bg-transparent text-ink hover:bg-hover focus-visible:bg-hover"
                    }`}
                    onClick={() => {
                      setAccountMenuOpen(false);
                      onSwitchAccount(acc.source === "default" ? "default" : acc.id);
                    }}
                  >
                    <span className="min-w-0 flex-1 flex flex-col">
                      <span className="truncate">{acc.label || acc.email || "默认账号"}</span>
                      {boundExitLabel && (
                        <span className="truncate text-xs text-muted" title={boundExitLabel}>
                          绑定节点：{boundExitLabel}
                        </span>
                      )}
                    </span>
                    {selected && <span className="text-strong font-medium flex-none">当前</span>}
                  </button>
                );
              })}

              <div className="my-1 border-t border-ds-hairline" />

              <div className="px-2.5 pt-1 pb-0.5 text-[11px] font-medium text-subtle">
                自定义供应商
              </div>
              {providers.length === 0 ? (
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  title="配置自定义供应商"
                  className="w-full flex items-center gap-1.5 px-2.5 py-1.5 rounded-sm text-xs text-left whitespace-nowrap text-link hover:bg-hover focus-visible:bg-hover focus-visible:outline-none bg-transparent border-0 cursor-[var(--control-cursor,pointer)]"
                  onClick={() => {
                    setAccountMenuOpen(false);
                    if (onManageProviders) onManageProviders();
                    else onOpenSettings();
                  }}
                >
                  <Plus size={12} strokeWidth={1.85} className="shrink-0" aria-hidden="true" />
                  <span>添加自定义供应商</span>
                </button>
              ) : (
                providers.map((provider) => {
                  const selected = isProviderMode && activeProviderId === provider.id;
                  return (
                    <button
                      key={provider.id}
                      type="button"
                      role="menuitem"
                      tabIndex={-1}
                      disabled={providerSwitching}
                      className={`w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-sm text-xs border-0 text-left cursor-[var(--control-cursor,pointer)] focus-visible:outline-none disabled:opacity-50 ${
                        selected
                          ? "bg-selected text-strong font-medium"
                          : "bg-transparent text-ink hover:bg-hover focus-visible:bg-hover"
                      }`}
                      onClick={() => {
                        setAccountMenuOpen(false);
                        onActivateProvider?.(provider.id);
                      }}
                    >
                      <ProviderIconBadge
                        iconKey={provider.icon_key}
                        presetId={provider.preset_id}
                        name={provider.name}
                        baseUrl={provider.base_url}
                        boxSize="xs"
                        active={selected}
                      />
                      <span className="min-w-0 flex-1 flex flex-col">
                        <span className="truncate">{provider.name}</span>
                        {provider.default_model && (
                          <span className="truncate text-[11px] font-mono text-muted">
                            {provider.default_model}
                          </span>
                        )}
                      </span>
                      {selected && (
                        <span className="text-[color-mix(in_srgb,var(--success)_52%,var(--ink))] font-medium flex-none">
                          当前
                        </span>
                      )}
                    </button>
                  );
                })
              )}

              <div className="my-1 border-t border-ds-hairline" />

              {onManageProviders && (
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  className="w-full px-2.5 py-1.5 rounded-sm text-xs text-left whitespace-nowrap text-muted hover:text-strong hover:bg-hover focus-visible:bg-hover focus-visible:outline-none bg-transparent border-0 cursor-[var(--control-cursor,pointer)]"
                  onClick={() => {
                    setAccountMenuOpen(false);
                    onManageProviders();
                  }}
                >
                  管理供应商…
                </button>
              )}
              <button
                type="button"
                role="menuitem"
                tabIndex={-1}
                className="w-full px-2.5 py-1.5 rounded-sm text-xs text-left whitespace-nowrap text-muted hover:text-strong hover:bg-hover focus-visible:bg-hover focus-visible:outline-none bg-transparent border-0 cursor-[var(--control-cursor,pointer)]"
                onClick={() => {
                  setAccountMenuOpen(false);
                  onManageAccounts();
                }}
              >
                管理 Claude 账号…
              </button>
            </div>
          </>
        )}

        <button
          ref={accountTriggerRef}
          type="button"
          className="w-full flex items-center min-h-control-sm h-control-sm px-2 gap-2 border-0 rounded-md bg-transparent text-xs text-ink transition-colors duration-[60ms] hover:bg-hover cursor-[var(--control-cursor,pointer)]"
          onClick={() => {
            setProjectMenu(null);
            setAccountMenuOpen((open) => {
              const next = !open;
              if (next) onRefreshProviders?.();
              return next;
            });
          }}
          aria-haspopup="menu"
          aria-expanded={accountMenuOpen}
          aria-controls={accountMenuOpen ? accountMenuId : undefined}
          title={
            isProviderMode && resolvedProviderName
              ? `当前供应商：${resolvedProviderName}${resolvedProviderModel ? ` · ${resolvedProviderModel}` : ""}`
              : `当前账号：${activeAccountLabel}`
          }
        >
          {providerSwitching ? (
            <LoaderCircle
              size={14}
              strokeWidth={1.65}
              className="text-muted flex-none spin"
              aria-hidden="true"
            />
          ) : isProviderMode && resolvedProviderName ? (
            <ProviderIconBadge
              iconKey={activeProvider?.icon_key}
              presetId={activeProvider?.preset_id}
              name={resolvedProviderName}
              baseUrl={activeProvider?.base_url}
              boxSize="xs"
              active
            />
          ) : (
            <UsersRound
              size={14}
              strokeWidth={1.65}
              className="text-muted flex-none"
              aria-hidden="true"
            />
          )}
          <span className="truncate flex-1 text-left">
            {isProviderMode && resolvedProviderName ? resolvedProviderName : activeAccountLabel}
          </span>
          {isProviderMode && resolvedProviderName && (
            <span className="w-1.5 h-1.5 rounded-full bg-success flex-none" aria-hidden="true" />
          )}
        </button>

        <button
          type="button"
          className="w-full flex items-center justify-between min-h-control-sm h-control-sm px-2 gap-2 border-0 rounded-md bg-transparent text-xs text-ink transition-colors duration-[60ms] hover:bg-hover cursor-[var(--control-cursor,pointer)]"
          onClick={onOpenSettings}
          aria-label="设置"
          title={shortcut("设置 ⌘,")}
        >
          <span className="flex items-center gap-2 min-w-0">
            <Settings
              size={14}
              strokeWidth={1.65}
              className="text-muted flex-none"
              aria-hidden="true"
            />
            <span className="truncate">设置</span>
          </span>
          <kbd className="text-2xs text-subtle font-mono tabular-nums font-normal shrink-0">
            {shortcut("⌘,").split(" ").at(-1)}
          </kbd>
        </button>
      </div>
    </aside>
  );
}
