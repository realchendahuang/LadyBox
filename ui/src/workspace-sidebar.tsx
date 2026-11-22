import {
  Box,
  CircleAlert,
  Folder,
  FolderOpen,
  Globe2,
  Home,
  PanelLeftClose,
  Plus,
  RefreshCw,
  Settings,
  Sparkles,
  SquareTerminal,
  UsersRound,
} from "lucide-react";
import type { ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import { clientStorageKey } from "./client-context";
import type { LadyBoxMood } from "./features/box-status/boxStateMachine";
import { MiniBoxPill } from "./features/box-status/MiniBoxPill";
import brandLogo from "./logo.png";
import { AnimatedDisclosure, AnimatedPill, LayoutGroup, MOTION_EASE, m } from "./motion";
import { BTN_ICON } from "./panel-ui";
import { shortcut } from "./platform";
import {
  type CLISessionEntry,
  type ProjectSessionRow,
  projectSessionRows,
  sessionKey,
} from "./session-order";
import { useWorkbenchStore } from "./stores";
import {
  type ProjectGroup,
  projectName,
  readLocal,
  type WorkspaceMetadata,
  type WorkspaceTab,
} from "./workspace-state";
import {
  type SessionOpenErrorState,
  type SplitDragController,
  WorkspaceTabs,
} from "./workspace-tabs";

const SESSION_PREVIEW_LIMIT = 8;
const DEFAULT_SIDEBAR_WIDTH = 224;
const MIN_SIDEBAR_WIDTH = 180;
const MAX_SIDEBAR_WIDTH = 300;

function clampSidebarWidth(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return DEFAULT_SIDEBAR_WIDTH;
  return Math.max(MIN_SIDEBAR_WIDTH, Math.min(MAX_SIDEBAR_WIDTH, Math.round(num)));
}

export interface SidebarNetworkState {
  mode: string;
}

export interface WorkspaceSidebarProps {
  workspace?: string;
  projects: readonly string[];
  projectGroups?: readonly ProjectGroup[];
  tabs: readonly WorkspaceTab[];
  sessions?: readonly CLISessionEntry[];
  sessionError?: string;
  sessionRefreshing?: boolean;
  onSessionRefresh?: () => void;
  onSessionOpen: (session: CLISessionEntry) => void;
  openingSession?: string;
  sessionOpenError?: SessionOpenErrorState | null;
  onSessionArchive: (session: CLISessionEntry, anchor?: HTMLElement | null) => void;
  onSessionPin: (session: CLISessionEntry) => void;
  onSessionRename: (session: CLISessionEntry) => void;
  saved: WorkspaceMetadata;
  active?: string;
  home?: boolean;
  busy?: boolean;
  ready?: boolean;
  running?: boolean;
  runtimeLabel?: string;
  network: SidebarNetworkState;
  onHome: () => void;
  onOpenProject: (path?: string) => void;
  onProjectSelect: (path: string) => void;
  onSelect: (id: string, focus?: boolean) => void;
  onClose: (tab: WorkspaceTab, trigger?: HTMLElement | null) => void;
  onRename: (tab: WorkspaceTab) => void;
  onPin: (id: string) => void;
  onReorder?: (id: string, targetId: string, order?: string[]) => void;
  onSessionReorder: (path: string, order: string[]) => void;
  splitDrag: SplitDragController;
  onNewTerminal: (path: string, anchor: HTMLElement) => void;
  terminalMenuAt: (path: string) => ReactNode;
  ideAvailable?: boolean;
  onOpenClaudeWorkspace?: () => void;
  onBrowser: () => void;
  onBoxStatus?: () => void;
  boxStatusOpen?: boolean;
  boxMood?: LadyBoxMood;
  onClaudeAccounts?: () => void;
  claudeAccountsOpen?: boolean;
  onClaudeWeb: () => void;
  onSettings: (section?: string) => void;
  onSafety: () => void;
  onCollapse: () => void;
  updateAction?: ReactNode;
}

const SIDEBAR_LINK_CLASS =
  "sidebar-link relative isolate w-full flex items-center min-h-sidebar-row h-sidebar-row px-2.5 justify-start border-0 rounded-md bg-transparent text-sm gap-2 text-inherit hover:bg-hover [&>svg]:text-muted [&.selected]:bg-selected [&.selected]:text-strong [&.selected]:font-medium [&.selected:has(.motion-pill)]:bg-transparent [&.selected>svg]:text-strong";

export function WorkspaceSidebar({
  workspace = "",
  projects,
  projectGroups = [],
  tabs,
  sessions = [],
  sessionError,
  sessionRefreshing,
  onSessionRefresh,
  onSessionOpen,
  openingSession,
  sessionOpenError,
  onSessionArchive,
  onSessionPin,
  onSessionRename,
  saved,
  active,
  home = false,
  busy = false,
  ready = false,
  running = false,
  runtimeLabel = "",
  network,
  onHome,
  onOpenProject,
  onProjectSelect,
  onSelect,
  onClose,
  onRename,
  onPin,
  onSessionReorder,
  splitDrag,
  onNewTerminal,
  terminalMenuAt,
  ideAvailable = false,
  onOpenClaudeWorkspace,
  onBrowser,
  onBoxStatus,
  boxStatusOpen = false,
  boxMood,
  onClaudeAccounts,
  claudeAccountsOpen = false,
  onClaudeWeb,
  onSettings,
  onSafety,
  onCollapse,
  updateAction,
}: WorkspaceSidebarProps) {
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [allSessionsShown, setAllSessionsShown] = useState<Record<string, boolean>>({});
  const [sidebarWidth, setSidebarWidth] = useState<number>(() =>
    clampSidebarWidth(readLocal(clientStorageKey("cage-sidebar-width"), DEFAULT_SIDEBAR_WIDTH)),
  );
  const [resizing, setResizing] = useState(false);
  const dragStart = useRef<{ x: number; width: number } | null>(null);
  const sessionBaseline = useRef(new Map<string, number>());

  const activeFolder = tabs.find((tab) => tab.id === active)?.workspace;
  const activeWorkspace =
    (activeFolder
      ? projectGroups.find((group) => group.folders.includes(activeFolder))?.workspace
      : undefined) || activeFolder;

  useEffect(() => {
    void active;
    if (activeWorkspace) {
      setCollapsed((previous) => ({ ...previous, [activeWorkspace]: false }));
    }
  }, [active, activeWorkspace]);

  const persistWidth = (next: number) => {
    const width = clampSidebarWidth(next);
    setSidebarWidth(width);
    useWorkbenchStore.getState().setSidebarWidth?.(width);
    try {
      localStorage.setItem(clientStorageKey("cage-sidebar-width"), JSON.stringify(width));
    } catch {
      /* Width remains active for the current session. */
    }
  };

  const browserSelected =
    !home &&
    !boxStatusOpen &&
    !claudeAccountsOpen &&
    tabs.some((tab) => tab.id === active && tab.kind !== "terminal");

  const healthy = ready && network.mode === "open";
  const resolvedBoxMood: LadyBoxMood =
    boxMood ??
    (!running
      ? "sleeping"
      : network.mode === "checking"
        ? "checking"
        : healthy
          ? "ready_idle"
          : "locked");

  return (
    <m.aside
      className={`workspace-sidebar relative flex-none flex flex-col px-2.5 bg-transparent select-none w-[var(--sidebar-width-custom,var(--sidebar-width))] ${resizing ? "is-resizing" : ""}`}
      aria-label="项目与终端"
      style={{ ["--sidebar-width-custom" as string]: `${sidebarWidth}px` }}
      initial={{ opacity: 0, x: -14 }}
      animate={{ opacity: 1, x: 0 }}
      transition={{ duration: 0.18, ease: MOTION_EASE }}
    >
      <div className="sidebar-top min-h-[46px] h-[46px] flex items-center justify-between px-1 flex-none">
        <button
          type="button"
          className="sidebar-brand flex items-center gap-2 min-w-0 font-semibold text-base tracking-[-0.015em] text-strong bg-transparent border-0 p-1 -ml-1 rounded-md hover:bg-hover cursor-pointer"
          onClick={onBoxStatus ?? onHome}
          title="查看 Lady Box 玻璃保护盒"
        >
          <img
            className="brand-logo w-[22px] h-[22px] rounded-[6px] object-cover shadow-xs flex-none"
            src={brandLogo}
            alt=""
          />
          <span className="sidebar-brand-title truncate">LadyBox</span>
        </button>
        <button
          type="button"
          className={`${BTN_ICON} text-muted`}
          onClick={onCollapse}
          aria-label="收起侧栏"
          title="收起侧栏"
        >
          <PanelLeftClose size={15} aria-hidden="true" />
        </button>
      </div>
      <LayoutGroup id="sidebar-main-nav">
        <nav className="sidebar-navigation grid gap-0.5 py-2 overflow-y-auto" aria-label="主导航">
          <button
            type="button"
            className={`${SIDEBAR_LINK_CLASS} ${home ? "selected" : ""}`}
            onClick={onHome}
          >
            {home && (
              <AnimatedPill layoutId="sidebar-nav-pill" className="motion-pill sidebar-nav-pill" />
            )}
            <Home size={14} aria-hidden="true" />
            <span>工作台</span>
          </button>
          {onBoxStatus && (
            <button
              type="button"
              className={`${SIDEBAR_LINK_CLASS} ${boxStatusOpen ? "selected" : ""}`}
              onClick={onBoxStatus}
              aria-current={boxStatusOpen ? "page" : undefined}
            >
              {boxStatusOpen && (
                <AnimatedPill
                  layoutId="sidebar-nav-pill"
                  className="motion-pill sidebar-nav-pill"
                />
              )}
              <Box size={14} aria-hidden="true" />
              <span>盒子状态</span>
            </button>
          )}
          {ideAvailable && onOpenClaudeWorkspace && (
            <button type="button" className={SIDEBAR_LINK_CLASS} onClick={onOpenClaudeWorkspace}>
              <Sparkles size={14} aria-hidden="true" />
              <span>Claude 工作区</span>
            </button>
          )}
          <div
            className={`sidebar-browser-row relative isolate flex items-center rounded-md hover:not-[.selected]:bg-hover [&.selected]:bg-selected [&.selected]:text-strong [&.selected]:font-medium [&.selected:has(.motion-pill)]:bg-transparent [&.selected>.sidebar-link>svg]:text-strong [&>.sidebar-link]:flex-1 [&>.sidebar-link]:min-w-0 [&>.sidebar-link]:w-auto [&>.sidebar-link:hover:not(:disabled)]:bg-transparent ${
              !home && tabs.some((tab) => tab.id === active && tab.kind !== "terminal")
                ? "selected"
                : ""
            }`}
          >
            {browserSelected && (
              <AnimatedPill layoutId="sidebar-nav-pill" className="motion-pill sidebar-nav-pill" />
            )}
            <button
              type="button"
              className={SIDEBAR_LINK_CLASS}
              onClick={onBrowser}
              disabled={!ready || busy}
              aria-label="打开浏览器"
              title="打开浏览器"
            >
              <Globe2 size={14} aria-hidden="true" />
              <span>浏览器</span>
            </button>
            <button
              type="button"
              className={`${BTN_ICON} sidebar-claude-shortcut w-[22px] h-[22px] min-h-[22px] mr-[3px] text-muted hover:not-disabled:text-strong hover:not-disabled:bg-paper`}
              onClick={onClaudeWeb}
              disabled={!ready || busy}
              aria-label="claude.ai"
              title="打开 claude.ai"
            >
              <Sparkles size={13} aria-hidden="true" />
            </button>
          </div>
          <button
            type="button"
            className={`${SIDEBAR_LINK_CLASS} ${claudeAccountsOpen ? "selected" : ""}`}
            onClick={onClaudeAccounts}
            aria-current={claudeAccountsOpen ? "page" : undefined}
          >
            {claudeAccountsOpen && (
              <AnimatedPill layoutId="sidebar-nav-pill" className="motion-pill sidebar-nav-pill" />
            )}
            <UsersRound size={14} aria-hidden="true" />
            <span>Claude 账号管理</span>
          </button>
        </nav>
      </LayoutGroup>

      <div className="sidebar-scroll flex-1 min-h-[3.5rem] overflow-y-auto overflow-x-clip pt-1.5 pb-4 [scrollbar-width:thin]">
        <div className="sidebar-section-heading flex justify-between items-center h-6 pr-0.5 pl-2 text-xs font-medium text-muted">
          <span>项目</span>
          <span className="sidebar-section-actions flex items-center gap-px">
            <button
              type="button"
              className={`${BTN_ICON} w-[22px] h-[22px] min-h-[22px] text-muted`}
              onClick={() => onOpenProject()}
              aria-label="添加项目"
              title="添加项目"
              disabled={busy}
            >
              <Plus size={14} aria-hidden="true" />
            </button>
          </span>
        </div>

        {sessionError && (
          <div className="sidebar-session-error grid gap-2 mt-1.5 mx-0.5 mb-2.5 px-3 py-2.5 border border-ds-card-border rounded-lg bg-paper text-xs">
            <div role="alert">
              <div className="sidebar-session-error-heading flex items-start gap-1.5 text-strong leading-[1.4]">
                <CircleAlert size={14} className="flex-none mt-px text-muted" aria-hidden="true" />
                <strong className="font-[550]">会话列表暂未更新</strong>
              </div>
              <p className="mt-1 mb-0 text-muted leading-[1.45] [overflow-wrap:anywhere] select-text">
                {sessionError}
              </p>
            </div>
            <button
              type="button"
              className="w-full min-w-0 min-h-control-md whitespace-normal inline-flex items-center justify-center gap-1.5 px-2.5 py-1 border border-ds-card-border rounded-sm bg-paper text-ink text-xs font-medium hover:not-disabled:bg-hover disabled:opacity-45 aria-[busy='true']:opacity-100 aria-[busy='true']:text-muted aria-[busy='true']:cursor-progress"
              onClick={onSessionRefresh}
              disabled={sessionRefreshing || busy || !running}
              aria-busy={sessionRefreshing || undefined}
            >
              <RefreshCw size={13} aria-hidden="true" />
              {sessionRefreshing ? "正在读取…" : "重新读取会话"}
            </button>
          </div>
        )}

        {projects.map((path) => {
          const group = projectGroups.find((item) => item.workspace === path);
          const folders = group?.folders || [path];
          const project = projectName(path, [...projectGroups]);
          const rows = projectSessionRows(
            tabs.filter(
              (tab) =>
                tab.kind === "terminal" &&
                Boolean(tab.workspace) &&
                folders.includes(tab.workspace as string),
            ),
            sessions.filter(
              (session) =>
                Boolean(session.workspace) && folders.includes(session.workspace as string),
            ),
            saved,
            saved.sessionOrder?.[path],
            sessionBaseline.current,
          );
          const rowMetadata: WorkspaceMetadata = { ...saved };
          for (const row of rows) {
            const existing = saved[row.id];
            const entry =
              existing && typeof existing === "object" && !Array.isArray(existing) ? existing : {};
            rowMetadata[row.id] = {
              ...entry,
              pinned: row.sessionPinned,
            };
          }
          const expanded = !collapsed[path];
          const showAllSessions = Boolean(allSessionsShown[path]);
          const visibleRows = showAllSessions ? rows : rows.slice(0, SESSION_PREVIEW_LIMIT);

          return (
            <section
              className="sidebar-project [&+&]:mt-1"
              key={path}
              aria-label={`项目 ${project}`}
            >
              <div
                className={`project-heading group/proj flex items-center relative rounded-md hover:bg-hover ${folders.includes(workspace) ? "current-project" : ""}`}
              >
                <button
                  type="button"
                  className={`project-disclosure flex-1 min-w-0 min-h-sidebar-row h-sidebar-row flex items-center justify-start gap-[7px] rounded-md bg-transparent border-0 px-2.5 text-sm font-medium hover:not-disabled:bg-transparent [&>span]:truncate [&>svg:first-child]:text-muted ${folders.includes(workspace) ? "text-strong" : ""}`}
                  title={folders.join("\n")}
                  aria-expanded={expanded}
                  onClick={() => {
                    setCollapsed((previous) => ({
                      ...previous,
                      [path]: expanded,
                    }));
                    setAllSessionsShown((previous) => ({
                      ...previous,
                      [path]: false,
                    }));
                    onProjectSelect(path);
                  }}
                >
                  {expanded ? (
                    <FolderOpen size={14} aria-hidden="true" />
                  ) : (
                    <Folder size={14} aria-hidden="true" />
                  )}
                  <span>{project}</span>
                </button>
                <button
                  type="button"
                  className={`${BTN_ICON} w-[22px] h-[22px] min-h-[22px] text-muted opacity-72 group-hover/proj:opacity-100 focus-visible:opacity-100`}
                  aria-label={`在 ${project} 新建终端`}
                  title="新建终端"
                  aria-haspopup="menu"
                  data-terminal-location={path}
                  disabled={!running || busy}
                  onClick={(event) => {
                    setCollapsed((previous) => ({
                      ...previous,
                      [path]: false,
                    }));
                    onNewTerminal(path, event.currentTarget);
                  }}
                >
                  <SquareTerminal size={13} aria-hidden="true" />
                </button>
              </div>
              {terminalMenuAt(path)}
              <AnimatedDisclosure open={expanded && folders.length > 1}>
                <fieldset
                  className="sidebar-project-folders mt-px mr-1.5 mb-1 ml-5 grid gap-px border-0 p-0 min-w-0"
                  aria-label={`${project} 的文件夹`}
                >
                  {folders.map((folder, index) => (
                    <button
                      type="button"
                      key={folder}
                      className="flex gap-1.5 items-center min-w-0 min-h-6 border-0 rounded-xs bg-transparent px-1.5 py-0.5 text-left text-muted text-xs hover:bg-hover hover:text-sidebar-ink [&>span]:flex-1 [&>span]:truncate"
                      title={folder}
                      disabled={!running || busy}
                      onClick={(event) => onNewTerminal(folder, event.currentTarget)}
                      aria-label={`在文件夹 ${projectName(folder)} 新建终端`}
                    >
                      <Folder size={12} aria-hidden="true" />
                      <span>{projectName(folder)}</span>
                      {index === 0 && <small className="text-2xs">默认</small>}
                    </button>
                  ))}
                </fieldset>
              </AnimatedDisclosure>
              <div
                className={`project-children grid grid-rows-[0fr] invisible transition-[grid-template-rows,visibility] duration-150 ease [&.expanded]:grid-rows-[1fr] [&.expanded]:visible [&>div]:min-h-0 [&>div]:overflow-hidden ${expanded ? "expanded" : ""}`}
                inert={!expanded}
              >
                <div>
                  {visibleRows.length > 0 && (
                    <WorkspaceTabs<ProjectSessionRow>
                      tabs={visibleRows}
                      saved={rowMetadata}
                      openingSession={openingSession}
                      sessionOpenError={sessionOpenError}
                      active={home ? "" : active}
                      label={`${project} 的终端`}
                      busy={busy}
                      ready={ready}
                      onSelect={(id, ...args) => {
                        const row = rows.find((item) => item.id === id);
                        if (row?.historySession) onSessionOpen(row.historySession);
                        else onSelect(id, ...args);
                      }}
                      onClose={(row, anchor) =>
                        row.historySession
                          ? onSessionArchive(row.historySession, anchor)
                          : onClose(row as WorkspaceTab, anchor)
                      }
                      onRename={(row) =>
                        row.historySession
                          ? onSessionRename(row.historySession)
                          : onRename(row as WorkspaceTab)
                      }
                      onPin={(id) => {
                        const row = rows.find((item) => item.id === id);
                        if (row?.historySession) onSessionPin(row.historySession);
                        else onPin(id);
                      }}
                      onReorder={(from, to) => {
                        const targetIndex = rows.findIndex((item) => item.id === to);
                        const order = rows.map((item) => item.id).filter((id) => id !== from);
                        order.splice(targetIndex, 0, from);
                        onSessionReorder(
                          path,
                          order.map((id) => {
                            const found = rows.find((item) => item.id === id);
                            return found ? sessionKey(found) : id;
                          }),
                        );
                      }}
                      splitDrag={splitDrag}
                    />
                  )}
                  {rows.length > SESSION_PREVIEW_LIMIT && (
                    <button
                      type="button"
                      className="project-session-toggle w-[calc(100%-20px)] min-h-6 h-6 mt-0 mr-0 mb-[3px] ml-5 px-2 flex items-center justify-start text-left border-0 rounded-xs bg-transparent text-muted text-xs hover:text-sidebar-ink hover:bg-hover"
                      aria-expanded={showAllSessions}
                      onClick={() =>
                        setAllSessionsShown((previous) => ({
                          ...previous,
                          [path]: !showAllSessions,
                        }))
                      }
                    >
                      {showAllSessions ? "收起显示" : `展开全部 (${rows.length})`}
                    </button>
                  )}
                </div>
              </div>
            </section>
          );
        })}

        {!projects.length && (
          <button
            type="button"
            className="sidebar-empty w-full mt-1.5 px-3 py-2.5 rounded-xl border border-dashed border-ds-card-border bg-ds-card/45 hover:bg-ds-card hover:border-amber-500/45 text-left grid gap-1 cursor-pointer transition-colors disabled:opacity-50"
            disabled={busy}
            onClick={() => onOpenProject()}
          >
            <span className="flex items-center gap-1.5 text-xs font-medium text-ink">
              <FolderOpen size={13} className="text-warning flex-none" aria-hidden="true" />
              <span>暂无项目 · 递进文件夹</span>
            </span>
            <span className="text-2xs text-muted leading-snug">
              把需要协作的项目递进玻璃盒，其余本机目录依然隔绝保护。
            </span>
          </button>
        )}
      </div>

      <div className="sidebar-bottom pt-2 pb-2.5 border-t border-ds-hairline/70 grid gap-1">
        <div className="sidebar-utility-row flex items-center gap-0.5">
          <MiniBoxPill
            mood={resolvedBoxMood}
            healthy={healthy}
            runtimeLabel={runtimeLabel}
            selected={boxStatusOpen}
            onClick={onBoxStatus ?? onSafety}
          />
        </div>
        <div className="sidebar-footer-actions flex flex-wrap items-center gap-x-1 gap-y-0.5 [&>.sidebar-link]:flex-1 [&>.sidebar-link]:min-w-0">
          <button
            type="button"
            className={SIDEBAR_LINK_CLASS}
            aria-label="设置"
            title={shortcut("设置 ⌘,")}
            onClick={() => onSettings("keyboard")}
          >
            <Settings size={15} aria-hidden="true" />
            <span>设置</span>
          </button>
          {updateAction}
        </div>
      </div>

      {/* biome-ignore lint/a11y/useSemanticElements: interactive draggable resize splitter requires role="separator" */}
      <div
        className="sidebar-resizer absolute top-0 -right-[3px] bottom-0 w-[5px] z-[8] cursor-col-resize touch-none hover:bg-[color-mix(in_srgb,var(--accent)_45%,transparent)] [.workspace-sidebar.is-resizing_&]:bg-[color-mix(in_srgb,var(--accent)_45%,transparent)]"
        role="separator"
        tabIndex={0}
        aria-orientation="vertical"
        aria-label="调整侧栏宽度"
        aria-valuemin={MIN_SIDEBAR_WIDTH}
        aria-valuemax={MAX_SIDEBAR_WIDTH}
        aria-valuenow={sidebarWidth}
        onDoubleClick={() => persistWidth(DEFAULT_SIDEBAR_WIDTH)}
        onKeyDown={(event) => {
          if (event.key === "ArrowLeft") {
            event.preventDefault();
            persistWidth(sidebarWidth - 8);
          } else if (event.key === "ArrowRight") {
            event.preventDefault();
            persistWidth(sidebarWidth + 8);
          } else if (event.key === "Home") {
            event.preventDefault();
            persistWidth(DEFAULT_SIDEBAR_WIDTH);
          }
        }}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          event.preventDefault();
          dragStart.current = { x: event.clientX, width: sidebarWidth };
          setResizing(true);
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          if (!dragStart.current) return;
          const next = clampSidebarWidth(
            dragStart.current.width + (event.clientX - dragStart.current.x),
          );
          setSidebarWidth(next);
        }}
        onPointerUp={(event) => {
          if (!dragStart.current) return;
          const next = clampSidebarWidth(
            dragStart.current.width + (event.clientX - dragStart.current.x),
          );
          dragStart.current = null;
          setResizing(false);
          persistWidth(next);
        }}
        onPointerCancel={() => {
          dragStart.current = null;
          setResizing(false);
        }}
      />
    </m.aside>
  );
}
