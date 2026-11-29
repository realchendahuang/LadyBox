import { useQueryClient } from "@tanstack/react-query";
import {
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { native, nativeAvailable } from "./api";
import { queryKeys } from "./api/query-client";
import { useAppUpdates } from "./app-updates";
import { AppearanceProvider, useAppearance } from "./appearance";
import { type DownloadItem, useDownloadNotifications } from "./browser-downloads";
import { BrowserUploads, type UploadRequestItem } from "./browser-uploads";
import { useClaudeAccounts } from "./claude-accounts";
import { useCLISessions } from "./cli-sessions";
import { ConnectingBootScreen, FatalBootScreen } from "./components/WorkbenchBootScreens";
import { WorkbenchDialogs } from "./components/WorkbenchDialogs";
import { WorkbenchToast } from "./components/WorkbenchToast";
import { WorkbenchTopBar } from "./components/WorkbenchTopBar";
import { WorkbenchWorkspace } from "./components/WorkbenchWorkspace";
import { deriveBoxState } from "./features/box-status/boxStateMachine";
import { useIdeStatus } from "./features/ide/useIdeWorkspace";
import { useBrowserActions } from "./hooks/useBrowserActions";
import { useSplitSync } from "./hooks/useSplitSync";
import { useTerminalActions } from "./hooks/useTerminalActions";
import { useWorkbenchHeaders } from "./hooks/useWorkbenchHeaders";
import { useWorkbenchKeyboard } from "./hooks/useWorkbenchKeyboard";
import { useWorkbenchSession } from "./hooks/useWorkbenchSession";
import { MotionRoot, reducedMotionMode } from "./motion";
import { needsProxySetup } from "./onboarding-state";
import { BTN_BASE, CONNECTION_BANNER } from "./panel-ui";
import { SafetyChecklistContext } from "./safety-message";
import { networkState } from "./safety-state";
import type { CLISessionEntry } from "./session-order";

const ProjectDialog = lazy(() =>
  import("./project-dialog").then((mod) => ({ default: mod.ProjectDialog })),
);
const SafetyPanel = lazy(() => import("./safety").then((mod) => ({ default: mod.SafetyPanel })));
const SettingsPanel = lazy(() =>
  import("./settings").then((mod) => ({ default: mod.SettingsPanel })),
);
const IdeWorkspaceView = lazy(() =>
  import("./features/ide/IdeWorkspaceView").then((mod) => ({ default: mod.IdeWorkspaceView })),
);

import {
  clientStorageKey,
  orderedTabs,
  type PaneSide,
  projectGroups,
  useIdeStore,
  useOverlayStore,
  useWorkbenchStore,
  useWorkspaceStore,
  type WorkspaceMetadata,
  type WorkspaceTab,
} from "./stores";
import type { LocalPreviewTarget } from "./terminal-url-probe";
import type { TerminalControls, WorkbenchRemoteHandle, WorkbenchSettings } from "./types/workbench";
import { WorkspaceSidebar } from "./workspace-sidebar";

/** Main interactive workbench application wired to Control WS, TanStack Query, and Zustand stores. */
export function AppContent() {
  const queryClient = useQueryClient();

  const claudeProfiles = useClaudeAccounts();
  const appUpdates = useAppUpdates();

  // Workbench UI store state & actions
  const managementPage = useWorkbenchStore((state) => state.managementPage);
  const home = useWorkbenchStore((state) => state.home);
  const settingsOpen = useWorkbenchStore((state) => state.settingsOpen);
  const settingsSection = useWorkbenchStore((state) => state.settingsSection);
  const sidebarCollapsed = useWorkbenchStore((state) => state.sidebarCollapsed);
  const browserTabLayout = useWorkbenchStore((state) => state.browserTabLayout);
  const selectedProject = useWorkbenchStore((state) => state.selectedProject);
  const fatal = useWorkbenchStore((state) => state.fatal);
  const connectionError = useWorkbenchStore((state) => state.connectionError);
  const browserError = useWorkbenchStore((state) => state.browserError);
  const openingSession = useWorkbenchStore((state) => state.openingSession);
  const sessionOpenError = useWorkbenchStore((state) => state.sessionOpenError);

  const setManagementPage = useWorkbenchStore((state) => state.setManagementPage);
  const setHome = useWorkbenchStore((state) => state.setHome);
  const openSettingsState = useWorkbenchStore((state) => state.openSettings);
  const closeSettings = useWorkbenchStore((state) => state.closeSettings);
  const setSelectedProject = useWorkbenchStore((state) => state.setSelectedProject);
  const setSidebarCollapsed = useWorkbenchStore((state) => state.setSidebarCollapsed);

  const workspaceMode = useIdeStore((state) => state.workspaceMode);
  const workspaceModeExplicit = useIdeStore((state) => state.workspaceModeExplicit);
  const browserDrawerOpen = useIdeStore((state) => state.browserDrawerOpen);
  const setWorkspaceMode = useIdeStore((state) => state.setWorkspaceMode);
  const setBrowserDrawerOpen = useIdeStore((state) => state.setBrowserDrawerOpen);

  // Workspace tabs & split layout store
  const tabs = useWorkspaceStore((state) => state.tabs);
  const layout = useWorkspaceStore((state) => state.layout);
  const browser = useWorkspaceStore((state) => state.browser);
  const savedTabs = useWorkspaceStore((state) => state.savedTabs);
  const privateTabMetadata = useWorkspaceStore((state) => state.privateTabMetadata);

  // Overlay dialogs & toast store
  const toast = useOverlayStore((state) => state.toast);
  const projectDialog = useOverlayStore((state) => state.projectDialog);
  const safetyOpen = useOverlayStore((state) => state.safetyOpen);

  const notify = useOverlayStore((state) => state.notify);
  const clearToast = useOverlayStore((state) => state.clearToast);
  const confirm = useOverlayStore((state) => state.confirm);
  const openProjectDialog = useOverlayStore((state) => state.openProjectDialog);
  const closeProjectDialog = useOverlayStore((state) => state.closeProjectDialog);
  const openRename = useOverlayStore((state) => state.openRename);
  const openTransfer = useOverlayStore((state) => state.openTransfer);
  const setSafetyOpen = useOverlayStore((state) => state.setSafetyOpen);

  // DOM & imperative handle refs
  const workspaceBoxRef = useRef<HTMLElement | null>(null);
  const remoteRef = useRef<WorkbenchRemoteHandle | null>(null);
  const terminalControlsRef = useRef(new Map<string, TerminalControls>());
  const [localPreviews, setLocalPreviews] = useState<Record<string, LocalPreviewTarget>>({});
  const terminalTriggerRef = useRef<HTMLButtonElement | null>(null);
  const lastBrowserTabRef = useRef("");
  const activeRef = useRef(layout.active);
  activeRef.current = layout.active;
  const startingRef = useRef(false);
  const quitAfterStopRef = useRef<{ id: string | null } | null>(null);
  const sessionOpenRequestRef = useRef<{ id: string; controller: AbortController } | null>(null);
  const browserDismissedRef = useRef(false);
  const ideActionsRef = useRef<{
    newConversation: () => void;
    toggleLayoutMode: () => void;
  } | null>(null);

  useEffect(() => {
    return () => {
      const request = sessionOpenRequestRef.current;
      sessionOpenRequestRef.current = null;
      request?.controller.abort();
    };
  }, []);

  const { status, settings, proxy, windowVisible, refreshSettings, refreshStatus } =
    useWorkbenchSession({
      remoteRef,
      browserDismissedRef,
    });

  const active = layout.active;

  const storageRecovery = Boolean(status?.storage_recovery?.required);

  const current = tabs.find((t) => t.id === active);
  const terminal = current?.kind === "terminal";
  const busy = Boolean(status?.job?.running);
  const running = Boolean(status?.vm_running);
  const showHome = storageRecovery || home || !running || !current;
  const setupProgress = busy || status?.job?.error ? status?.job?.setup_progress : undefined;

  const ideStatusQuery = useIdeStatus(
    Boolean(status?.ready && !storageRecovery && !status?.environment_update_required),
  );
  const ideStatus = ideStatusQuery.data;
  const ideAvailable = Boolean(ideStatus?.available);
  const showClaudeWorkspace = Boolean(
    status?.ready &&
      !storageRecovery &&
      !managementPage &&
      ideAvailable &&
      (workspaceMode === "claude" || !workspaceModeExplicit),
  );

  const cliSessions = useCLISessions(
    Boolean(status && !busy && !storageRecovery && !showClaudeWorkspace),
    windowVisible,
  );

  const other = tabs.find((tab) => tab.id === layout.other);
  const split = Boolean(other && current && !showHome);
  const panes = useMemo(() => {
    if (!split) return current ? [current] : [];
    if (!current || !other) return [];
    return layout.side === "left" ? [current, other] : [other, current];
  }, [split, current, other, layout.side]);

  const webPanes = panes.filter((tab) => tab.kind !== "terminal");
  const dualBrowser = split && webPanes.length === 2;
  const leftId = dualBrowser ? (panes[0]?.id ?? "") : "";
  const rightId = dualBrowser ? (panes[1]?.id ?? "") : "";
  const nativeSplit = browser.split;
  const splitReady = dualBrowser
    ? nativeSplit?.left === leftId && nativeSplit?.right === rightId
    : !nativeSplit;
  const liveBrowser = webPanes.find((tab) => tab.id === browser.active) || webPanes[0];
  const liveBrowserVisible = Boolean(
    !managementPage &&
      !showHome &&
      status?.ready &&
      liveBrowser &&
      splitReady &&
      (!split || browser.active === liveBrowser.id),
  );

  const paneSide = useCallback(
    (id = ""): PaneSide | "" => {
      if (!split) return "";
      if (id === active) return layout.side || "left";
      return layout.side === "left" ? "right" : "left";
    },
    [split, active, layout.side],
  );

  // Sync Claude account registry when a login terminal closes.
  const finishedLogins = tabs
    .filter((tab) => tab.terminalKind === "claude-login" && tab.closed)
    .map((tab) => tab.id)
    .sort()
    .join(",");
  useEffect(() => {
    if (finishedLogins) claudeProfiles.load();
  }, [finishedLogins, claudeProfiles.load]);

  const groups = useMemo(() => projectGroups(status), [status]);
  const projects = useMemo(() => groups.map((group) => group.workspace), [groups]);
  const selectedWorkspace = selectedProject || status?.workspace || "";
  const workspace =
    groups.find((group) => group.folders.includes(selectedWorkspace))?.workspace ||
    selectedWorkspace;
  const contentWorkspace = terminal && !showHome ? current?.workspace || workspace : workspace;

  const setupProxy = needsProxySetup(settings, status, proxy);
  const network = connectionError
    ? { mode: "unknown" as const, label: "外网状态待确认" }
    : networkState(status);
  const runtimeLabel = connectionError
    ? "连接中断"
    : busy
      ? network.mode === "checking" || status?.job?.kind === "safety"
        ? "检查中"
        : status?.job?.kind === "stop"
          ? "停止中"
          : running
            ? "应用中"
            : "启动中"
      : status?.ready
        ? network.mode === "open"
          ? "运行中"
          : "离线可用"
        : running
          ? status?.environment_update_required
            ? "环境待更新"
            : "浏览器待恢复"
          : "已停止";

  const sidebarBoxMood = useMemo(
    () =>
      deriveBoxState({
        status,
        network,
        setupProgress,
        activeTerminalCount: tabs.filter((t) => t.kind === "terminal" && !t.closed).length,
        activeSessionCount:
          cliSessions.sessions.filter((s) => s.running).length +
          (showClaudeWorkspace && ideStatus?.running ? 1 : 0),
        setupProxy,
      }).mood,
    [
      status,
      network,
      setupProgress,
      tabs,
      cliSessions.sessions,
      showClaudeWorkspace,
      ideStatus?.running,
      setupProxy,
    ],
  );

  const downloads = useMemo(
    () => (Array.isArray(browser.downloads) ? browser.downloads : []) as DownloadItem[],
    [browser.downloads],
  );
  useDownloadNotifications(
    downloads,
    notify,
    Boolean(browser.uploads && browser.uploads.length > 0),
  );

  // Toast auto-dismissal
  useEffect(() => {
    if (!toast) return undefined;
    const timer = setTimeout(() => clearToast(), 4500);
    return () => clearTimeout(timer);
  }, [toast, clearToast]);

  // Management page focus + Escape/Cmd+W close bridge
  useEffect(() => {
    if (!managementPage) return undefined;
    document.getElementById(`${managementPage}-title`)?.focus();
    const close = () => {
      if (!document.querySelector('[role="dialog"], .settings-page')) {
        setManagementPage("");
      }
    };
    document.addEventListener("cage-close-modal", close);
    return () => document.removeEventListener("cage-close-modal", close);
  }, [managementPage, setManagementPage]);

  // Document title & active tab persistence
  useEffect(() => {
    if (current && current.kind !== "terminal") {
      lastBrowserTabRef.current = current.id;
    }
    document.title = `${
      current?.title && current.title !== "新标签页" ? `${current.title} · ` : ""
    }Lady Box`;
    if (active && !current?.incognito) {
      try {
        localStorage.setItem(clientStorageKey("cage-active"), active);
      } catch {
        // Optional persistence.
      }
    }
  }, [current, active]);

  // Tab metadata & ordered view projection
  const tabLayoutKey =
    status?.environment_identity_directory ||
    status?.environment_directory ||
    status?.workspace ||
    "";
  const metadata = useMemo<WorkspaceMetadata>(() => {
    const base: WorkspaceMetadata = {
      ...(savedTabs[tabLayoutKey] || {}),
      ...(privateTabMetadata[tabLayoutKey] || {}),
    };
    for (const tab of tabs) {
      if (tab.cli_session_id && tab.metadata_set) {
        const prevEntry = base[tab.id];
        base[tab.id] = {
          ...(typeof prevEntry === "object" && !Array.isArray(prevEntry) ? prevEntry : {}),
          title: tab.custom_title || tab.title,
          pinned: Boolean(tab.pinned),
        };
      }
    }
    return base;
  }, [savedTabs, privateTabMetadata, tabLayoutKey, tabs]);

  const claudeLabels = useMemo(
    () =>
      new Map(
        claudeProfiles.accounts?.map((account) => [account.id, account.label || account.email]),
      ),
    [claudeProfiles.accounts],
  );
  const claudeNumbers = useMemo(
    () => new Map(claudeProfiles.accounts?.map((account, index) => [account.id, index + 1])),
    [claudeProfiles.accounts],
  );
  const terminalAccountName = useCallback(
    (tab: WorkspaceTab) =>
      (tab.claude_account_id ? claudeLabels.get(tab.claude_account_id) : undefined) ||
      (tab.terminalKind === "claude-login"
        ? "新账号登录"
        : tab.claude_account_id
          ? "Claude 账号"
          : ""),
    [claudeLabels],
  );

  const displayTabs = useMemo(
    () =>
      orderedTabs(tabs, metadata).map((tab) =>
        tab.claude_account_id || tab.terminalKind === "claude-login"
          ? {
              ...tab,
              claudeLabel: terminalAccountName(tab),
              claudeAccountNumber: tab.claude_account_id
                ? claudeNumbers.get(tab.claude_account_id)
                : undefined,
            }
          : tab,
      ),
    [tabs, metadata, terminalAccountName, claudeNumbers],
  );
  const browserTabs = useMemo(
    () => displayTabs.filter((tab) => tab.kind !== "terminal"),
    [displayTabs],
  );
  const switchTabs = useMemo(
    () =>
      terminal && !showHome && current
        ? displayTabs.filter(
            (tab) => tab.kind === "terminal" && tab.workspace === current.workspace,
          )
        : dualBrowser
          ? browserTabs.filter((tab) =>
              current?.id === rightId ? tab.id === rightId : tab.id !== rightId,
            )
          : browserTabs,
    [terminal, showHome, current, displayTabs, dualBrowser, browserTabs, rightId],
  );

  // Workbench actions
  const openSettings = useCallback(
    (section = "keyboard") => {
      setSafetyOpen(false);
      openSettingsState(section);
    },
    [setSafetyOpen, openSettingsState],
  );

  const {
    action,
    select,
    openBrowserPage,
    newPage,
    showBrowserResult,
    splitBrowserBesideTerminal,
    previewLocalURL,
    openBrowserSettings,
    openInternalPage,
    openSettingsPageResult,
    openBrowser,
    navigate,
  } = useBrowserActions({
    defaultHomeUrl: settings?.browser_home_url,
    currentIncognito: current?.incognito,
    networkMode: network.mode,
    browserActive: browser.active,
    tabs,
    activeRef,
    lastBrowserTabRef,
    browserDismissedRef,
    remoteRef,
  });

  const { closeBrowser, splitDrag } = useSplitSync({
    tabs,
    webPanes,
    dualBrowser,
    leftId,
    rightId,
    split,
    busy,
    running,
    ready: Boolean(status?.ready),
    showHome,
    workspaceBoxRef,
    selectTab: select,
  });

  const {
    startEnvironment,
    createTerminal,
    newTerminal,
    newTerminalHere,
    openSessionTerminal,
    archiveSession,
    pinSession,
    closeTab,
    stop,
    cancelAutomaticExit,
    stopAndQuit,
    renameTab,
    updateSharedMetadata,
    changeTabMetadata,
    pinTab,
    reorder,
  } = useTerminalActions({
    queryClient,
    claudeProfiles,
    tabs,
    displayTabs,
    metadata,
    tabLayoutKey,
    groups,
    workspace,
    contentWorkspace,
    active,
    other,
    split,
    setupProgress: Boolean(setupProgress),
    terminalTriggerRef,
    startingRef,
    quitAfterStopRef,
    sessionOpenRequestRef,
    action,
    select,
    refreshStatus,
  });

  useWorkbenchKeyboard({
    status,
    current,
    switchTabs,
    active,
    busy,
    running,
    terminal,
    showHome,
    storageRecovery,
    remoteRef,
    terminalControlsRef,
    quitAfterStopRef,
    newPage,
    openBrowserPage,
    newTerminalHere,
    closeTab,
    selectTab: select,
    stopAndQuit,
    claudeWorkspaceActive: showClaudeWorkspace,
    onNewConversation: () => ideActionsRef.current?.newConversation(),
    onToggleIdeMode: () => ideActionsRef.current?.toggleLayoutMode(),
  });

  const openedProject = useCallback(
    async (path: string) => {
      await refreshSettings();
      await refreshStatus();
      setSelectedProject(path);
      closeProjectDialog();
      setHome(true);
    },
    [refreshSettings, refreshStatus, setSelectedProject, closeProjectDialog, setHome],
  );

  const focusHeader = useCallback(
    (tab?: WorkspaceTab) => {
      if (tab && tab.id !== activeRef.current) void select(tab.id, false);
    },
    [select],
  );

  const [browserZoom, setBrowserZoom] = useState(1);

  const { sidebarButton, terminalMenuAt, renderTerminalHeader, renderBrowserHeader } =
    useWorkbenchHeaders({
      workspace,
      groups,
      metadata,
      tabs,
      browserTabs,
      active,
      split,
      dualBrowser,
      leftId,
      rightId,
      busy,
      ready: Boolean(status?.ready),
      browserTabLayout,
      splitDrag,
      downloads,
      localPreviews,
      terminalTriggerRef,
      paneSide,
      terminalAccountName,
      action,
      select,
      closeTab,
      renameTab,
      pinTab,
      reorder,
      newPage,
      navigate,
      openBrowserPage,
      openBrowserSettings: () => openBrowserSettings("general"),
      browserZoom,
      onBrowserZoomChange: setBrowserZoom,
      closeBrowser,
      previewLocalURL,
      createTerminal,
    });

  const updateSettingsCache = useCallback(
    (next: Partial<WorkbenchSettings>) => {
      queryClient.setQueryData<WorkbenchSettings>(queryKeys.settings(), (previous) => ({
        ...previous,
        ...next,
      }));
    },
    [queryClient],
  );

  const toggleSidebar = useCallback(() => {
    if (!setSidebarCollapsed(!sidebarCollapsed, true)) {
      notify("未能保存界面偏好，请检查本地存储空间。");
    }
  }, [setSidebarCollapsed, sidebarCollapsed, notify]);

  const handleBrandClick = useCallback(() => {
    setManagementPage("");
    if (showClaudeWorkspace) {
      setWorkspaceMode("classic", true);
    }
    setHome(true);
  }, [setManagementPage, showClaudeWorkspace, setWorkspaceMode, setHome]);

  const handleToggleBrowser = useCallback(() => {
    if (showClaudeWorkspace) {
      setBrowserDrawerOpen(!browserDrawerOpen);
      return;
    }
    void openBrowser();
  }, [showClaudeWorkspace, setBrowserDrawerOpen, browserDrawerOpen, openBrowser]);

  const handleOpenBrowserFromControlCenter = useCallback(() => {
    if (showClaudeWorkspace) {
      setBrowserDrawerOpen(true);
      return;
    }
    void openBrowser();
  }, [showClaudeWorkspace, setBrowserDrawerOpen, openBrowser]);

  const handleOpenClaudeWeb = useCallback(() => {
    if (showClaudeWorkspace) {
      setBrowserDrawerOpen(true);
    }
    void openBrowserPage("https://claude.ai/");
  }, [showClaudeWorkspace, setBrowserDrawerOpen, openBrowserPage]);

  const handleOpenAccounts = useCallback(() => {
    openSettings("claude-accounts");
  }, [openSettings]);

  const handleLoginClaudeAccount = useCallback(
    (id?: string) => {
      closeSettings();
      if (showClaudeWorkspace) {
        setWorkspaceMode("classic", true);
      }
      return createTerminal(workspace, "claude-login", id);
    },
    [closeSettings, showClaudeWorkspace, setWorkspaceMode, createTerminal, workspace],
  );

  const browserActive = showClaudeWorkspace
    ? browserDrawerOpen
    : Boolean(
        !managementPage &&
          !showHome &&
          tabs.some((tab) => tab.id === active && tab.kind !== "terminal"),
      );

  const dialogs = (
    <WorkbenchDialogs
      status={status}
      tabs={tabs}
      metadata={metadata}
      remoteRef={remoteRef}
      onUpdateSharedMetadata={updateSharedMetadata}
      onChangeTabMetadata={changeTabMetadata}
      onCancelAutomaticExit={cancelAutomaticExit}
      onStopAndQuit={stopAndQuit}
    />
  );

  if (fatal) {
    return (
      <>
        <FatalBootScreen message={fatal} />
        {dialogs}
      </>
    );
  }

  if (!status || !settings) {
    return (
      <>
        <ConnectingBootScreen />
        {dialogs}
      </>
    );
  }

  return (
    <SafetyChecklistContext.Provider value={() => setSafetyOpen(true)}>
      <div
        className={`app flex-1 min-w-0 w-full h-dvh flex flex-col overflow-hidden bg-sidebar ${sidebarCollapsed ? "sidebar-collapsed" : ""}`}
      >
        <div
          className={`workbench-shell flex flex-col h-full min-h-0 ${
            settingsOpen
              ? "settings-open [&_.workbench-topbar]:invisible [&_.workbench-topbar]:pointer-events-none [&_.workspace-sidebar]:invisible [&_.workspace-sidebar]:pointer-events-none [&_.ide-workspace-shell]:invisible [&_.ide-workspace-shell]:pointer-events-none [&_.workbench-main]:invisible [&_.workbench-main]:pointer-events-none"
              : ""
          }`}
          inert={settingsOpen || undefined}
        >
          <WorkbenchTopBar
            status={status}
            settings={settings}
            proxy={proxy}
            running={running}
            busy={busy}
            runtimeLabel={runtimeLabel}
            network={network}
            boxMood={sidebarBoxMood}
            setupProxy={setupProxy}
            sidebarCollapsed={sidebarCollapsed}
            appUpdates={appUpdates}
            browserTabCount={browserTabs.length}
            browserActive={browserActive}
            claudeAccounts={claudeProfiles.accounts ?? []}
            onToggleSidebar={toggleSidebar}
            onBrandClick={handleBrandClick}
            onToggleBrowser={handleToggleBrowser}
            onOpenBrowser={handleOpenBrowserFromControlCenter}
            onOpenClaudeWeb={handleOpenClaudeWeb}
            onOpenAccounts={handleOpenAccounts}
            onStart={() => startEnvironment({})}
            onStop={stop}
          />

          <div className="workbench-body flex flex-1 min-h-0 min-w-0">
            {showClaudeWorkspace ? (
              <div className="workbench-main flex flex-col flex-1 min-w-0 min-h-0">
                {connectionError && (
                  <div className={CONNECTION_BANNER} role="alert">
                    工作台连接中断，后台状态暂时未知。
                    <button
                      type="button"
                      className={BTN_BASE}
                      onClick={() =>
                        nativeAvailable() ? void native("reconnect") : location.reload()
                      }
                    >
                      重新连接工作台
                    </button>
                  </div>
                )}
                <Suspense fallback={<ConnectingBootScreen />}>
                  <IdeWorkspaceView
                    ideStatus={ideStatus}
                    selectedProject={selectedProject || status.workspace || ""}
                    sidebarCollapsed={sidebarCollapsed}
                    settingsOpen={settingsOpen}
                    ready={Boolean(status.ready)}
                    busy={busy}
                    keyboard={status.keyboard}
                    systemClipboard={browser.capabilities?.systemClipboard !== false}
                    accounts={claudeProfiles.accounts ?? []}
                    browserTabs={browserTabs}
                    activeBrowserTabId={browser.active}
                    browserBack={Boolean(browser.back)}
                    browserForward={Boolean(browser.forward)}
                    remoteRef={remoteRef}
                    onBrowserAction={action}
                    onNavigateBrowser={(tabId, address) => void navigate(tabId, address)}
                    onSelectBrowserTab={(tabId) => void select(tabId)}
                    onOpenBrowserSettings={() => {
                      setWorkspaceMode("classic", true);
                      void openBrowserSettings("general");
                    }}
                    onOpenProject={() => openProjectDialog("")}
                    onManageAccounts={handleOpenAccounts}
                    onOpenSettings={() => openSettings("keyboard")}
                    onNotify={notify}
                    onFallbackClipboard={(text, message) => openTransfer({ text, message })}
                    onRegisterActions={(actions) => {
                      ideActionsRef.current = actions;
                    }}
                  />
                </Suspense>
              </div>
            ) : (
              <>
                {!sidebarCollapsed && (
                  <WorkspaceSidebar
                    workspace={selectedProject || status.workspace || ""}
                    projects={projects}
                    projectGroups={groups}
                    tabs={displayTabs}
                    sessions={cliSessions.sessions.map((session) => ({
                      ...session,
                      claudeAccountNumber: session.account_id
                        ? claudeNumbers.get(session.account_id)
                        : undefined,
                    }))}
                    sessionError={cliSessions.error}
                    sessionRefreshing={cliSessions.loading}
                    onSessionRefresh={cliSessions.refresh}
                    onSessionOpen={openSessionTerminal}
                    openingSession={openingSession}
                    sessionOpenError={sessionOpenError}
                    onSessionArchive={(session: CLISessionEntry, anchor?: HTMLElement | null) =>
                      void archiveSession(session, anchor)
                    }
                    onSessionPin={(session: CLISessionEntry) => void pinSession(session)}
                    onSessionRename={(session: CLISessionEntry) =>
                      openRename({ id: session.id, title: session.title || "", session: true })
                    }
                    saved={metadata}
                    active={managementPage ? "" : active}
                    home={!managementPage && showHome}
                    busy={busy || storageRecovery}
                    ready={status.ready}
                    running={running}
                    ideAvailable={ideAvailable}
                    onOpenClaudeWorkspace={() => setWorkspaceMode("claude", true)}
                    onHome={() => {
                      setManagementPage("");
                      setHome(true);
                    }}
                    onOpenProject={(path = "") => openProjectDialog(path)}
                    onSelect={select}
                    onClose={closeTab}
                    onRename={renameTab}
                    onPin={pinTab}
                    splitDrag={splitDrag}
                    onReorder={reorder}
                    onSessionReorder={(path: string, order: string[]) =>
                      changeTabMetadata({
                        ...metadata,
                        sessionOrder: { ...metadata.sessionOrder, [path]: order },
                      })
                    }
                    onProjectSelect={setSelectedProject}
                    onNewTerminal={newTerminal}
                    terminalMenuAt={terminalMenuAt}
                    onSettings={openSettings}
                  />
                )}

                <div
                  className={`workbench-main flex flex-col flex-1 min-w-0 min-h-0 pt-0 pr-1.5 pb-1.5 ${
                    sidebarCollapsed ? "pl-1.5" : "pl-0"
                  }`}
                >
                  <div className="workbench-main-frame flex flex-col flex-1 min-w-0 min-h-0 rounded-xl border border-ds-card-border bg-paper overflow-hidden">
                    {browserError && running && !connectionError && (
                      <div className={CONNECTION_BANNER} role="status">
                        <span>客机浏览器暂时无法连接。{browserError}</span>
                        <button
                          type="button"
                          className={BTN_BASE}
                          onClick={() => void refreshStatus()}
                        >
                          重试
                        </button>
                      </div>
                    )}

                    {connectionError && (
                      <div className={CONNECTION_BANNER} role="alert">
                        工作台连接中断，后台状态暂时未知。
                        <button
                          type="button"
                          className={BTN_BASE}
                          onClick={() =>
                            nativeAvailable() ? void native("reconnect") : location.reload()
                          }
                        >
                          重新连接工作台
                        </button>
                      </div>
                    )}

                    <WorkbenchWorkspace
                      status={status}
                      settings={settings}
                      tabs={tabs}
                      browserTabs={browserTabs}
                      panes={panes}
                      webPanes={webPanes}
                      liveBrowser={liveBrowser}
                      dualBrowser={dualBrowser}
                      split={split}
                      splitReady={splitReady}
                      liveBrowserVisible={liveBrowserVisible}
                      showHome={showHome}
                      busy={busy}
                      storageRecovery={storageRecovery}
                      workspace={workspace}
                      metadata={metadata}
                      claudeProfiles={claudeProfiles}
                      workspaceBoxRef={workspaceBoxRef}
                      remoteRef={remoteRef}
                      terminalControlsRef={terminalControlsRef}
                      splitDrag={splitDrag}
                      paneSide={paneSide}
                      sidebarButton={sidebarButton}
                      renderTerminalHeader={renderTerminalHeader}
                      renderBrowserHeader={renderBrowserHeader}
                      onCreateTerminal={createTerminal}
                      onSelectTab={select}
                      onCloseTab={closeTab}
                      onRenameTab={renameTab}
                      onPinTab={pinTab}
                      onReorderTabs={reorder}
                      onNewPage={newPage}
                      onOpenBrowserSettings={openBrowserSettings}
                      browserZoom={browserZoom}
                      onOpenInternalPage={openInternalPage}
                      onOpenSettingsPageResult={openSettingsPageResult}
                      onSaveSettings={updateSettingsCache}
                      onShowBrowserResult={showBrowserResult}
                      onTerminalLoginTab={splitBrowserBesideTerminal}
                      onLocalURL={(terminalTabId, target) =>
                        setLocalPreviews((previous) =>
                          previous[terminalTabId]?.url === target.url
                            ? previous
                            : { ...previous, [terminalTabId]: target },
                        )
                      }
                      onFocusHeader={focusHeader}
                      welcomeProps={{
                        status,
                        running,
                        busy,
                        storageRecovery,
                        setupProgress,
                        setupProxy,
                        network,
                        runtimeLabel,
                        workspace,
                        contentWorkspace,
                        projects,
                        groups,
                        displayTabs,
                        browserTabs,
                        cliSessions: cliSessions.sessions,
                        metadata,
                        terminalTriggerRef,
                        terminalMenuAt,
                        onStartEnvironment: startEnvironment,
                        onStop: stop,
                        onNewTerminal: newTerminal,
                        onNewTerminalHere: () => newTerminalHere(),
                        onOpenBrowser: openBrowser,
                        onSelectTab: select,
                        onOpenSessionTerminal: openSessionTerminal,
                      }}
                      boxStatusProps={{
                        status,
                        proxy,
                        network,
                        runtimeLabel,
                        setupProgress,
                        setupProxy,
                        projects,
                        projectGroups: groups,
                        tabs: displayTabs,
                        browserTabs,
                        cliSessions: cliSessions.sessions,
                        claudeProfiles,
                        windowVisible,
                        ideAvailable,
                        onBackToWorkspace: () => setManagementPage(""),
                        onOpenClaudeWorkspace: ideAvailable
                          ? () => {
                              setManagementPage("");
                              setWorkspaceMode("claude", true);
                            }
                          : undefined,
                        onStartEnvironment: startEnvironment,
                        onStopEnvironment: stop,
                        onOpenProject: (path = "") => openProjectDialog(path),
                        onNewTerminal: (path) => newTerminal(path),
                        onOpenBrowser: openBrowser,
                        onOpenSafety: () => setSafetyOpen(true),
                        onOpenSettings: openSettings,
                        onOpenAccounts: handleOpenAccounts,
                        onNotify: notify,
                      }}
                    />
                  </div>
                </div>
              </>
            )}
          </div>
        </div>

        <WorkbenchToast message={toast} onDismiss={clearToast} />

        <BrowserUploads
          requests={
            status.ready ? ((browser.uploads as UploadRequestItem[] | undefined) ?? []) : []
          }
          onStatus={notify}
        />

        {settingsOpen && (
          <Suspense
            fallback={
              <section
                className="settings-page fixed inset-0 z-20 flex bg-sidebar"
                aria-label="设置"
              />
            }
          >
            <SettingsPanel
              current={settings}
              status={status}
              claudeProfiles={claudeProfiles}
              tabs={tabs}
              onLoginClaudeAccount={handleLoginClaudeAccount}
              initialSection={settingsSection}
              onClose={closeSettings}
              onSaved={refreshSettings}
              onConfirm={confirm}
            />
          </Suspense>
        )}

        {projectDialog && (
          <Suspense fallback={null}>
            <ProjectDialog
              current={settings}
              status={{ ...status, workspace: status.workspace || "" }}
              initialPath={projectDialog.path}
              onClose={closeProjectDialog}
              onSettings={() => {
                closeProjectDialog();
                openSettings("project");
              }}
              onOpened={openedProject}
              onRemoved={async (removed: string, nextWorkspace = "") => {
                await refreshSettings();
                await refreshStatus();
                const removedFolders = groups.find((group) => group.workspace === removed)
                  ?.folders || [removed];
                if (removedFolders.includes(selectedProject)) {
                  setSelectedProject(nextWorkspace);
                }
              }}
            />
          </Suspense>
        )}

        {safetyOpen && (
          <Suspense fallback={null}>
            <SafetyPanel
              status={
                connectionError
                  ? {
                      ...status,
                      safety: {
                        ...status.safety,
                        gate: null,
                        error: "控制服务连接中断，无法确认当前外网状态",
                      },
                    }
                  : status
              }
              onClose={() => setSafetyOpen(false)}
              onSettings={openSettings}
              onOpenPage={openBrowserPage}
              onConfirm={confirm}
            />
          </Suspense>
        )}

        {dialogs}
      </div>
    </SafetyChecklistContext.Provider>
  );
}

function AppearanceMotionBridge({ children }: { children: ReactNode }) {
  const { appearance } = useAppearance();
  return <MotionRoot reducedMotion={reducedMotionMode(appearance)}>{children}</MotionRoot>;
}

/** Root workbench shell providing appearance theming and motion config. */
export function Workbench() {
  return (
    <AppearanceProvider>
      <AppearanceMotionBridge>
        <AppContent />
      </AppearanceMotionBridge>
    </AppearanceProvider>
  );
}

export default Workbench;
