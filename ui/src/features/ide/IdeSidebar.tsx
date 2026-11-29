import {
  ChevronDown,
  ChevronRight,
  Folder,
  FolderOpen,
  MessageSquarePlus,
  Plus,
  RefreshCw,
  Settings,
  SquareTerminal,
  UsersRound,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ClaudeAccountProfile } from "../../claude-accounts";
import { BTN_ICON } from "../../panel-ui";
import { shortcut } from "../../platform";
import { useIdeStore } from "../../stores/ide";
import { projectName } from "../../workspace-state";
import type { IdeProjectSessions, IdeStatus } from "./useIdeWorkspace";

const SESSION_PREVIEW_LIMIT = 6;

function formatRelativeTime(timestampSeconds: number): string {
  if (!Number.isFinite(timestampSeconds) || timestampSeconds <= 0) return "";
  const ms = timestampSeconds > 1_000_000_000_000 ? timestampSeconds : timestampSeconds * 1000;
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return "刚刚";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d`;
  return new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric" }).format(ms);
}

export interface IdeSidebarProps {
  projects: readonly IdeProjectSessions[];
  activeProject: string;
  activeSessionId: string;
  ideStatus: IdeStatus | undefined;
  accounts: readonly ClaudeAccountProfile[];
  sessionsLoading?: boolean;
  sessionsError?: string;
  busy?: boolean;
  onNewConversation: (project?: string) => void;
  onSelectProject: (project: string) => void;
  onSelectSession: (project: string, sessionId: string) => void;
  onRefreshSessions: () => void;
  onOpenProject: () => void;
  onSwitchAccount: (accountId: string) => void;
  onManageAccounts: () => void;
  onSwitchToClassic: () => void;
  onOpenSettings: () => void;
}

export function IdeSidebar({
  projects,
  activeProject,
  activeSessionId,
  ideStatus,
  accounts,
  sessionsLoading = false,
  sessionsError = "",
  busy = false,
  onNewConversation,
  onSelectProject,
  onSelectSession,
  onRefreshSessions,
  onOpenProject,
  onSwitchAccount,
  onManageAccounts,
  onSwitchToClassic,
  onOpenSettings,
}: IdeSidebarProps) {
  const collapsedProjects = useIdeStore((state) => state.collapsedProjects);
  const toggleProjectCollapsed = useIdeStore((state) => state.toggleProjectCollapsed);
  const [expandedAll, setExpandedAll] = useState<Record<string, boolean>>({});
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const accountMenuContainerRef = useRef<HTMLDivElement | null>(null);
  const hasDefaultAccountEntry = accounts.some((item) => item.source === "default");

  useEffect(() => {
    if (!accountMenuOpen) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setAccountMenuOpen(false);
    };
    const onPointerDown = (event: MouseEvent) => {
      if (
        accountMenuContainerRef.current &&
        !accountMenuContainerRef.current.contains(event.target as Node)
      ) {
        setAccountMenuOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    document.addEventListener("mousedown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("mousedown", onPointerDown);
    };
  }, [accountMenuOpen]);

  const activeAccountId = ideStatus?.active_account_id || "default";
  const activeAccount = accounts.find((item) =>
    activeAccountId === "default" ? item.source === "default" : item.id === activeAccountId,
  );
  const activeAccountLabel = activeAccount
    ? activeAccount.label || activeAccount.email
    : activeAccountId === "default"
      ? "默认账号"
      : "Claude 账号";

  return (
    <aside
      className="ide-sidebar w-[248px] flex-none flex flex-col bg-transparent select-none px-2.5"
      aria-label="Claude 项目与对话"
    >
      <div className="pt-0.5 pb-2.5 flex-none">
        <button
          type="button"
          className="claude-spring-press w-full h-8 flex items-center justify-between gap-2 px-2.5 rounded-[8px] border border-ds-card-border bg-paper dark:bg-chrome text-strong text-sm font-medium hover:bg-hover disabled:opacity-45 cursor-[var(--control-cursor,pointer)]"
          disabled={busy}
          onClick={() => onNewConversation()}
          title={shortcut("新建对话 ⌘N")}
        >
          <span className="flex items-center gap-2 min-w-0">
            <MessageSquarePlus
              size={15}
              strokeWidth={1.5}
              className="flex-none text-accent"
              aria-hidden="true"
            />
            <span className="truncate">New Conversation</span>
          </span>
          <kbd className="text-2xs text-subtle font-mono tabular-nums font-normal shrink-0">
            {shortcut("⌘N").split(" ").at(-1)}
          </kbd>
        </button>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto overflow-x-clip pb-3 [scrollbar-width:thin]">
        <div className="flex items-center justify-between h-6 pl-2 pr-0.5 text-xs font-medium text-muted">
          <span>Projects</span>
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
              onClick={onOpenProject}
              disabled={busy}
              aria-label="添加项目"
              title="添加项目"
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
                    isActiveProject ? "bg-selected/70 text-strong font-medium" : "text-ink"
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
                  <button
                    type="button"
                    className={`${BTN_ICON} w-[22px] h-[22px] min-h-[22px] mr-0.5 text-muted opacity-0 group-hover:opacity-100 focus-visible:opacity-100`}
                    aria-label={`在 ${displayName} 新建对话`}
                    title="在此项目新建对话"
                    onClick={() => onNewConversation(proj.workspace)}
                  >
                    <Plus size={13} strokeWidth={1.65} aria-hidden="true" />
                  </button>
                </div>

                {!collapsed && visibleSessions.length > 0 && (
                  <div className="pl-5 pr-0.5 py-0.5 space-y-px">
                    {visibleSessions.map((sess) => {
                      const isCurrent = isActiveProject && activeSessionId === sess.id;
                      const relTime = formatRelativeTime(sess.updated_at);
                      return (
                        <button
                          key={sess.id}
                          type="button"
                          className={`w-full flex items-center gap-2 min-h-[28px] px-2 py-1 rounded-[8px] border-0 text-left text-xs transition-colors duration-[60ms] ${
                            isCurrent
                              ? "bg-selected text-strong font-medium"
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
                            <span className="text-2xs text-subtle flex-none tabular-nums">
                              {relTime}
                            </span>
                          )}
                        </button>
                      );
                    })}
                    {proj.sessions.length > SESSION_PREVIEW_LIMIT && (
                      <button
                        type="button"
                        className="w-full text-left px-2 py-1 text-2xs text-muted hover:text-strong bg-transparent border-0 rounded-xs"
                        onClick={() =>
                          setExpandedAll((prev) => ({
                            ...prev,
                            [proj.workspace]: !showAll,
                          }))
                        }
                      >
                        {showAll ? "收起对话" : `查看全部 (${proj.sessions.length})`}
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
              className="claude-spring-press w-full mt-1.5 px-3 py-2.5 rounded-[12px] border border-dashed border-[var(--claude-border-strong)] bg-paper/75 dark:bg-chrome/55 hover:bg-paper dark:hover:bg-chrome hover:border-accent/55 text-left grid gap-1 cursor-pointer disabled:opacity-50"
              disabled={busy}
              onClick={onOpenProject}
            >
              <span className="flex items-center gap-1.5 text-xs font-medium text-strong">
                <FolderOpen
                  size={13}
                  strokeWidth={1.65}
                  className="text-accent flex-none"
                  aria-hidden="true"
                />
                <span>递进第一个项目文件夹</span>
              </span>
              <span className="text-2xs text-muted leading-[1.5] text-pretty">
                授权后即可在盒内开启 Claude 对话，其余本机文件保持隔离。
              </span>
            </button>
          )}
        </div>
      </div>

      <div
        ref={accountMenuContainerRef}
        className="pt-2 pb-2.5 border-t border-ds-hairline/70 space-y-0.5 relative flex-none"
      >
        {accountMenuOpen && (
          <div
            className="absolute bottom-full left-0 right-0 mb-1.5 p-1 rounded-md bg-chrome border border-ds-card-border shadow-popover z-20 space-y-0.5"
            role="menu"
            aria-label="切换 Claude 账号"
          >
            {!hasDefaultAccountEntry && (
              <button
                type="button"
                className={`w-full flex items-center justify-between px-2.5 py-1.5 rounded-sm text-xs border-0 text-left ${
                  activeAccountId === "default"
                    ? "bg-selected text-strong font-medium"
                    : "bg-transparent text-ink hover:bg-hover"
                }`}
                onClick={() => {
                  setAccountMenuOpen(false);
                  onSwitchAccount("default");
                }}
              >
                <span>默认账号</span>
                {activeAccountId === "default" && (
                  <span className="text-strong font-medium">当前</span>
                )}
              </button>
            )}
            {accounts.map((acc) => {
              const targetGuestId = acc.source === "default" ? "default" : acc.id;
              const selected = activeAccountId === targetGuestId;
              return (
                <button
                  key={acc.id}
                  type="button"
                  className={`w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-sm text-xs border-0 text-left ${
                    selected
                      ? "bg-selected text-strong font-medium"
                      : "bg-transparent text-ink hover:bg-hover"
                  }`}
                  onClick={() => {
                    setAccountMenuOpen(false);
                    onSwitchAccount(targetGuestId);
                  }}
                >
                  <span className="min-w-0 flex-1 flex flex-col">
                    <span className="truncate">{acc.label || acc.email || "默认账号"}</span>
                    {acc.bound_exit_node && (
                      <span className="truncate text-[10px] text-muted">
                        绑定节点：{acc.bound_exit_node}
                      </span>
                    )}
                  </span>
                  {selected && <span className="text-strong font-medium flex-none">当前</span>}
                </button>
              );
            })}
            <div className="my-1 border-t border-ds-hairline" />
            <button
              type="button"
              className="w-full px-2.5 py-1.5 rounded-sm text-xs text-left text-muted hover:text-strong hover:bg-hover bg-transparent border-0"
              onClick={() => {
                setAccountMenuOpen(false);
                onManageAccounts();
              }}
            >
              管理全部 Claude 账号…
            </button>
          </div>
        )}

        <button
          type="button"
          className="w-full flex items-center min-h-control-sm h-control-sm px-2 gap-2 border-0 rounded-[8px] bg-transparent text-xs text-ink transition-colors duration-[60ms] hover:bg-hover"
          onClick={() => setAccountMenuOpen((open) => !open)}
          aria-expanded={accountMenuOpen}
        >
          <UsersRound
            size={14}
            strokeWidth={1.65}
            className="text-muted flex-none"
            aria-hidden="true"
          />
          <span className="truncate flex-1 text-left">{activeAccountLabel}</span>
        </button>

        <div className="flex items-center gap-1">
          <button
            type="button"
            className="flex-1 min-w-0 flex items-center min-h-control-sm h-control-sm px-2 gap-1.5 border-0 rounded-[8px] bg-transparent text-xs text-ink transition-colors duration-[60ms] hover:bg-hover"
            onClick={onSwitchToClassic}
            title="切回传统多标签终端与完整浏览器界面"
          >
            <SquareTerminal
              size={14}
              strokeWidth={1.65}
              className="text-muted flex-none"
              aria-hidden="true"
            />
            <span className="truncate">经典终端</span>
          </button>
          <button
            type="button"
            className={`${BTN_ICON} text-muted`}
            onClick={onOpenSettings}
            aria-label="设置"
            title={shortcut("设置 ⌘,")}
          >
            <Settings size={14} strokeWidth={1.65} aria-hidden="true" />
          </button>
        </div>
      </div>
    </aside>
  );
}
