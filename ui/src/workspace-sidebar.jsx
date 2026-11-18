import { shortcut } from "./platform.mjs";
import React, { useEffect, useRef, useState } from "react";
import {
  CircleAlert,
  ExternalLink,
  Folder,
  FolderOpen,
  Globe2,
  Home,
  Monitor,
  Network,
  PanelLeftClose,
  Plus,
  RefreshCw,
  Settings,
  Server,
  Sparkles,
  SquareTerminal,
  UsersRound,
} from "lucide-react";
import { EnvironmentShield } from "./environment-shield";
import brandLogo from "./logo.png";
import { projectName, readLocal } from "./workspace-state.mjs";
import { clientStorageKey } from "./client-context.mjs";
import { WorkspaceTabs } from "./workspace-tabs";
import { projectSessionRows, sessionKey } from "./session-order.mjs";
import { AccountMenu } from "./account";
import { useSSHNavigation } from "./remote-hosts";
import { GuestSystemIcon } from "./guest-system-icon";
import { AnimatedDisclosure, AnimatedPill, LayoutGroup, MOTION_EASE, m } from "./motion";

const SESSION_PREVIEW_LIMIT = 8;
const DEFAULT_SIDEBAR_WIDTH = 224;
const MIN_SIDEBAR_WIDTH = 180;
const MAX_SIDEBAR_WIDTH = 300;

function clampSidebarWidth(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return DEFAULT_SIDEBAR_WIDTH;
  return Math.max(MIN_SIDEBAR_WIDTH, Math.min(MAX_SIDEBAR_WIDTH, Math.round(num)));
}

