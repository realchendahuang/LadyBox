import { useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, LoaderCircle, RefreshCw, Wrench } from "lucide-react";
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
import { SectionErrorBoundary } from "./components/SectionErrorBoundary";
import { ConnectingBootScreen, FatalBootScreen } from "./components/WorkbenchBootScreens";
import { WorkbenchDialogs } from "./components/WorkbenchDialogs";
import { WorkbenchToast } from "./components/WorkbenchToast";
import { WorkbenchTopBar } from "./components/WorkbenchTopBar";
import { WorkbenchWelcome } from "./components/WorkbenchWelcome";
import { deriveBoxState } from "./features/box-status/boxStateMachine";
import { useIdeStatus } from "./features/ide/useIdeWorkspace";
import { useClaudeProviders } from "./features/providers/useClaudeProviders";
import { useBrowserActions } from "./hooks/useBrowserActions";
import { useEnvironmentActions } from "./hooks/useEnvironmentActions";
import { useWorkbenchKeyboard } from "./hooks/useWorkbenchKeyboard";
import { useWorkbenchSession } from "./hooks/useWorkbenchSession";
import { AnimatePresence, MotionRoot, reducedMotionMode } from "./motion";
import { needsProxySetup } from "./onboarding-state";
import { BTN_BASE, BTN_PRIMARY, CONNECTION_BANNER } from "./panel-ui";
import { SafetyChecklistContext } from "./safety-message";
import { networkState } from "./safety-state";
import {
  projectGroups,
  useClientContextStore,
  useIdeStore,
  useOverlayStore,
  useWorkbenchStore,
  useWorkspaceStore,
  type WorkspaceTab,
} from "./stores";
import type { WorkbenchRemoteHandle, WorkbenchSettings, WorkbenchStatus } from "./types/workbench";
import { projectName } from "./workspace-state";

const BoxStatusPage = lazy(() =>
  import("./features/box-status/BoxStatusPage").then((mod) => ({ default: mod.BoxStatusPage })),
);
const BrowserSettingsPage = lazy(() =>
  import("./browser-settings").then((mod) => ({ default: mod.BrowserSettingsPage })),
);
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

