import { useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, RefreshCw, Wrench } from "lucide-react";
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
import { apiClient, native, nativeAvailable, unwrapApi, writeClipboard } from "./api";
import { queryKeys } from "./api/query-client";
import { useAppUpdates } from "./app-updates";
import { AppearanceProvider, useAppearance } from "./appearance";
import { type DownloadItem, useDownloadNotifications } from "./browser-downloads";
import { BrowserUploads, type UploadRequestItem } from "./browser-uploads";
import { useClaudeAccounts } from "./claude-accounts";
import { GlobalCommandPalette } from "./components/GlobalCommandPalette";
import { SectionErrorBoundary } from "./components/SectionErrorBoundary";
import {
  TONE_ICON_STROKE,
  ToneBanner,
  ToneButton,
  ToneGlassBar,
  ToneSpinner,
  ToneTooltipProvider,
  toneToast,
} from "./components/tone";
import { ConnectingBootScreen, FatalBootScreen } from "./components/WorkbenchBootScreens";
import { WorkbenchDialogs } from "./components/WorkbenchDialogs";
import { WorkbenchToast } from "./components/WorkbenchToast";
import { WorkbenchTopBar } from "./components/WorkbenchTopBar";
import { WorkbenchWelcome } from "./components/WorkbenchWelcome";
import { deriveBoxState } from "./features/box-status/boxStateMachine";
import { useIdeSessions, useIdeStatus } from "./features/ide/useIdeWorkspace";
import { useClaudeProviders } from "./features/providers/useClaudeProviders";
import { armorQueryKey } from "./features/safety/useArmorReport";
import { useBrowserActions } from "./hooks/useBrowserActions";
import { useClaudeNotifications } from "./hooks/useClaudeNotifications";
import { useEnvironmentActions } from "./hooks/useEnvironmentActions";
import { useWorkbenchKeyboard } from "./hooks/useWorkbenchKeyboard";
import { useWorkbenchSession } from "./hooks/useWorkbenchSession";
import { AnimatePresence, MotionRoot, reducedMotionMode } from "./motion";
import { getNativeBrowserBridge, isHostNativeBrowserMode } from "./native-browser";
import { needsProxySetup } from "./onboarding-state";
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
  const settingsNavSeq = useWorkbenchStore((state) => state.settingsNavSeq);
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
  const ideActiveSessionId = useIdeStore((state) => state.activeSessionId);
  const browserDrawerOpen = useIdeStore((state) => state.browserDrawerOpen);
  const setBrowserDrawerOpen = useIdeStore((state) => state.setBrowserDrawerOpen);
  const browserDisplayMode = useIdeStore((state) => state.browserDisplayMode);
  const setBrowserDisplayMode = useIdeStore((state) => state.setBrowserDisplayMode);
  const browserPreferredMode = useIdeStore((state) => state.browserPreferredMode);

  // Isolated browser tabs store
  const tabs = useWorkspaceStore((state) => state.tabs);
  const browser = useWorkspaceStore((state) => state.browser);

  // Overlay dialogs & toast store
  const toast = useOverlayStore((state) => state.toast);
  const projectDialog = useOverlayStore((state) => state.projectDialog);
  const safetyOpen = useOverlayStore((state) => state.safetyOpen);
  const safetyTab = useOverlayStore((state) => state.safetyTab);

  const notify = useOverlayStore((state) => state.notify);
  const clearToast = useOverlayStore((state) => state.clearToast);
  const confirm = useOverlayStore((state) => state.confirm);
  const openProjectDialog = useOverlayStore((state) => state.openProjectDialog);
  const closeProjectDialog = useOverlayStore((state) => state.closeProjectDialog);
  const openTransfer = useOverlayStore((state) => state.openTransfer);
  const setSafetyOpen = useOverlayStore((state) => state.setSafetyOpen);
  const setSafetyTab = useOverlayStore((state) => state.setSafetyTab);
  const openSafetyCenter = useOverlayStore((state) => state.openSafetyCenter);

  // DOM & imperative handle refs
  const remoteRef = useRef<WorkbenchRemoteHandle | null>(null);
  const startingRef = useRef(false);
  const quitAfterStopRef = useRef<{ id: string | null } | null>(null);
  const browserDismissedRef = useRef(false);
  const [browserSettingsSection, setBrowserSettingsSection] = useState("general");
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const ideActionsRef = useRef<{
    newConversation: () => void;
    toggleLayoutMode: () => void;
    toggleTerminal: () => void;
    newTerminal: () => void;
    selectProject: (project: string) => void;
    openSession?: (project: string, sessionId: string) => void;
    captureBrowserFeedback?: () => void;
    toggleDiffDrawer?: () => void;
    openHandoff?: () => void;
    attachImage?: () => void;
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
  const ideSessionsQuery = useIdeSessions(
    Boolean(ideAvailable && status?.ready && !storageRecovery),
  );
  const ideSessions = ideSessionsQuery.data;

  const isLifecycleTransition = Boolean(
    status?.job?.running &&
    (status.job.kind === "start" || status.job.kind === "stop" || status.job.kind === "restart"),
  );
  const showWelcome = Boolean(
    storageRecovery || !running || !status?.ready || isLifecycleTransition,
  );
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
  const bridgeError = claudeProviders.state?.bridge_error?.trim() || "";
  const bridgeRunning = Boolean(claudeProviders.state?.bridge_running);
  const accountSignedIn = Boolean(
    claudeProfiles.detectionStatus === "signed_in" ||
    claudeProfiles.detected?.email ||
    claudeProfiles.detected?.id ||
    (claudeProfiles.accounts ?? []).some((acc) => acc.status !== "signed_out"),
  );
  const [wakeRecheckPending, setWakeRecheckPending] = useState(false);
  const wakeRecheckAtRef = useRef(0);
  const wakeRecheckTimerRef = useRef<number | null>(null);
  const runningRef = useRef(false);
  const pausedRef = useRef(false);
  runningRef.current = running;
  pausedRef.current = Boolean(
    (status?.safety as { network_paused?: boolean } | undefined)?.network_paused,
  );

  useEffect(() => {
    if (!wakeRecheckPending) return;
    const reportAt = Date.parse(status?.safety?.report?.created_at ?? "");
    const gateMode = status?.safety?.gate?.mode;
    if (
      !running ||
      gateMode === "closed" ||
      (Number.isFinite(reportAt) && reportAt >= wakeRecheckAtRef.current)
    ) {
      setWakeRecheckPending(false);
      if (wakeRecheckTimerRef.current !== null) {
        window.clearTimeout(wakeRecheckTimerRef.current);
        wakeRecheckTimerRef.current = null;
      }
    }
  }, [wakeRecheckPending, running, status?.safety?.report?.created_at, status?.safety?.gate?.mode]);

  useEffect(() => {
    const startWakeRecheck = () => {
      if (runningRef.current && !pausedRef.current) {
        wakeRecheckAtRef.current = Date.now();
        setWakeRecheckPending(true);
        if (wakeRecheckTimerRef.current !== null) {
          window.clearTimeout(wakeRecheckTimerRef.current);
        }
        wakeRecheckTimerRef.current = window.setTimeout(() => {
          wakeRecheckTimerRef.current = null;
          setWakeRecheckPending(false);
        }, 15_000);
      }
      void queryClient.invalidateQueries({ queryKey: armorQueryKey });
      void queryClient.invalidateQueries({ queryKey: queryKeys.status() });
    };

    window.addEventListener("cage-system-wake", startWakeRecheck);
    const bridge = getNativeBrowserBridge();
    const unsubBridge = bridge?.onStateChange?.((event) => {
      if (event.type === "host-resume-recheck") {
        startWakeRecheck();
      } else if (event.type === "background-account-tab-opened") {
        toneToast.info("已在对应账号的独立分区后台打开链接");
      }
    });
    return () => {
      window.removeEventListener("cage-system-wake", startWakeRecheck);
      unsubBridge?.();
      if (wakeRecheckTimerRef.current !== null) {
        window.clearTimeout(wakeRecheckTimerRef.current);
        wakeRecheckTimerRef.current = null;
      }
    };
  }, [queryClient]);

  const network = connectionError
    ? { mode: "unknown" as const, label: "外网状态待确认" }
    : networkState(status, Date.now(), { wakeRecheckPending });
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
              ? bridgeError
                ? "桥接异常"
                : bridgeRunning
                  ? "桥接运行中"
                  : "桥接连接中"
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

  const { startEnvironment, closeTab, closeTabs, stop, cancelAutomaticExit, stopAndQuit } =
    useEnvironmentActions({
      queryClient,
      setupProgress: Boolean(setupProgress),
      startingRef,
      quitAfterStopRef,
      action,
      refreshStatus,
    });

  const toggleSidebar = useCallback(() => {
    if (!showWorkspace) return;
    if (!setSidebarCollapsed(!sidebarCollapsed, true)) {
      notify("未能保存界面偏好，请检查本地存储空间。");
    }
  }, [showWorkspace, setSidebarCollapsed, sidebarCollapsed, notify]);

  // Global fallback for external links intercepted by the macOS native shell when
  // the user is viewing Settings, BoxStatus, or another non-IDE screen so links are
  // never silently dropped.
  useEffect(() => {
    const onGlobalExternalUrl = (event: Event) => {
      if (event.defaultPrevented || showWorkspace) return;
      const detail = (event as CustomEvent<{ url?: unknown }>).detail;
      const url = typeof detail?.url === "string" ? detail.url.trim() : "";
      if (!url || !/^https?:\/\//i.test(url)) return;
      event.preventDefault();
      closeSettings();
      setManagementPage("");
      setBrowserDrawerOpen(true);
      if (!status?.ready) {
        notify("浏览器尚未就绪");
        return;
      }
      void action("/browser/new", { url, incognito: false });
    };
    window.addEventListener("cage-open-external-url", onGlobalExternalUrl);
    return () => window.removeEventListener("cage-open-external-url", onGlobalExternalUrl);
  }, [
    showWorkspace,
    closeSettings,
    setManagementPage,
    setBrowserDrawerOpen,
    status?.ready,
    notify,
    action,
  ]);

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

  const handleSelectWorkspaceTab = useCallback(() => {
    setManagementPage("");
    if (browserDrawerOpen && browserDisplayMode === "full") {
      setBrowserDrawerOpen(false);
    }
  }, [browserDisplayMode, browserDrawerOpen, setBrowserDrawerOpen, setManagementPage]);

  const handleSelectTopbarBrowserTab = useCallback(
    (tabId: string) => {
      const ideState = useIdeStore.getState();
      if (!ideState.browserDrawerOpen) {
        setBrowserDisplayMode(ideState.browserPreferredMode);
      }
      void select(tabId);
    },
    [select, setBrowserDisplayMode],
  );

  const handleNewTopbarBrowserTab = useCallback(
    (incognito = false) => {
      const ideState = useIdeStore.getState();
      if (!ideState.browserDrawerOpen) {
        setBrowserDisplayMode(ideState.browserPreferredMode);
      }
      void handleNewDrawerBrowserTab(incognito);
    },
    [handleNewDrawerBrowserTab, setBrowserDisplayMode],
  );

  const handleCloseOtherBrowserTabs = useCallback(
    (keepTabId: string) => {
      const others = browserTabs.filter((item) => item.id !== keepTabId);
      void closeTabs(others);
    },
    [browserTabs, closeTabs],
  );

  const handleCopyBrowserUrl = useCallback(
    (url: string) => {
      void writeClipboard(url)
        .then(() => notify("已复制当前网址"))
        .catch(() => notify("未能复制网址"));
    },
    [notify],
  );

  // If the user closes the last browser tab while in full-stage browser mode, smoothly return to workspace.
  useEffect(() => {
    if (browserDrawerOpen && browserDisplayMode === "full" && browserTabs.length === 0) {
      setBrowserDrawerOpen(false);
    }
  }, [browserDisplayMode, browserDrawerOpen, browserTabs.length, setBrowserDrawerOpen]);

  const focusProjectAndSession = useCallback(
    (project: string, sessionId = "") => {
      setCommandPaletteOpen(false);
      closeSettings();
      closeProjectDialog();
      setSafetyOpen(false);
      setManagementPage("");
      const targetProject =
        project.trim() || ideActiveProject || selectedProject || status?.workspace || "";
      if (targetProject) {
        setSelectedProject(targetProject);
      }
      const targetSession = sessionId.trim();
      if (!targetSession) {
        if (targetProject) {
          ideActionsRef.current?.selectProject(targetProject);
        }
        return;
      }
      if (!targetProject) return;
      if (ideActionsRef.current?.openSession) {
        ideActionsRef.current.openSession(targetProject, targetSession);
        return;
      }
      const store = useIdeStore.getState();
      const warm = store.pool.some((item) => item.project === targetProject);
      if (warm) {
        store.touchPoolEntry(targetProject);
        store.setActiveSessionId(targetSession);
        void apiClient
          .POST("/api/ide/command", {
            body: {
              project: targetProject,
              method: "openSession",
              params: { sessionId: targetSession },
            },
          })
          .catch(() => {});
        return;
      }
      store.setActiveProject(targetProject);
      store.setActiveSessionId(targetSession);
      void unwrapApi(
        apiClient.POST("/api/ide/ticket", {
          body: {
            project: targetProject,
            session_id: targetSession,
            mode: store.layoutMode,
          },
        }),
        "/ide/ticket",
        "POST",
      )
        .then((ticket) => {
          if (!ticket) return;
          useIdeStore
            .getState()
            .ensurePoolEntry(ticket.project || targetProject, ticket.guest_folder, ticket.url);
        })
        .catch(() => {});
    },
    [
      closeSettings,
      closeProjectDialog,
      setSafetyOpen,
      setManagementPage,
      ideActiveProject,
      selectedProject,
      status?.workspace,
      setSelectedProject,
    ],
  );

  useClaudeNotifications({
    sessionsData: ideSessions,
    groups,
    windowVisible,
    enabled: Boolean(running && status?.ready && !storageRecovery),
    notifyWaitingPermission: settings?.notify_waiting_permission !== false,
    notifyCompleted: settings?.notify_completed !== false,
    onFocusSession: focusProjectAndSession,
  });

  const autoStartedRef = useRef(false);
  useEffect(() => {
    if (
      autoStartedRef.current ||
      !settings?.auto_start_environment ||
      !status ||
      connectionError ||
      fatal ||
      storageRecovery ||
      status.vm_running ||
      status.job?.running ||
      busy
    ) {
      return;
    }
    if (status.environment_directory || status.local_vm_storage) {
      autoStartedRef.current = true;
      void startEnvironment({});
    }
  }, [
    settings?.auto_start_environment,
    status,
    connectionError,
    fatal,
    storageRecovery,
    busy,
    startEnvironment,
  ]);

  const syncedDefaultIdeModeRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const rawPreferredMode = settings?.default_ide_mode;
    if (rawPreferredMode !== "pure" && rawPreferredMode !== "ide") return;
    const preferredMode: "pure" | "ide" = rawPreferredMode === "ide" ? "ide" : "pure";
    if (syncedDefaultIdeModeRef.current === undefined) {
      syncedDefaultIdeModeRef.current = preferredMode;
      // Only hydrate initial mode when user has no persisted local override yet.
      try {
        if (!localStorage.getItem("ladybox-ide-layout-mode")) {
          useIdeStore.getState().setLayoutMode(preferredMode);
        }
      } catch {
        // Ignore storage errors in restricted environments.
      }
      return;
    }
    if (syncedDefaultIdeModeRef.current !== preferredMode) {
      syncedDefaultIdeModeRef.current = preferredMode;
      useIdeStore.getState().setLayoutMode(preferredMode);
    }
  }, [settings?.default_ide_mode]);

  const runWorkspacePaletteAction = useCallback(
    (fn: () => void) => {
      closeSettings();
      setManagementPage("");
      fn();
    },
    [closeSettings, setManagementPage],
  );

  useWorkbenchKeyboard({
    status,
    busy,
    running,
    storageRecovery,
    remoteRef,
    quitAfterStopRef,
    stopAndQuit,
    quitBehavior: settings?.quit_behavior ?? "ask",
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
    onOpenCommandPalette: () => setCommandPaletteOpen((prev) => !prev),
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
    [refreshSettings, refreshStatus, queryClient, setSelectedProject, closeProjectDialog],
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
    if (settingsOpen) {
      closeSettings();
      setManagementPage("");
      setBrowserDisplayMode("docked");
      setBrowserDrawerOpen(true);
      return;
    }
    if (managementPage) {
      setManagementPage("");
      setBrowserDisplayMode("docked");
      setBrowserDrawerOpen(true);
      return;
    }
    if (!browserDrawerOpen) {
      setBrowserDisplayMode("docked");
      setBrowserDrawerOpen(true);
      return;
    }
    if (browserDisplayMode === "full") {
      setBrowserDisplayMode("docked");
      return;
    }
    setBrowserDrawerOpen(false);
  }, [
    settingsOpen,
    closeSettings,
    managementPage,
    setManagementPage,
    setBrowserDisplayMode,
    setBrowserDrawerOpen,
    browserDrawerOpen,
    browserDisplayMode,
  ]);

  const handlePaletteToggleBrowser = useCallback(() => {
    if (settingsOpen || managementPage || !browserDrawerOpen) {
      closeSettings();
      setManagementPage("");
      setBrowserDisplayMode("docked");
      setBrowserDrawerOpen(true);
      return;
    }
    setBrowserDrawerOpen(false);
  }, [
    settingsOpen,
    managementPage,
    browserDrawerOpen,
    closeSettings,
    setManagementPage,
    setBrowserDisplayMode,
    setBrowserDrawerOpen,
  ]);

  const handleOpenBrowserFromControlCenter = useCallback(() => {
    setManagementPage("");
    if (!browserDrawerOpen) {
      setBrowserDisplayMode(browserPreferredMode);
    }
    setBrowserDrawerOpen(true);
  }, [
    browserDrawerOpen,
    browserPreferredMode,
    setBrowserDisplayMode,
    setManagementPage,
    setBrowserDrawerOpen,
  ]);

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
    if (!browserDrawerOpen) {
      setBrowserDisplayMode(browserPreferredMode);
    }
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
    browserDrawerOpen,
    browserPreferredMode,
    setBrowserDisplayMode,
    setBrowserDrawerOpen,
    openBrowserPage,
  ]);

  const handleOpenAccounts = useCallback(() => {
    openSettings("claude-accounts");
  }, [openSettings]);

  const handleOpenProviders = useCallback(() => {
    openSettings("providers");
  }, [openSettings]);

  const handleStartFromOverlay = useCallback(
    async (options: Record<string, unknown> = {}) => {
      closeSettings();
      closeProjectDialog();
      setManagementPage("");
      await startEnvironment(options);
    },
    [closeSettings, closeProjectDialog, setManagementPage, startEnvironment],
  );

  const handleStopUnified = useCallback(async () => {
    const stopped = await stop();
    if (stopped) {
      closeSettings();
      closeProjectDialog();
      setManagementPage("");
    }
  }, [stop, closeSettings, closeProjectDialog, setManagementPage]);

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
  const isFullBrowserActive = Boolean(browserActive && browserDisplayMode === "full");
  const activeWorkspaceProject = ideActiveProject || selectedProject || status?.workspace || "";
  const activeProjectLabel = activeWorkspaceProject
    ? projectName(activeWorkspaceProject, groups)
    : "工作区";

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
    <SafetyChecklistContext.Provider value={() => openSafetyCenter("checks")}>
      <div
        className={`app flex h-dvh min-h-dvh w-full min-w-0 flex-1 flex-col overflow-hidden bg-[var(--tone-bg)] text-[length:var(--tone-text-base)] text-[var(--tone-ink)] ${sidebarCollapsed ? "sidebar-collapsed" : ""}`}
      >
        <div
          className={`workbench-shell flex h-full min-h-0 flex-1 flex-col ${
            settingsOpen
              ? "settings-open [&_.ide-workspace-shell]:pointer-events-none [&_.ide-workspace-shell]:invisible [&_.workbench-main]:pointer-events-none [&_.workbench-main]:invisible [&_.workbench-topbar]:pointer-events-none [&_.workbench-topbar]:invisible"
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
            showSidebarToggle={showWorkspace && !isFullBrowserActive}
            sidebarCollapsed={sidebarCollapsed}
            appUpdates={appUpdates}
            browserTabCount={browserTabs.length}
            browserActive={browserActive}
            browserDisplayMode={browserDisplayMode}
            showUnifiedTabs={showWorkspace}
            activeProjectLabel={activeProjectLabel}
            browserTabs={browserTabs}
            activeBrowserTabId={browser.active}
            claudeAccounts={claudeProfiles.accounts ?? []}
            providersState={claudeProviders.state}
            ideStatus={ideStatus}
            onToggleSidebar={toggleSidebar}
            onBrandClick={handleBrandClick}
            onSelectWorkspace={handleSelectWorkspaceTab}
            onSelectBrowserTab={handleSelectTopbarBrowserTab}
            onNewBrowserTab={() => handleNewTopbarBrowserTab(false)}
            onNewIncognitoBrowserTab={() => handleNewTopbarBrowserTab(true)}
            onCloseBrowserTab={(tab) => void closeTab(tab)}
            onCloseOtherBrowserTabs={handleCloseOtherBrowserTabs}
            onReloadBrowserTab={(tabId) => void handleReloadBrowser(tabId)}
            onSetBrowserDisplayMode={(mode) => {
              setBrowserDisplayMode(mode);
              setBrowserDrawerOpen(true);
            }}
            onCopyBrowserUrl={handleCopyBrowserUrl}
            onToggleBrowser={handleToggleBrowser}
            onOpenBrowser={handleOpenBrowserFromControlCenter}
            onOpenClaudeWeb={handleOpenClaudeWeb}
            onOpenAccounts={handleOpenAccounts}
            onOpenProviders={handleOpenProviders}
            onOpenCommandPalette={() => setCommandPaletteOpen(true)}
            onStart={() => handleStartFromOverlay({})}
            onStop={handleStopUnified}
          />

          <div className="workbench-body relative flex min-h-0 min-w-0 flex-1">
            {mountIdeWorkspace && (
              <div
                className={`workbench-main flex min-h-0 min-w-0 flex-1 flex-col ${
                  showWorkspace ? "" : "pointer-events-none invisible absolute inset-0 -z-10"
                }`}
                aria-hidden={!showWorkspace || undefined}
                inert={!showWorkspace || undefined}
              >
                {showWorkspace && connectionError && (
                  <ToneBanner
                    tone="destructive"
                    className="connection-banner border-t-0"
                    action={
                      <ToneButton
                        variant="secondary"
                        size="xs"
                        onClick={() =>
                          nativeAvailable() ? void native("reconnect") : location.reload()
                        }
                      >
                        重新连接工作台
                      </ToneButton>
                    }
                  >
                    工作台连接中断
                  </ToneBanner>
                )}
                <Suspense
                  fallback={
                    showWorkspace ? (
                      <div
                        className="flex min-h-0 flex-1 items-center justify-center gap-2 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]"
                        role="status"
                      >
                        <ToneSpinner size={15} className="text-[var(--tone-accent)]" />
                        <span>正在载入工作区…</span>
                      </div>
                    ) : null
                  }
                >
                  <SectionErrorBoundary
                    section="ide-workspace"
                    title="工作区显示遇到异常"
                    className="flex min-h-0 min-w-0 flex-1"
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
                      modelSwitching={claudeProviders.switchingModel}
                      onActivateProvider={claudeProviders.activateProviderWithResult}
                      onSwitchProviderModel={(providerId, model) =>
                        claudeProviders
                          .switchProviderModel(providerId, model)
                          .then((res) => {
                            notify(
                              res.hot_swapped
                                ? `已热切模型至 ${res.model}（无需重启）`
                                : `已将默认模型更新为 ${res.model}`,
                            );
                          })
                          .catch((err) => {
                            notify(err instanceof Error ? err.message : String(err));
                          })
                      }
                      onRefreshProviders={() => void claudeProviders.refresh()}
                      onManageProviders={handleOpenProviders}
                      onConfigureProxy={() => openSettings("network", "add-proxy-source")}
                      onOpenSafety={() => setSafetyOpen(true)}
                      browserTabs={browserTabs}
                      browserTabLayout={browserTabLayout}
                      downloads={downloads}
                      activeBrowserTabId={browser.active}
                      browserBack={Boolean(browser.back)}
                      browserForward={Boolean(browser.forward)}
                      remoteRef={remoteRef}
                      onBrowserAction={action}
                      onNewBrowserTab={() => void handleNewDrawerBrowserTab(false)}
                      onNewIncognitoBrowserTab={() => void handleNewDrawerBrowserTab(true)}
                      onCloseBrowserTab={(tab) => void closeTab(tab)}
                      onNavigateBrowser={(tabId, address) => void navigate(tabId, address)}
                      onSelectBrowserTab={(tabId) => void select(tabId)}
                      onOpenBrowserSettings={(sec) => openBrowserSettings(sec || "general")}
                      onOpenProject={() => openProjectDialog("")}
                      onCreateProject={() => openProjectDialog("", "create")}
                      onManageProject={(path, projAction) => openProjectDialog(path, projAction)}
                      onActiveProjectChange={setSelectedProject}
                      onManageAccounts={handleOpenAccounts}
                      onStopEnvironment={() => void handleStopUnified()}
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
              <div
                className={`workbench-main flex min-h-0 min-w-0 flex-1 flex-col ${
                  showWelcome && !managementPage ? "" : "px-1.5 pb-1.5"
                }`}
              >
                <div
                  className={
                    showWelcome && !managementPage
                      ? "workbench-main-frame relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
                      : "workbench-main-frame relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-[var(--tone-radius-xl)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]"
                  }
                >
                  {browserError && running && !connectionError && (
                    <ToneBanner
                      tone="warning"
                      role="status"
                      className="connection-banner border-t-0"
                      action={
                        <ToneButton
                          variant="secondary"
                          size="xs"
                          onClick={() => void refreshStatus()}
                        >
                          重试
                        </ToneButton>
                      }
                    >
                      {browserError || "浏览器未连接"}
                    </ToneBanner>
                  )}

                  {connectionError && (
                    <ToneBanner
                      tone="destructive"
                      className="connection-banner border-t-0"
                      action={
                        <ToneButton
                          variant="secondary"
                          size="xs"
                          onClick={() =>
                            nativeAvailable() ? void native("reconnect") : location.reload()
                          }
                        >
                          重新连接工作台
                        </ToneButton>
                      }
                    >
                      工作台连接中断
                    </ToneBanner>
                  )}

                  {managementPage === "box-status" ? (
                    <SectionErrorBoundary
                      section="box-status"
                      title="环境状态页显示遇到异常"
                      className="flex min-h-0 min-w-0 flex-1 flex-col"
                      resetKeys={[activeConnectionId, managementPage]}
                      onBackToWorkbench={() => setManagementPage("")}
                    >
                      <Suspense
                        fallback={
                          <div
                            className="flex min-h-0 flex-1 items-center justify-center gap-2 text-xs text-[var(--tone-ink-muted)]"
                            role="status"
                          >
                            <ToneSpinner size={15} className="text-[var(--tone-accent)]" />
                            <span>正在载入环境状态…</span>
                          </div>
                        }
                      >
                        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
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
                            onStartEnvironment={handleStartFromOverlay}
                            onStopEnvironment={handleStopUnified}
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
                      className="flex min-h-0 min-w-0 flex-1 flex-col"
                      resetKeys={[activeConnectionId, managementPage]}
                      onBackToWorkbench={() => {
                        setManagementPage("");
                        setBrowserDrawerOpen(true);
                      }}
                    >
                      <ToneGlassBar
                        as="div"
                        edge="bottom"
                        className="flex flex-none items-center gap-2 px-4 py-2"
                      >
                        <ToneButton
                          id="browser-settings-title"
                          variant="ghost"
                          size="sm"
                          onClick={() => {
                            setManagementPage("");
                            setBrowserDrawerOpen(true);
                          }}
                        >
                          <ArrowLeft
                            size={14}
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                            aria-hidden="true"
                          />
                          <span>返回工作区</span>
                        </ToneButton>
                      </ToneGlassBar>
                      <div className="relative min-h-0 flex-1">
                        <Suspense
                          fallback={
                            <div
                              className="flex h-full flex-1 items-center justify-center gap-2 text-xs text-[var(--tone-ink-muted)]"
                              role="status"
                            >
                              <ToneSpinner size={15} className="text-[var(--tone-accent)]" />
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
                      onStartEnvironment={handleStartFromOverlay}
                      onStop={handleStopUnified}
                      onOpenBrowser={openBrowser}
                    />
                  ) : showIdeRecovery ? (
                    ideStatusQuery.isPending ? (
                      <div
                        className="flex min-h-0 flex-1 items-center justify-center gap-2 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]"
                        role="status"
                      >
                        <ToneSpinner size={15} className="text-[var(--tone-accent)]" />
                        <span>正在载入工作区…</span>
                      </div>
                    ) : (
                      <div className="flex min-h-0 flex-1 items-center justify-center p-8">
                        <div className="tn-prose-cjk flex w-full max-w-[440px] flex-col items-center gap-3.5 rounded-[var(--tone-radius-xl)] bg-[var(--tone-bg-subtle)] p-6 text-center">
                          <h1 className="tone-display-heading m-0 font-sans text-[length:var(--tone-text-xl)] leading-[1.3] font-semibold text-[var(--tone-ink)]">
                            工作区组件尚未就绪
                          </h1>
                          {ideStatus?.error && (
                            <p className="tone-wrap-phrase m-0 text-[length:var(--tone-text-caption)] leading-[1.6] text-[var(--tone-ink-muted)]">
                              {ideStatus.error}
                            </p>
                          )}
                          <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                            <ToneButton
                              variant="primary"
                              size="sm"
                              onClick={() => openSettings("maintenance")}
                            >
                              <Wrench
                                size={14}
                                strokeWidth={TONE_ICON_STROKE}
                                absoluteStrokeWidth
                                aria-hidden="true"
                              />
                              <span>检查并更新组件</span>
                            </ToneButton>
                            <ToneButton
                              variant="secondary"
                              size="sm"
                              onClick={() => void ideStatusQuery.refetch()}
                            >
                              <RefreshCw
                                size={14}
                                strokeWidth={TONE_ICON_STROKE}
                                absoluteStrokeWidth
                                aria-hidden="true"
                              />
                              <span>重试连接</span>
                            </ToneButton>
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
                  className="settings-page fixed inset-0 z-tone-sticky flex bg-[var(--tone-bg)]"
                  aria-label="设置"
                />
              }
            >
              <SectionErrorBoundary
                section="settings"
                title="设置页面显示遇到异常"
                className="fixed inset-0 z-tone-sticky flex bg-[var(--tone-bg)]"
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
                  onStartEnvironment={() => handleStartFromOverlay({})}
                  onStopEnvironment={() => void handleStopUnified()}
                  claudeProfiles={claudeProfiles}
                  claudeProviders={claudeProviders}
                  appUpdates={appUpdates}
                  globalPaletteActive={commandPaletteOpen}
                  tabs={[]}
                  browserTabs={browserTabs}
                  onBrowserSaved={updateSettingsCache}
                  onBrowserInternal={openInternalPage}
                  onBrowserOpenPage={openSettingsPageResult}
                  onLoginClaudeAccount={handleLoginClaudeAccount}
                  onNotify={notify}
                  initialSection={settingsSection}
                  initialIntent={settingsIntent}
                  navigationSeq={settingsNavSeq}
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
                initialTab={safetyTab}
                onTabChange={setSafetyTab}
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
                onOpenProjectDialog={(path) => openProjectDialog(path ?? "")}
                onOpenAccounts={() => openSettings("claude-accounts")}
                onStartEnvironment={() => handleStartFromOverlay({})}
                onOpenPage={openBrowserPage}
                onConfirm={confirm}
              />
            </Suspense>
          )}
        </AnimatePresence>

        <GlobalCommandPalette
          open={commandPaletteOpen}
          running={running}
          ready={Boolean(status.ready)}
          busy={busy}
          workspaceReady={Boolean(running && status.ready && ideAvailable && !storageRecovery)}
          ideLayoutMode={ideLayoutMode}
          browserDrawerOpen={Boolean(browserDrawerOpen && !settingsOpen && !managementPage)}
          hostNativeBrowser={isHostNativeBrowserMode(status, browser.capabilities)}
          activeProject={ideActiveProject || selectedProject || status.workspace || ""}
          activeSessionId={ideActiveSessionId}
          projects={projects}
          groups={groups}
          sessionsData={ideSessions}
          claudeAccounts={claudeProfiles.accounts ?? []}
          activeAccountId={ideStatus?.active_account_id || "default"}
          providersState={claudeProviders.state}
          activeMode={resolvedProviderMode}
          activeProviderId={activeProviderId}
          onClose={() => setCommandPaletteOpen(false)}
          onSelectProject={(project) => focusProjectAndSession(project)}
          onSelectSession={(project, sessionId) => focusProjectAndSession(project, sessionId)}
          onSwitchAccount={(accountId) => {
            closeSettings();
            setManagementPage("");
            void claudeProfiles
              .load({ action: "atomic_switch", id: accountId })
              .then(() => {
                useIdeStore.getState().invalidatePool();
                void Promise.all([
                  queryClient.invalidateQueries({ queryKey: queryKeys.ide.status() }),
                  queryClient.invalidateQueries({ queryKey: queryKeys.ide.sessions() }),
                ]);
                notify("已切换 Claude 账号");
              })
              .catch((err) => {
                notify(err instanceof Error ? err.message : String(err));
              });
          }}
          onActivateProvider={(providerId) => {
            closeSettings();
            setManagementPage("");
            void claudeProviders
              .activateProviderWithResult(providerId)
              .then((res) => {
                useIdeStore.getState().invalidatePool();
                void Promise.all([
                  queryClient.invalidateQueries({ queryKey: queryKeys.ide.status() }),
                  queryClient.invalidateQueries({ queryKey: queryKeys.ide.sessions() }),
                ]);
                const warning =
                  typeof res?.warning === "string" && res.warning.trim()
                    ? res.warning.trim()
                    : res?.proxy_offline
                      ? "当前处于离线或暂停外网状态，该供应商需经内置代理访问；配置并开启代理后请求才能连通。"
                      : "";
                notify(warning || "已切换模型供应商");
              })
              .catch((err) => {
                notify(err instanceof Error ? err.message : String(err));
              });
          }}
          onSwitchProviderModel={(providerId, model) => {
            closeSettings();
            setManagementPage("");
            void claudeProviders
              .switchProviderModel(providerId, model)
              .then((res) => {
                notify(
                  res.hot_swapped
                    ? `已热切模型至 ${res.model}（无需重启）`
                    : `已将默认模型更新为 ${res.model}`,
                );
              })
              .catch((err) => {
                notify(err instanceof Error ? err.message : String(err));
              });
          }}
          onNewConversation={() =>
            runWorkspacePaletteAction(() => ideActionsRef.current?.newConversation())
          }
          onToggleIdeMode={() =>
            runWorkspacePaletteAction(() => ideActionsRef.current?.toggleLayoutMode())
          }
          onToggleTerminal={() =>
            runWorkspacePaletteAction(() => ideActionsRef.current?.toggleTerminal())
          }
          onToggleBrowser={handlePaletteToggleBrowser}
          onCaptureBrowserFeedback={() =>
            runWorkspacePaletteAction(() => {
              if (!browserDrawerOpen) setBrowserDrawerOpen(true);
              ideActionsRef.current?.captureBrowserFeedback?.();
            })
          }
          onToggleDiffDrawer={() =>
            runWorkspacePaletteAction(() => ideActionsRef.current?.toggleDiffDrawer?.())
          }
          onOpenHandoff={() =>
            runWorkspacePaletteAction(() => ideActionsRef.current?.openHandoff?.())
          }
          onOpenProjectDialog={() => {
            closeSettings();
            setManagementPage("");
            openProjectDialog("");
          }}
          onStartEnvironment={() => {
            void handleStartFromOverlay({});
          }}
          onStopEnvironment={() => {
            void handleStopUnified();
          }}
          onSelectSetting={({ section, setting }) => {
            openSettings(section, setting || "");
          }}
        />

        {dialogs}
      </div>
    </SafetyChecklistContext.Provider>
  );
}

function AppearanceMotionBridge({ children }: { children: ReactNode }) {
  const { appearance } = useAppearance();
  return <MotionRoot reducedMotion={reducedMotionMode(appearance)}>{children}</MotionRoot>;
}

/** Root workbench shell providing appearance theming, motion config, and shared tooltip timing. */
export function Workbench() {
  return (
    <AppearanceProvider>
      <AppearanceMotionBridge>
        <ToneTooltipProvider>
          <AppContent />
        </ToneTooltipProvider>
      </AppearanceMotionBridge>
    </AppearanceProvider>
  );
}

export default Workbench;