export function WorkspaceSidebar({
  workspace,
  guestSystem,
  projects,
  projectGroups = [],
  tabs,
  sessions = [],
  sessionError,
  sessionRefreshing,
  onSessionRefresh,
  onProjectRefresh,
  projectRefreshing,
  onSessionOpen,
  openingSession,
  sessionOpenError,
  onSessionArchive,
  onSessionPin,
  onSessionRename,
  saved,
  active,
  home,
  busy,
  ready,
  running,
  runtimeLabel,
  network,
  onHome,
  browserAvailable = true,
  editorAvailable = true,
  projectsAvailable = true,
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
  onBrowser,
  onTailscale,
  tailscaleOpen,
  onClaudeAccounts,
  claudeAccountsOpen,
  onClaudeWeb,
  onClaudeDesktop,
  desktopOpen,
  onEditor,
  onSettings,
  onAccountConfirm,
  onAccountStatus,
  onSafety,
  onCollapse,
  updateAction,
}) {
  const ssh = useSSHNavigation();
  const [collapsed, setCollapsed] = useState({});
  const [allSessionsShown, setAllSessionsShown] = useState({});
  const [sidebarWidth, setSidebarWidth] = useState(() =>
    clampSidebarWidth(
      readLocal(clientStorageKey("cage-sidebar-width"), DEFAULT_SIDEBAR_WIDTH),
    ),
  );
  const [resizing, setResizing] = useState(false);
  const dragStart = useRef(null);
  const sessionBaseline = useRef(new Map());
  const activeFolder = tabs.find((tab) => tab.id === active)?.workspace;
  const activeWorkspace =
    projectGroups.find((group) => group.folders.includes(activeFolder))
      ?.workspace || activeFolder;
  useEffect(() => {
    if (activeWorkspace)
      setCollapsed((previous) => ({ ...previous, [activeWorkspace]: false }));
  }, [active, activeWorkspace]);

  const persistWidth = (next) => {
    const width = clampSidebarWidth(next);
    setSidebarWidth(width);
    try {
      localStorage.setItem(
        clientStorageKey("cage-sidebar-width"),
        JSON.stringify(width),
      );
    } catch {
      /* Width remains active for the current session. */
    }
  };

  const browserSelected =
    !desktopOpen &&
    !home &&
    !tailscaleOpen &&
    !claudeAccountsOpen &&
    tabs.some((tab) => tab.id === active && tab.kind !== "terminal");
  if (ssh?.expanded) return null;
  const healthy = ready && network.mode === "open";
  return (
    <m.aside
      className={`workspace-sidebar ${resizing ? "is-resizing" : ""}`}
      aria-label="项目与终端"
      style={{ "--sidebar-width-custom": `${sidebarWidth}px` }}
      initial={{ opacity: 0, x: -14 }}
      animate={{ opacity: 1, x: 0 }}
      transition={{ duration: 0.18, ease: MOTION_EASE }}
    >
      <div className="sidebar-top">
        <span className="sidebar-brand">
          <img className="brand-logo" src={brandLogo} alt="" />
          <span className="sidebar-brand-title">LadyBox</span>
          <GuestSystemIcon system={guestSystem} />
        </span>
        <button
          className="icon-button"
          onClick={onCollapse}
          aria-label="收起侧栏"
          title="收起侧栏"
        >
          <PanelLeftClose size={15} />
        </button>
      </div>
      <LayoutGroup id="sidebar-main-nav">
        <nav className="sidebar-navigation" aria-label="主导航">
          <button
            className={`sidebar-link ${home ? "selected" : ""}`}
            onClick={onHome}
          >
            {home && (
              <AnimatedPill layoutId="sidebar-nav-pill" className="motion-pill sidebar-nav-pill" />
            )}
            <Home size={14} />
            <span>工作台</span>
          </button>
          <div
            className={`sidebar-browser-row ${!desktopOpen && !home && tabs.some((tab) => tab.id === active && tab.kind !== "terminal") ? "selected" : ""}`}
          >
            {browserSelected && (
              <AnimatedPill layoutId="sidebar-nav-pill" className="motion-pill sidebar-nav-pill" />
            )}
            <button
              className="sidebar-link"
              onClick={onBrowser}
              disabled={!ready || busy || !browserAvailable}
              aria-label="打开浏览器"
              title="打开浏览器"
            >
              <Globe2 size={14} />
              <span>浏览器</span>
            </button>
            <button
              className="icon-button sidebar-claude-shortcut"
              onClick={onClaudeWeb}
              disabled={!ready || busy || !browserAvailable}
              aria-label="claude.ai"
              title="打开 claude.ai"
            >
              <Sparkles size={13} />
            </button>
          </div>
          <button
            className={`sidebar-link ${tailscaleOpen ? "selected" : ""}`}
            aria-current={tailscaleOpen ? "page" : undefined}
            onClick={onTailscale}
            aria-label="打开 Tailscale"
          >
            {tailscaleOpen && (
              <AnimatedPill layoutId="sidebar-nav-pill" className="motion-pill sidebar-nav-pill" />
            )}
            <Network size={14} />
            <span>Tailscale</span>
          </button>
          <button
            className={`sidebar-link ${desktopOpen ? "selected" : ""}`}
            onClick={onClaudeDesktop}
            disabled={!running || busy}
            title="安装或打开 Claude Desktop"
          >
            {desktopOpen && (
              <AnimatedPill layoutId="sidebar-nav-pill" className="motion-pill sidebar-nav-pill" />
            )}
            <Monitor size={14} />
            <span>Claude Desktop</span>
          </button>
          <button
            className={`sidebar-link ${claudeAccountsOpen ? "selected" : ""}`}
            onClick={onClaudeAccounts}
            aria-current={claudeAccountsOpen ? "page" : undefined}
          >
            {claudeAccountsOpen && (
              <AnimatedPill layoutId="sidebar-nav-pill" className="motion-pill sidebar-nav-pill" />
            )}
            <UsersRound size={14} />
            <span>Claude 账号管理</span>
          </button>
        </nav>
      </LayoutGroup>
      <div className="sidebar-scroll">
        <div className="sidebar-section-heading">
          <span>项目</span>
          <span className="sidebar-section-actions">
            {onProjectRefresh && (
              <button
                className="icon-button"
                onClick={onProjectRefresh}
                aria-label="刷新项目文件"
                title="刷新项目文件：让环境立即看到在本机上所做的改动"
                disabled={busy || !running || projectRefreshing}
              >
                <RefreshCw
                  size={13}
                  className={projectRefreshing ? "spin" : undefined}
                />
              </button>
            )}
            <button
              className="icon-button"
              onClick={() => onOpenProject()}
              aria-label="添加项目"
              title={
                projectsAvailable
                  ? "添加项目"
                  : "当前环境尚未支持外部项目，文件保存在隔离工作目录中"
              }
              disabled={busy || !projectsAvailable}
            >
              <Plus size={14} />
            </button>
          </span>
        </div>
        {sessionError && (
          <div className="sidebar-session-error">
            <div role="alert">
              <div className="sidebar-session-error-heading">
                <CircleAlert size={14} aria-hidden="true" />
                <strong>会话列表暂未更新</strong>
              </div>
              <p>{sessionError}</p>
            </div>
            <button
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
          const group = projectGroups.find((group) => group.workspace === path);
          const folders = group?.folders || [path];
          const project = projectName(path, projectGroups);
          const rows = projectSessionRows(
            tabs.filter(
              (tab) => tab.kind === "terminal" && folders.includes(tab.workspace),
            ),
            sessions.filter((session) => folders.includes(session.workspace)),
            saved,
            saved.sessionOrder?.[path],
            sessionBaseline.current,
          );
          const rowMetadata = { ...saved };
          for (const row of rows)
            rowMetadata[row.id] = {
              ...saved[row.id],
              pinned: row.sessionPinned,
            };
          const expanded = !collapsed[path];
          const showAllSessions = Boolean(allSessionsShown[path]);
          const visibleRows = showAllSessions
            ? rows
            : rows.slice(0, SESSION_PREVIEW_LIMIT);
          return (
            <section
              className="sidebar-project"
              key={path}
              aria-label={`项目 ${project}`}
            >
              <div
                className={`project-heading ${folders.includes(workspace) ? "current-project" : ""}`}
              >
                <button
                  className="project-disclosure"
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
                  {expanded ? <FolderOpen size={14} /> : <Folder size={14} />}
                  <span>{project}</span>
                </button>
                <button
                  className="icon-button"
                  aria-label={`打开 ${project} 的编辑器`}
                  title="在 code-server 中打开项目目录"
                  disabled={!ready || busy || !editorAvailable}
                  onClick={() => onEditor(path)}
                >
                  <ExternalLink size={13} />
                </button>
                <button
                  className="icon-button"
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
                  <SquareTerminal size={13} />
                </button>
              </div>
              {terminalMenuAt(path)}
              <AnimatedDisclosure open={expanded && folders.length > 1}>
                <div
                  className="sidebar-project-folders"
                  aria-label={`${project} 的文件夹`}
                >
                  {folders.map((folder, index) => (
                    <button
                      key={folder}
                      title={folder}
                      disabled={!ready || busy || !editorAvailable}
                      onClick={() => onEditor(folder)}
                      aria-label={`打开文件夹 ${projectName(folder)} 的编辑器`}
                    >
                      <Folder size={12} />
                      <span>{projectName(folder)}</span>
                      {index === 0 && <small>默认</small>}
                    </button>
                  ))}
                </div>
              </AnimatedDisclosure>
              <div
                className={`project-children ${expanded ? "expanded" : ""}`}
                inert={!expanded}
              >
                <div>
                  {!!rows.length && (
                    <WorkspaceTabs
                      tabs={visibleRows}
                      saved={rowMetadata}
                      openingSession={openingSession}
                      sessionOpenError={sessionOpenError}
                      active={home || desktopOpen ? "" : active}
                      label={`${project} 的终端`}
                      busy={busy}
                      ready={ready}
                      onSelect={(id, ...args) => {
                        const row = rows.find((row) => row.id === id);
                        if (row?.historySession)
                          onSessionOpen(row.historySession);
                        else onSelect(id, ...args);
                      }}
                      onClose={(row, anchor) =>
                        row.historySession
                          ? onSessionArchive(row.historySession, anchor)
                          : onClose(row, anchor)
                      }
                      onRename={(row) =>
                        row.historySession
                          ? onSessionRename(row.historySession)
                          : onRename(row)
                      }
                      onPin={(id) => {
                        const row = rows.find((row) => row.id === id);
                        if (row?.historySession)
                          onSessionPin(row.historySession);
                        else onPin(id);
                      }}
                      onReorder={(from, to) => {
                        const targetIndex = rows.findIndex(
                          (row) => row.id === to,
                        );
                        const order = rows
                          .map((row) => row.id)
                          .filter((id) => id !== from);
                        order.splice(targetIndex, 0, from);
                        onSessionReorder(
                          path,
                          order.map((id) =>
                            sessionKey(rows.find((row) => row.id === id)),
                          ),
                        );
                      }}
                      splitDrag={splitDrag}
                    />
                  )}
                  {rows.length > SESSION_PREVIEW_LIMIT && (
                    <button
                      className="project-session-toggle"
                      aria-expanded={showAllSessions}
                      onClick={() =>
                        setAllSessionsShown((previous) => ({
                          ...previous,
                          [path]: !showAllSessions,
                        }))
                      }
                    >
                      {showAllSessions
                        ? "收起显示"
                        : `展开全部 (${rows.length})`}
                    </button>
                  )}
                  {!rows.length && !running && (
                    <p className="sidebar-empty">启动后可新建终端</p>
                  )}
                </div>
              </div>
            </section>
          );
        })}
        {!projects.length && (
          <p className="sidebar-empty">
            {projectsAvailable
              ? "打开本地文件夹开始工作"
              : "使用 PowerShell 管理隔离工作目录中的文件"}
          </p>
        )}
      </div>
      <div className="sidebar-bottom">
        <div className="sidebar-utility-row">
          <button
            className="sidebar-status"
            onClick={onSafety}
            title="查看网络与隔离检查"
          >
            <i className={`status-dot ${network.mode}`} />
            <span>{healthy ? "环境运行正常" : runtimeLabel}</span>
            <EnvironmentShield size={14} healthy={healthy} />
          </button>
          {ssh && (
            <button
              className="icon-button sidebar-utility-btn ssh-navigation"
              onClick={ssh.open}
              aria-label="SSH 主机"
              title="SSH 远程主机"
            >
              <Server size={14} />
            </button>
          )}
        </div>
        <div className="sidebar-footer-actions">
          <AccountMenu
            onSettings={onSettings}
            onConfirm={onAccountConfirm}
            onStatus={onAccountStatus}
            busy={busy}
          />
          <button
            className="icon-button"
            aria-label="设置"
            title={shortcut("设置 ⌘,")}
            onClick={() => onSettings("keyboard")}
          >
            <Settings size={15} />
          </button>
          {updateAction}
        </div>
      </div>
      <div
        className="sidebar-resizer"
        role="separator"
        aria-orientation="vertical"
        aria-label="调整侧栏宽度"
        onDoubleClick={() => persistWidth(DEFAULT_SIDEBAR_WIDTH)}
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