/** Main interactive workbench application built around the unified code-server workspace. */
export function AppContent() {
  const queryClient = useQueryClient();

  const claudeProfiles = useClaudeAccounts();
  const appUpdates = useAppUpdates();
  const activeConnectionId = useClientContextStore((state) => state.context.connection_id);

  // Sync active connection ID to macOS native shell for menu-bar diagnostics export.
  useEffect(() => {
    const normalized = activeConnectionId.trim();
    if (!normalized) return;
    try {
      const bridge = window as unknown as {
        webkit?: {
          messageHandlers?: {
            cageConnection?: {
              postMessage: (body: { connection_id: string }) => void;
            };
          };
        };
      };
      bridge.webkit?.messageHandlers?.cageConnection?.postMessage({
        connection_id: normalized,
      });
    } catch {
      // Ignore outside macOS WKWebView.
    }
  }, [activeConnectionId]);

  // Workbench UI store state & actions
  const managementPage = useWorkbenchStore((state) => state.managementPage);
  const settingsOpen = useWorkbenchStore((state) => state.settingsOpen);
  const settingsSection = useWorkbenchStore((state) => state.settingsSection);
  const settingsIntent = useWorkbenchStore((state) => state.settingsIntent);
  const sidebarCollapsed = useWorkbenchStore((state) => state.sidebarCollapsed);
  const browserTabLayout = useWorkbenchStore((state) => state.browserTabLayout);
  const selectedProject = useWorkbenchStore((state) => state.selectedProject);
  const fatal = useWorkbenchStore((state) => state.fatal);
  const connectionError = useWorkbenchStore((state) => state.connectionError);
  const browserError = useWorkbenchStore((state) => state.browserError);

  const setManagementPage = useWorkbenchStore((state) => state.setManagementPage);
  const openSettingsState = useWorkbenchStore((state) => state.openSettings);
  const closeSettings = useWorkbenchStore((state) => state.closeSettings);
  const setSelectedProject = useWorkbenchStore((state) => state.setSelectedProject);
  const setSidebarCollapsed = useWorkbenchStore((state) => state.setSidebarCollapsed);
  const setBrowserTabLayout = useWorkbenchStore((state) => state.setBrowserTabLayout);

  const ideLayoutMode = useIdeStore((state) => state.layoutMode);
  const ideActiveProject = useIdeStore((state) => state.activeProject);
  const browserDrawerOpen = useIdeStore((state) => state.browserDrawerOpen);
  const setBrowserDrawerOpen = useIdeStore((state) => state.setBrowserDrawerOpen);

  // Isolated browser tabs store
  const tabs = useWorkspaceStore((state) => state.tabs);
  const browser = useWorkspaceStore((state) => state.browser);

  // Overlay dialogs & toast store
  const toast = useOverlayStore((state) => state.toast);
  const projectDialog = useOverlayStore((state) => state.projectDialog);
  const safetyOpen = useOverlayStore((state) => state.safetyOpen);

  const notify = useOverlayStore((state) => state.notify);
  const clearToast = useOverlayStore((state) => state.clearToast);
  const confirm = useOverlayStore((state) => state.confirm);
  const openProjectDialog = useOverlayStore((state) => state.openProjectDialog);
  const closeProjectDialog = useOverlayStore((state) => state.closeProjectDialog);
  const openTransfer = useOverlayStore((state) => state.openTransfer);
  const setSafetyOpen = useOverlayStore((state) => state.setSafetyOpen);

  // DOM & imperative handle refs
  const remoteRef = useRef<WorkbenchRemoteHandle | null>(null);
  const startingRef = useRef(false);
  const quitAfterStopRef = useRef<{ id: string | null } | null>(null);
  const browserDismissedRef = useRef(false);
  const [browserSettingsSection, setBrowserSettingsSection] = useState("general");
  const ideActionsRef = useRef<{
    newConversation: () => void;
    toggleLayoutMode: () => void;
    toggleTerminal: () => void;
    newTerminal: () => void;
    selectProject: (project: string) => void;
  } | null>(null);

  const { status, settings, proxy, windowVisible, refreshSettings, refreshStatus } =
    useWorkbenchSession({
      remoteRef,
      browserDismissedRef,
    });

  const storageRecovery = Boolean(status?.storage_recovery?.required);
  const busy = Boolean(status?.job?.running);
  const running = Boolean(status?.vm_running);
  const setupProgress = busy || status?.job?.error ? status?.job?.setup_progress : undefined;

  const ideStatusQuery = useIdeStatus(
    Boolean(status?.ready && !storageRecovery && !status?.environment_update_required),
  );
  const ideStatus = ideStatusQuery.data;
  const ideAvailable = Boolean(ideStatus?.available);

  const showWelcome = Boolean(storageRecovery || !running || !status?.ready);
  const showWorkspace = Boolean(!showWelcome && !managementPage && ideAvailable);
  const mountIdeWorkspace = Boolean(!showWelcome && ideAvailable);
  const showIdeRecovery = Boolean(!showWelcome && !managementPage && !ideAvailable);

  const claudeProviders = useClaudeProviders(Boolean(status && !storageRecovery));

  // Invalidate warm code-server iframe pool whenever the VM stops or becomes unready so
  // remounting never reuses a consumed one-time ticket (401 ide_ticket_invalid).
  useEffect(() => {
    if (!status?.ready) {
      useIdeStore.getState().invalidatePool();
    }
  }, [status?.ready]);

  const groups = useMemo(() => projectGroups(status), [status]);
  const projects = useMemo(() => groups.map((group) => group.workspace), [groups]);

  const setupProxy = needsProxySetup(settings, status, proxy);
  const resolvedProviderMode =
    ideStatus?.active_mode === "provider" || ideStatus?.active_mode === "subscription"
      ? ideStatus.active_mode
      : claudeProviders.state?.active_mode === "provider"
        ? "provider"
        : "subscription";
  const activeProviderId =
    resolvedProviderMode === "provider"
      ? ideStatus?.active_provider_id || claudeProviders.state?.active_provider_id || ""
      : "";
  const activeProviderRecord =
    resolvedProviderMode === "provider"
      ? (claudeProviders.state?.providers.find((item) => item.id === activeProviderId) ?? null)
      : null;
  const activeProviderName =
    resolvedProviderMode === "provider"
      ? activeProviderRecord?.name || ideStatus?.active_provider_name || ""
      : "";
  const activeProviderModel =
    resolvedProviderMode === "provider"
      ? activeProviderRecord?.default_model || ideStatus?.active_provider_model || ""
      : "";
  const customProviderActive = Boolean(
    resolvedProviderMode === "provider" && (activeProviderName || activeProviderId),
  );
  const accountSignedIn = Boolean(
    claudeProfiles.detectionStatus === "signed_in" ||
      claudeProfiles.detected?.email ||
      claudeProfiles.detected?.id ||
      (claudeProfiles.accounts ?? []).some((acc) => acc.status !== "signed_out"),
  );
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
          : status?.job?.kind === "restart"
            ? "重启中"
            : running
              ? "应用中"
              : "启动中"
      : status?.ready
        ? network.mode === "open"
          ? "运行中"
          : setupProxy
            ? customProviderActive
              ? "桥接运行中"
              : "离线运行中"
            : "离线可用"
        : running
          ? status?.environment_update_required
            ? "环境待更新"
            : "浏览器待恢复"
          : "未启动";

  const sidebarBoxMood = useMemo(
    () =>
      deriveBoxState({
        status,
        network,
        setupProgress,
        activeTerminalCount: 0,
        activeSessionCount: showWorkspace && ideStatus?.running ? 1 : 0,
        setupProxy,
        customProviderActive,
        activeProviderName,
        activeProviderModel,
      }).mood,
    [
      status,
      network,
      setupProgress,
      showWorkspace,
      ideStatus?.running,
      setupProxy,
      customProviderActive,
      activeProviderName,
      activeProviderModel,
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
        if (managementPage === "browser-settings") {
          setBrowserDrawerOpen(true);
        }
        setManagementPage("");
      }
    };
    document.addEventListener("cage-close-modal", close);
    return () => document.removeEventListener("cage-close-modal", close);
  }, [managementPage, setManagementPage, setBrowserDrawerOpen]);

  // Document title synchronization
  useEffect(() => {
    if (managementPage === "box-status") {
      document.title = "环境状态 · LadyBox";
    } else if (managementPage === "browser-settings") {
      document.title = "浏览器设置 · LadyBox";
    } else if (managementPage === "claude-accounts") {
      document.title = "Claude 账号 · LadyBox";
    } else if (showWorkspace) {
      const targetProject = ideActiveProject || selectedProject || status?.workspace || "";
      const label = targetProject ? projectName(targetProject, groups) : "";
      document.title = label ? `${label} · LadyBox` : "LadyBox";
    } else {
      document.title = "工作台 · LadyBox";
    }
  }, [managementPage, showWorkspace, ideActiveProject, selectedProject, status?.workspace, groups]);

  const browserTabs = useMemo(() => tabs.filter((tab) => tab.kind !== "terminal"), [tabs]);
  const activeDrawerBrowserTab = useMemo(
    () => browserTabs.find((tab) => tab.id === browser.active) ?? browserTabs[0],
    [browserTabs, browser.active],
  );

  const openSettings = useCallback(
    (section = "keyboard", intent = "") => {
      setSafetyOpen(false);
      openSettingsState(section, intent);
    },
    [setSafetyOpen, openSettingsState],
  );

  const {
    action,
    select,
    openBrowserPage,
    openBrowserSettings,
    openInternalPage,
    openSettingsPageResult,
    openBrowser,
    navigate,
  } = useBrowserActions({
    defaultHomeUrl: settings?.browser_home_url,
    networkMode: network.mode,
    setupProxy,
    browserActive: browser.active,
    tabs: browserTabs,
    browserDismissedRef,
    remoteRef,
    onOpenSettingsSection: setBrowserSettingsSection,
  });

  const { startEnvironment, closeTab, stop, restartEnvironment, cancelAutomaticExit, stopAndQuit } =
    useEnvironmentActions({
      queryClient,
      setupProgress: Boolean(setupProgress),
      startingRef,
      quitAfterStopRef,
      action,
      refreshStatus,
    });

  const toggleSidebar = useCallback(() => {
    if (!setSidebarCollapsed(!sidebarCollapsed, true)) {
      notify("未能保存界面偏好，请检查本地存储空间。");
    }
  }, [setSidebarCollapsed, sidebarCollapsed, notify]);

  const handleNewDrawerBrowserTab = useCallback(
    (incognito = false) => {
      return openBrowserPage(
        setupProxy || network.mode !== "open"
          ? "about:blank"
          : settings?.browser_home_url || "https://www.bing.com/",
        incognito,
      );
    },
    [openBrowserPage, setupProxy, network.mode, settings?.browser_home_url],
  );

  const handleReloadBrowser = useCallback(
    (tabId: string) => action("/browser/reload", { id: tabId }),
    [action],
  );

  useWorkbenchKeyboard({
    status,
    busy,
    running,
    storageRecovery,
    remoteRef,
    quitAfterStopRef,
    stopAndQuit,
    workspaceActive: showWorkspace,
    ideLayoutMode,
    browserDrawerOpen,
    activeDrawerBrowserTab,
    ideOrigin: ideStatus?.origin || "",
    onToggleSidebar: toggleSidebar,
    onToggleTerminal: () => ideActionsRef.current?.toggleTerminal(),
    onNewTerminal: () => ideActionsRef.current?.newTerminal(),
    onNewConversation: () => ideActionsRef.current?.newConversation(),
    onToggleIdeMode: () => ideActionsRef.current?.toggleLayoutMode(),
    onNewDrawerTab: () => handleNewDrawerBrowserTab(false),
    onNewDrawerIncognitoTab: () => handleNewDrawerBrowserTab(true),
    onCloseDrawerTab: (tab) => closeTab(tab),
    onReloadBrowser: handleReloadBrowser,
  });

  const openedProject = useCallback(
    async (path: string) => {
      const prevStatus = queryClient.getQueryData<WorkbenchStatus>(queryKeys.status());
      const prevFolders = new Set(projectGroups(prevStatus).flatMap((group) => group.folders));
      await refreshSettings();
      await refreshStatus();
      const latestStatus = queryClient.getQueryData<WorkbenchStatus>(queryKeys.status());
      const latestGroups = projectGroups(latestStatus);
      const nextFolders = new Set(latestGroups.flatMap((group) => group.folders));
      const ideStore = useIdeStore.getState();
      const evictedFolders: string[] = [];
      for (const dir of prevFolders) {
        if (!nextFolders.has(dir)) {
          evictedFolders.push(dir);
          ideStore.removePoolEntry(dir);
        }
      }
      if (evictedFolders.includes(ideStore.activeProject)) {
        ideStore.setActiveSessionId("");
        ideStore.setActiveProject(path);
      }
      const targetFolders = latestGroups.find(
        (group) => group.workspace === path || group.folders.includes(path),
      )?.folders || [path];
      const isTemporaryMount =
        latestStatus?.project_mount_modes?.[path] === "sshfs" ||
        targetFolders.some((folder) => latestStatus?.project_mount_modes?.[folder] === "sshfs");
      if (latestStatus?.virtiofs_upgrade_available && isTemporaryMount) {
        notify("项目已连接；点击侧栏「重启提速」可切换原生高速直通");
      }
      void Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.ide.sessions() }),
        queryClient.invalidateQueries({ queryKey: queryKeys.ide.status() }),
      ]);
      setSelectedProject(path);
      if (path) {
        ideActionsRef.current?.selectProject(path);
      }
      closeProjectDialog();
    },
    [refreshSettings, refreshStatus, queryClient, notify, setSelectedProject, closeProjectDialog],
  );

  const updateSettingsCache = useCallback(
    (next: Partial<WorkbenchSettings>) => {
      queryClient.setQueryData<WorkbenchSettings>(queryKeys.settings(), (previous) => ({
        ...previous,
        ...next,
      }));
    },
    [queryClient],
  );

  const handleBrandClick = useCallback(() => {
    if (managementPage) {
      if (managementPage === "browser-settings") {
        setBrowserDrawerOpen(true);
      }
      setManagementPage("");
      return;
    }
    if (!showWelcome) {
      setManagementPage("box-status");
    }
  }, [managementPage, setBrowserDrawerOpen, setManagementPage, showWelcome]);

  const handleToggleBrowser = useCallback(() => {
    if (managementPage) {
      setManagementPage("");
      setBrowserDrawerOpen(true);
      return;
    }
    setBrowserDrawerOpen(!browserDrawerOpen);
  }, [managementPage, setManagementPage, setBrowserDrawerOpen, browserDrawerOpen]);

  const handleOpenBrowserFromControlCenter = useCallback(() => {
    setManagementPage("");
    setBrowserDrawerOpen(true);
  }, [setManagementPage, setBrowserDrawerOpen]);

  const handleOpenClaudeWeb = useCallback(async () => {
    if (setupProxy) {
      const goConfigure = await confirm({
        title: "请先配置代理",
        body: "",
        confirm: "去配置代理",
        cancel: "取消",
      });
      if (goConfigure === true) {
        openSettings("network", "add-proxy-source");
      }
      return;
    }
    if (network.mode !== "open") {
      notify("外网未放行");
      setSafetyOpen(true);
      return;
    }
    setManagementPage("");
    setBrowserDrawerOpen(true);
    await openBrowserPage("https://claude.ai/");
  }, [
    setupProxy,
    network.mode,
    confirm,
    openSettings,
    notify,
    setSafetyOpen,
    setManagementPage,
    setBrowserDrawerOpen,
    openBrowserPage,
  ]);

  const handleOpenAccounts = useCallback(() => {
    openSettings("claude-accounts");
  }, [openSettings]);

  const handleOpenProviders = useCallback(() => {
    openSettings("providers");
  }, [openSettings]);

  const handleStartFromOverlay = useCallback(() => {
    closeSettings();
    closeProjectDialog();
    setManagementPage("");
    void startEnvironment({});
  }, [closeSettings, closeProjectDialog, setManagementPage, startEnvironment]);

  const handleLoginClaudeAccount = useCallback(
    async (id?: string) => {
      if (!running || !status?.ready) {
        notify("请先启动隔离环境");
        return;
      }
      if (setupProxy) {
        const goConfigure = await confirm({
          title: "请先配置代理",
          body: "",
          confirm: "去配置代理",
          cancel: "取消",
        });
        if (goConfigure === true) {
          openSettings("network", "add-proxy-source");
        }
        return;
      }
      if (network.mode !== "open") {
        notify("外网未放行");
        closeSettings();
        setSafetyOpen(true);
        return;
      }
      try {
        await claudeProfiles.load({
          action: "prepare_login",
          ...(id ? { id } : {}),
        });
        useIdeStore.getState().invalidatePool();
        void queryClient.invalidateQueries({ queryKey: queryKeys.ide.status() });
        closeSettings();
        setManagementPage("");
        notify("已切换账号");
      } catch (error) {
        notify(error instanceof Error ? error.message : String(error));
      }
    },
    [
      running,
      status?.ready,
      setupProxy,
      confirm,
      openSettings,
      network.mode,
      notify,
      closeSettings,
      setSafetyOpen,
      claudeProfiles,
      queryClient,
      setManagementPage,
    ],
  );

  const browserSettingsTab: WorkspaceTab = useMemo(() => {
    const existing = browserTabs.find((tab) => !tab.incognito) ?? browserTabs[0];
    return {
      ...(existing ?? { id: "browser-settings" }),
      kind: "browser-settings",
      url: `ladybox://settings#${browserSettingsSection}`,
    };
  }, [browserTabs, browserSettingsSection]);

  const browserActive = Boolean(showWorkspace && browserDrawerOpen);

  const dialogs = (
    <WorkbenchDialogs
      status={status}
      remoteRef={remoteRef}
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
              ? "settings-open [&_.workbench-topbar]:invisible [&_.workbench-topbar]:pointer-events-none [&_.ide-workspace-shell]:invisible [&_.ide-workspace-shell]:pointer-events-none [&_.workbench-main]:invisible [&_.workbench-main]:pointer-events-none"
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
            providersState={claudeProviders.state}
            ideStatus={ideStatus}
            onToggleSidebar={toggleSidebar}
            onBrandClick={handleBrandClick}
            onToggleBrowser={handleToggleBrowser}
            onOpenBrowser={handleOpenBrowserFromControlCenter}
            onOpenClaudeWeb={handleOpenClaudeWeb}
            onOpenAccounts={handleOpenAccounts}
            onOpenProviders={handleOpenProviders}
            onStart={() => startEnvironment({})}
            onStop={stop}
          />

          <div className="workbench-body relative flex flex-1 min-h-0 min-w-0">
            {mountIdeWorkspace && (
              <div
                className={`workbench-main flex flex-col flex-1 min-w-0 min-h-0 ${
                  showWorkspace ? "" : "absolute inset-0 invisible pointer-events-none -z-10"
                }`}
                aria-hidden={!showWorkspace || undefined}
                inert={!showWorkspace || undefined}
              >
                {showWorkspace && connectionError && (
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
                <Suspense
                  fallback={
                    showWorkspace ? (
                      <div
                        className="flex flex-1 min-h-0 items-center justify-center bg-sidebar text-xs text-muted gap-2"
                        role="status"
                      >
                        <LoaderCircle
                          size={15}
                          strokeWidth={1.65}
                          className="spin text-accent"
                          aria-hidden="true"
                        />
                        <span>正在载入工作区…</span>
                      </div>
                    ) : null
                  }
                >
                  <SectionErrorBoundary
                    section="ide-workspace"
                    title="工作区显示遇到异常"
                    className="flex flex-1 min-w-0 min-h-0"
                    resetKeys={[activeConnectionId, ideActiveProject]}
                    onBackToWorkbench={() => setManagementPage("box-status")}
                    backLabel="查看环境状态"
                  >
                    <IdeWorkspaceView
                      ideStatus={ideStatus}
                      selectedProject={selectedProject || status.workspace || ""}
                      sidebarCollapsed={sidebarCollapsed}
                      settingsOpen={settingsOpen}
                      workspaceVisible={showWorkspace}
                      ready={Boolean(status.ready)}
                      running={running}
                      busy={busy}
                      projectMountModes={status.project_mount_modes}
                      virtiofsUpgradeAvailable={Boolean(status.virtiofs_upgrade_available)}
                      onRestartEnvironment={restartEnvironment}
                      keyboard={status.keyboard}
                      systemClipboard={browser.capabilities?.systemClipboard !== false}
                      setupProxy={setupProxy}
                      networkMode={network.mode}
                      accountSignedIn={accountSignedIn}
                      accountsLoaded={claudeProfiles.accounts !== null}
                      accounts={claudeProfiles.accounts ?? []}
                      exitNodes={claudeProfiles.exitNodes}
                      onAtomicSwitchAccount={(id) =>
                        claudeProfiles.load({ action: "atomic_switch", id })
                      }
                      providersState={claudeProviders.state}
                      providerSwitching={claudeProviders.activating}
                      onActivateProvider={claudeProviders.activateProvider}
                      onRefreshProviders={() => void claudeProviders.refresh()}
                      onManageProviders={handleOpenProviders}
                      onConfigureProxy={() => openSettings("network", "add-proxy-source")}
                      onOpenSafety={() => setSafetyOpen(true)}
                      browserTabs={browserTabs}
                      downloads={downloads}
                      activeBrowserTabId={browser.active}
                      browserBack={Boolean(browser.back)}
                      browserForward={Boolean(browser.forward)}
                      remoteRef={remoteRef}
                      onBrowserAction={action}
                      onNewBrowserTab={() => void handleNewDrawerBrowserTab(false)}
                      onCloseBrowserTab={(tab) => void closeTab(tab)}
                      onNavigateBrowser={(tabId, address) => void navigate(tabId, address)}
                      onSelectBrowserTab={(tabId) => void select(tabId)}
                      onOpenBrowserSettings={() => openBrowserSettings("general")}
                      onOpenProject={() => openProjectDialog("")}
                      onCreateProject={() => openProjectDialog("", "create")}
                      onManageProject={(path, projAction) => openProjectDialog(path, projAction)}
                      onActiveProjectChange={setSelectedProject}
                      onManageAccounts={handleOpenAccounts}
                      onOpenSettings={() => openSettings("keyboard")}
                      onNotify={notify}
                      onFallbackClipboard={(text, message) => openTransfer({ text, message })}
                      onRegisterActions={(actions) => {
                        ideActionsRef.current = actions;
                      }}
                    />
                  </SectionErrorBoundary>
                </Suspense>
              </div>
            )}

            {!showWorkspace && (
              <div className="workbench-main flex flex-col flex-1 min-w-0 min-h-0 px-1.5 pb-1.5">
                <div className="workbench-main-frame relative flex flex-col flex-1 min-w-0 min-h-0 rounded-xl border border-ds-card-border bg-paper overflow-hidden">
                  {browserError && running && !connectionError && (
                    <div className={CONNECTION_BANNER} role="status">
                      <span>{browserError || "浏览器未连接"}</span>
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
                      工作台连接中断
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

                  {managementPage === "box-status" ? (
                    <SectionErrorBoundary
                      section="box-status"
                      title="环境状态页显示遇到异常"
                      className="flex flex-col flex-1 min-w-0 min-h-0"
                      resetKeys={[activeConnectionId, managementPage]}
                      onBackToWorkbench={() => setManagementPage("")}
                    >
                      <Suspense
                        fallback={
                          <div
                            className="flex flex-1 min-h-0 items-center justify-center text-xs text-muted gap-2"
                            role="status"
                          >
                            <LoaderCircle
                              size={15}
                              strokeWidth={1.65}
                              className="spin text-accent"
                              aria-hidden="true"
                            />
                            <span>正在载入环境状态…</span>
                          </div>
                        }
                      >
                        <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4">
                          <BoxStatusPage
                            status={status}
                            proxy={proxy}
                            network={network}
                            runtimeLabel={runtimeLabel}
                            setupProgress={setupProgress}
                            setupProxy={setupProxy}
                            projects={projects}
                            projectGroups={groups}
                            browserTabs={browserTabs}
                            claudeProfiles={claudeProfiles}
                            providersState={claudeProviders.state}
                            ideStatus={ideStatus}
                            windowVisible={windowVisible && !settingsOpen}
                            onBackToWorkspace={() => setManagementPage("")}
                            onSelectProject={(path) => {
                              setSelectedProject(path);
                              setManagementPage("");
                              ideActionsRef.current?.selectProject(path);
                            }}
                            onStartEnvironment={startEnvironment}
                            onStopEnvironment={stop}
                            onOpenProject={(path = "") => openProjectDialog(path)}
                            onOpenBrowser={openBrowser}
                            onOpenSafety={() => setSafetyOpen(true)}
                            onOpenSettings={openSettings}
                            onOpenAccounts={handleOpenAccounts}
                            onOpenProviders={handleOpenProviders}
                            onNotify={notify}
                          />
                        </div>
                      </Suspense>
                    </SectionErrorBoundary>
                  ) : managementPage === "browser-settings" ? (
                    <SectionErrorBoundary
                      section="browser-settings"
                      title="浏览器设置显示遇到异常"
                      className="flex flex-col flex-1 min-w-0 min-h-0"
                      resetKeys={[activeConnectionId, managementPage]}
                      onBackToWorkbench={() => {
                        setManagementPage("");
                        setBrowserDrawerOpen(true);
                      }}
                    >
                      <div className="flex items-center gap-2 px-4 py-2 border-b border-ds-hairline bg-chrome/45 flex-none">
                        <button
                          id="browser-settings-title"
                          type="button"
                          className={BTN_BASE}
                          onClick={() => {
                            setManagementPage("");
                            setBrowserDrawerOpen(true);
                          }}
                        >
                          <ArrowLeft size={14} strokeWidth={1.5} aria-hidden="true" />
                          <span>返回工作区</span>
                        </button>
                      </div>
                      <div className="relative flex-1 min-h-0">
                        <Suspense
                          fallback={
                            <div
                              className="flex flex-1 h-full items-center justify-center text-xs text-muted gap-2"
                              role="status"
                            >
                              <LoaderCircle
                                size={15}
                                strokeWidth={1.65}
                                className="spin text-accent"
                                aria-hidden="true"
                              />
                              <span>正在载入浏览器设置…</span>
                            </div>
                          }
                        >
                          <BrowserSettingsPage
                            tab={browserSettingsTab}
                            tabs={browserTabs}
                            currentHome={settings.browser_home_url}
                            layout={browserTabLayout}
                            onLayoutChange={(next) => {
                              setBrowserTabLayout(next);
                            }}
                            onSaved={updateSettingsCache}
                            onInternal={openInternalPage}
                            onOpenPage={openSettingsPageResult}
                            onConfirm={async (options) => (await confirm(options)) === true}
                            onSectionChange={setBrowserSettingsSection}
                          />
                        </Suspense>
                      </div>
                    </SectionErrorBoundary>
                  ) : showWelcome ? (
                    <WorkbenchWelcome
                      status={status}
                      running={running}
                      busy={busy}
                      storageRecovery={storageRecovery}
                      setupProgress={setupProgress}
                      setupProxy={setupProxy}
                      customProviderActive={customProviderActive}
                      activeProviderName={activeProviderName}
                      activeProviderModel={activeProviderModel}
                      network={network}
                      runtimeLabel={runtimeLabel}
                      projects={projects}
                      groups={groups}
                      browserTabs={browserTabs}
                      onStartEnvironment={startEnvironment}
                      onStop={stop}
                      onOpenBrowser={openBrowser}
                    />
                  ) : showIdeRecovery ? (
                    ideStatusQuery.isPending ? (
                      <div
                        className="flex flex-1 min-h-0 items-center justify-center bg-paper text-xs text-muted gap-2"
                        role="status"
                      >
                        <LoaderCircle
                          size={15}
                          strokeWidth={1.65}
                          className="spin text-accent"
                          aria-hidden="true"
                        />
                        <span>正在载入工作区…</span>
                      </div>
                    ) : (
                      <div className="flex flex-1 min-h-0 items-center justify-center p-8 bg-paper">
                        <div className="max-w-[440px] w-full rounded-xl border border-ds-card-border bg-ds-card p-6 text-center flex flex-col items-center gap-3.5">
                          <h1 className="font-serif text-[20px] font-medium text-strong m-0">
                            工作区组件尚未就绪
                          </h1>
                          {ideStatus?.error && (
                            <p className="text-sm text-muted leading-[1.6] m-0">
                              {ideStatus.error}
                            </p>
                          )}
                          <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                            <button
                              type="button"
                              className={BTN_PRIMARY}
                              onClick={() => openSettings("maintenance")}
                            >
                              <Wrench size={14} strokeWidth={1.6} aria-hidden="true" />
                              <span>检查并更新组件</span>
                            </button>
                            <button
                              type="button"
                              className={BTN_BASE}
                              onClick={() => void ideStatusQuery.refetch()}
                            >
                              <RefreshCw size={14} strokeWidth={1.6} aria-hidden="true" />
                              <span>重试连接</span>
                            </button>
                          </div>
                        </div>
                      </div>
                    )
                  ) : null}
                </div>
              </div>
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

        <AnimatePresence>
          {settingsOpen && (
            <Suspense
              key="settings-panel-suspense"
              fallback={
                <section
                  className="settings-page fixed inset-0 z-20 flex bg-sidebar"
                  aria-label="设置"
                />
              }
            >
              <SectionErrorBoundary
                section="settings"
                title="设置页面显示遇到异常"
                className="fixed inset-0 z-20 flex bg-sidebar"
                resetKeys={[activeConnectionId, settingsSection, settingsOpen]}
                onBackToWorkbench={closeSettings}
                backLabel="返回工作区"
              >
                <SettingsPanel
                  key="settings-panel"
                  current={settings}
                  status={status}
                  setupProxy={setupProxy}
                  autoOpenAddSource={settingsIntent === "add-proxy-source"}
                  onStartEnvironment={handleStartFromOverlay}
                  claudeProfiles={claudeProfiles}
                  claudeProviders={claudeProviders}
                  tabs={[]}
                  onLoginClaudeAccount={handleLoginClaudeAccount}
                  onNotify={notify}
                  initialSection={settingsSection}
                  onClose={closeSettings}
                  onSaved={refreshSettings}
                  onConfirm={confirm}
                />
              </SectionErrorBoundary>
            </Suspense>
          )}
        </AnimatePresence>

        <AnimatePresence>
          {projectDialog && (
            <Suspense key="project-dialog-suspense" fallback={null}>
              <ProjectDialog
                key="project-dialog"
                current={settings}
                status={{ ...status, workspace: status.workspace || "" }}
                setupProxy={setupProxy}
                initialPath={projectDialog.path}
                initialAction={projectDialog.action}
                onClose={closeProjectDialog}
                onConfigureProxy={() => {
                  closeProjectDialog();
                  openSettings("network", "add-proxy-source");
                }}
                onStartEnvironment={() => void startEnvironment({})}
                onSettings={(section) => {
                  closeProjectDialog();
                  openSettings(section || "project");
                }}
                onOpened={openedProject}
                onRemoved={async (removed: string, nextWorkspace = "") => {
                  const prevGroups = projectGroups(
                    queryClient.getQueryData<WorkbenchStatus>(queryKeys.status()) ?? status,
                  );
                  const removedFolders = [
                    ...new Set([
                      removed,
                      ...(prevGroups.find((group) => group.workspace === removed)?.folders || []),
                    ]),
                  ];
                  const ideStore = useIdeStore.getState();
                  for (const dir of removedFolders) {
                    ideStore.removePoolEntry(dir);
                  }
                  if (removedFolders.includes(ideStore.activeProject) || !nextWorkspace) {
                    ideStore.setActiveSessionId("");
                    ideStore.setActiveProject(nextWorkspace);
                  }
                  await refreshSettings();
                  await refreshStatus();
                  if (removedFolders.includes(selectedProject) || !nextWorkspace) {
                    setSelectedProject(nextWorkspace);
                  }
                  await Promise.all([
                    queryClient.invalidateQueries({ queryKey: queryKeys.ide.sessions() }),
                    queryClient.invalidateQueries({ queryKey: queryKeys.ide.status() }),
                  ]);
                }}
              />
            </Suspense>
          )}
        </AnimatePresence>

        <AnimatePresence>
          {safetyOpen && (
            <Suspense key="safety-panel-suspense" fallback={null}>
              <SafetyPanel
                key="safety-panel"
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
        </AnimatePresence>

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
