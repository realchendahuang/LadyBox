import { useQueryClient } from "@tanstack/react-query";
import { MotionConfig } from "motion/react";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, native, nativeAvailable, normalizeURL } from "./api";
import { queryKeys } from "./api/query-client";
import { AppUpdateButton, type UseAppUpdatesResult, useAppUpdates } from "./app-updates";
import { AppearanceProvider, useAppearance } from "./appearance";
import { useAudioOutput } from "./audio";
import { type DownloadItem, useDesktopFiles, useDownloadNotifications } from "./browser-downloads";
import { BrowserUploads, type UploadRequestItem } from "./browser-uploads";
import { useClaudeAccounts } from "./claude-accounts";
import { type CLISession, sessionsChanged, useCLISessions } from "./cli-sessions";
import { ConnectingBootScreen, FatalBootScreen } from "./components/WorkbenchBootScreens";
import { WorkbenchDialogs } from "./components/WorkbenchDialogs";
import { WorkbenchStatusBar } from "./components/WorkbenchStatusBar";
import { WorkbenchWorkspace } from "./components/WorkbenchWorkspace";
import { guestCapability } from "./guest-capabilities";
import { useSplitSync } from "./hooks/useSplitSync";
import { useTailnetLoginMonitor } from "./hooks/useTailnetLoginMonitor";
import { useWorkbenchKeyboard } from "./hooks/useWorkbenchKeyboard";
import { useWorkbenchSession } from "./hooks/useWorkbenchSession";
import { InitializationGate } from "./initialization";
import { MOTION_EASE, reducedMotionMode } from "./motion";
import { needsProxySetup } from "./onboarding-state";
import { BrowserHeader, ExpandPane, ExpandSidebar, TerminalHeader } from "./pane-headers";
import { BTN_BASE, CONNECTION_BANNER } from "./panel-ui";
import { ProjectDialog } from "./project-dialog";
import { type StopStatusSnapshot, stopAndExit } from "./quit";
import { SafetyPanel } from "./safety";
import { SafetyChecklistContext } from "./safety-message";
import { isGuestLocalURL, networkState } from "./safety-state";
import type { CLISessionEntry } from "./session-order";
import { SettingsPanel } from "./settings";
import {
  clientStorageKey,
  orderedTabs,
  type PaneSide,
  projectGroups,
  projectName,
  tabName,
  useOverlayStore,
  useWorkbenchStore,
  useWorkspaceStore,
  type WorkspaceMetadata,
  type WorkspaceTab,
} from "./stores";
import { TerminalMenu } from "./terminal-menu";
import type {
  BrowserActionResult,
  TerminalApiItem,
  TerminalControls,
  WorkbenchRemoteHandle,
  WorkbenchSettings,
} from "./types/workbench";
import { WorkspaceSidebar } from "./workspace-sidebar";

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Main interactive workbench application wired to Control WS, TanStack Query, and Zustand stores. */
export function AppContent() {
  const queryClient = useQueryClient();
  const [, refreshClientPreferences] = useState(0);

  const claudeProfiles = useClaudeAccounts();
  const appUpdates = useAppUpdates();

  // Workbench UI store state & actions
  const managementPage = useWorkbenchStore((state) => state.managementPage);
  const desktopOpen = useWorkbenchStore((state) => state.desktopOpen);
  const home = useWorkbenchStore((state) => state.home);
  const settingsOpen = useWorkbenchStore((state) => state.settingsOpen);
  const settingsSection = useWorkbenchStore((state) => state.settingsSection);
  const sidebarCollapsed = useWorkbenchStore((state) => state.sidebarCollapsed);
  const browserTabLayout = useWorkbenchStore((state) => state.browserTabLayout);
  const selectedProject = useWorkbenchStore((state) => state.selectedProject);
  const fatal = useWorkbenchStore((state) => state.fatal);
  const connectionError = useWorkbenchStore((state) => state.connectionError);
  const browserError = useWorkbenchStore((state) => state.browserError);
  const projectRefreshing = useWorkbenchStore((state) => state.projectRefreshing);
  const recoveringEditor = useWorkbenchStore((state) => state.recoveringEditor);
  const openingSession = useWorkbenchStore((state) => state.openingSession);
  const sessionOpenError = useWorkbenchStore((state) => state.sessionOpenError);
  const guestSystem = useWorkbenchStore((state) => state.guestSystem);

  const setManagementPage = useWorkbenchStore((state) => state.setManagementPage);
  const openManagementPage = useWorkbenchStore((state) => state.openManagementPage);
  const setDesktopOpen = useWorkbenchStore((state) => state.setDesktopOpen);
  const setHome = useWorkbenchStore((state) => state.setHome);
  const openSettingsState = useWorkbenchStore((state) => state.openSettings);
  const closeSettings = useWorkbenchStore((state) => state.closeSettings);
  const setSidebarCollapsed = useWorkbenchStore((state) => state.setSidebarCollapsed);
  const setSelectedProject = useWorkbenchStore((state) => state.setSelectedProject);
  const setProjectRefreshing = useWorkbenchStore((state) => state.setProjectRefreshing);
  const setRecoveringEditor = useWorkbenchStore((state) => state.setRecoveringEditor);
  const setOpeningSession = useWorkbenchStore((state) => state.setOpeningSession);
  const setSessionOpenError = useWorkbenchStore((state) => state.setSessionOpenError);
  const setStartRequest = useWorkbenchStore((state) => state.setStartRequest);
  const setTailnetLogin = useWorkbenchStore((state) => state.setTailnetLogin);
  const hydrateWorkbenchStorage = useWorkbenchStore((state) => state.hydrateFromStorage);

  // Workspace tabs & split layout store
  const tabs = useWorkspaceStore((state) => state.tabs);
  const layout = useWorkspaceStore((state) => state.layout);
  const browser = useWorkspaceStore((state) => state.browser);
  const savedTabs = useWorkspaceStore((state) => state.savedTabs);
  const privateTabMetadata = useWorkspaceStore((state) => state.privateTabMetadata);

  const setTabs = useWorkspaceStore((state) => state.setTabs);
  const setLayout = useWorkspaceStore((state) => state.setLayout);
  const setActive = useWorkspaceStore((state) => state.setActive);
  const setBrowser = useWorkspaceStore((state) => state.setBrowser);
  const bumpBrowserSettingsRevision = useWorkspaceStore(
    (state) => state.bumpBrowserSettingsRevision,
  );
  const removeTabFromStore = useWorkspaceStore((state) => state.removeTab);
  const changeTabMetadataInStore = useWorkspaceStore((state) => state.changeTabMetadata);
  const reorderTabsInStore = useWorkspaceStore((state) => state.reorderTabs);
  const hydrateWorkspaceStorage = useWorkspaceStore((state) => state.hydrateFromStorage);

  // Overlay dialogs & toast store
  const toast = useOverlayStore((state) => state.toast);
  const projectDialog = useOverlayStore((state) => state.projectDialog);
  const safetyOpen = useOverlayStore((state) => state.safetyOpen);
  const terminalChoice = useOverlayStore((state) => state.terminalChoice);

  const notify = useOverlayStore((state) => state.notify);
  const clearToast = useOverlayStore((state) => state.clearToast);
  const confirm = useOverlayStore((state) => state.confirm);
  const openProjectDialog = useOverlayStore((state) => state.openProjectDialog);
  const closeProjectDialog = useOverlayStore((state) => state.closeProjectDialog);
  const openRename = useOverlayStore((state) => state.openRename);
  const setSafetyOpen = useOverlayStore((state) => state.setSafetyOpen);
  const setQuitting = useOverlayStore((state) => state.setQuitting);
  const setTerminalChoice = useOverlayStore((state) => state.setTerminalChoice);
  const toggleTerminalChoice = useOverlayStore((state) => state.toggleTerminalChoice);

  // DOM & imperative handle refs
  const workspaceBoxRef = useRef<HTMLElement | null>(null);
  const remoteRef = useRef<WorkbenchRemoteHandle | null>(null);
  const terminalControlsRef = useRef(new Map<string, TerminalControls>());
  const terminalTriggerRef = useRef<HTMLButtonElement | null>(null);
  const lastBrowserTabRef = useRef("");
  const activeRef = useRef(layout.active);
  activeRef.current = layout.active;
  const startingRef = useRef(false);
  const quitAfterStopRef = useRef<{ id: string | null } | null>(null);
  const sessionOpenRequestRef = useRef<{ id: string; controller: AbortController } | null>(null);
  const browserDismissedRef = useRef(false);

  useEffect(() => {
    const refresh = () => {
      hydrateWorkbenchStorage();
      hydrateWorkspaceStorage();
      refreshClientPreferences((value) => value + 1);
    };
    window.addEventListener("cage-client-preferences", refresh);
    return () => window.removeEventListener("cage-client-preferences", refresh);
  }, [hydrateWorkbenchStorage, hydrateWorkspaceStorage]);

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
  const system = status?.guest_system;
  const macGuest = system === "macos";
  const nativeGuestLabel = system
    ? {
        macos: "macOS",
        "windows-11": "Windows",
        "windows-remote": "Windows 云端",
      }[system]
    : undefined;

  const storageRecovery = Boolean(status?.storage_recovery?.required);
  const browserAvailable = guestCapability(status, "browser");
  const projectsAvailable = guestCapability(status, "projects");
  const editorAvailable = guestCapability(status, "editor");
  const desktopAvailable = guestCapability(status, "desktop");

  const current = tabs.find((t) => t.id === active);
  const terminal = !desktopOpen && current?.kind === "terminal";
  const busy = Boolean(status?.job?.running);
  const running = Boolean(status?.vm_running);
  const showHome = storageRecovery || (!desktopOpen && (home || !running || !current));
  const setupProgress = busy || status?.job?.error ? status?.job?.setup_progress : undefined;

  const cliSessions = useCLISessions(
    Boolean(status && !busy && !storageRecovery && guestCapability(status, "claude-cli")),
    windowVisible,
  );

  const other = tabs.find((tab) => tab.id === layout.other);
  const split = Boolean(other && current && !showHome && !desktopOpen);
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
      !desktopOpen &&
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

  // Guest audio output pipeline.
  const audio = useAudioOutput(
    running &&
      guestCapability(status, "audio") &&
      !storageRecovery &&
      !status?.environment_update_required &&
      !connectionError,
  );
  useEffect(() => {
    if (audio.error) notify(audio.error);
  }, [audio.error, notify]);

  const groups = useMemo(() => projectGroups(status), [status]);
  const projects = useMemo(() => groups.map((group) => group.workspace), [groups]);
  const selectedWorkspace = selectedProject || status?.workspace || "";
  const workspace =
    groups.find((group) => group.folders.includes(selectedWorkspace))?.workspace ||
    selectedWorkspace;
  const contentWorkspace = terminal && !showHome ? current?.workspace || workspace : workspace;

  const setupProxy = !nativeGuestLabel && needsProxySetup(settings, status, proxy);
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

  const projectFilesCached =
    settings?.project_file_cache === true && !/^(windows|macos)/.test(status?.guest_system || "");

  const refreshProjectFiles = async () => {
    setProjectRefreshing(true);
    try {
      await api("/projects/refresh", {});
      notify("项目文件已刷新");
    } catch (error) {
      notify(getErrorMessage(error));
    } finally {
      setProjectRefreshing(false);
    }
  };

  // Desktop uploads & downloads telemetry.
  const desktopFiles = useDesktopFiles(
    Boolean(status?.ready && desktopAvailable),
    notify,
    desktopOpen && !settingsOpen && !managementPage && !storageRecovery && windowVisible,
    windowVisible,
  );
  const downloads = useMemo(
    () =>
      [
        ...(Array.isArray(browser.downloads) ? browser.downloads : []),
        ...desktopFiles.downloads,
      ] as DownloadItem[],
    [browser.downloads, desktopFiles.downloads],
  );
  useDownloadNotifications(
    downloads,
    notify,
    Boolean((browser.uploads && browser.uploads.length > 0) || desktopFiles.uploads.length > 0),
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

  const action = useCallback(
    async <T = unknown>(path: string, body: Record<string, unknown> = {}): Promise<T | null> => {
      try {
        return await api<T>(path, body);
      } catch (error) {
        notify(getErrorMessage(error));
        return null;
      }
    },
    [notify],
  );

  const select = useCallback(
    async (id: string, focusContent = true) => {
      setTailnetLogin(null);
      setManagementPage("");
      const currentTabs = useWorkspaceStore.getState().tabs;
      const tab = currentTabs.find((t) => t.id === id);
      if (tab && tab.kind !== "terminal") browserDismissedRef.current = false;
      setDesktopOpen(false);
      setHome(false);
      if (tab?.kind === "browser-settings") setLayout({ active: id });
      else setActive(id);
      if (!tab?.incognito) {
        try {
          localStorage.setItem(clientStorageKey("cage-active"), id);
        } catch {
          // Optional persistence.
        }
      }
      if (tab?.kind === "terminal" && tab.workspace) setSelectedProject(tab.workspace);
      if (tab && tab.kind !== "terminal") {
        try {
          await api("/browser/activate", { id });
          if (activeRef.current === id) {
            setBrowser((previous) => ({ ...previous, active: id }));
            if (focusContent) remoteRef.current?.focus();
          }
        } catch (error) {
          notify(getErrorMessage(error));
        }
      }
    },
    [
      setTailnetLogin,
      setManagementPage,
      setDesktopOpen,
      setHome,
      setLayout,
      setActive,
      setSelectedProject,
      setBrowser,
      notify,
    ],
  );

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
    browserAvailable,
    showHome,
    desktopOpen,
    workspaceBoxRef,
    selectTab: select,
  });

  // Override browserDismissedRef with split hook dismissal closure synced back via select/open
  useTailnetLoginMonitor({
    ready: Boolean(status?.ready),
    showHome,
  });

  const startEnvironment = useCallback(
    async (options: Record<string, unknown> = {}) => {
      if (startingRef.current) return;
      startingRef.current = true;
      setStartRequest({ id: null });
      try {
        const result = await action<{ id?: string }>("/start", options);
        setStartRequest(result ? { id: result.id ?? null } : null);
        if (result) void refreshStatus();
      } finally {
        startingRef.current = false;
      }
    },
    [action, refreshStatus, setStartRequest],
  );

  const openBrowserPage = useCallback(
    async (
      url = status?.guest_system === "windows-remote" && !guestCapability(status, "network")
        ? "about:blank"
        : settings?.browser_home_url || "https://www.bing.com/",
      incognito = Boolean(current?.incognito),
    ) => {
      if (!browserAvailable) {
        notify("此 Windows 云端环境的浏览器尚未接通。当前可使用隔离 PowerShell 终端。");
        return null;
      }
      setTailnetLogin(null);
      browserDismissedRef.current = false;
      const result = await action<BrowserActionResult>("/browser/new", { url, incognito });
      if (result?.id) {
        const resultId = result.id;
        setManagementPage("");
        setDesktopOpen(false);
        setHome(false);
        setTabs((list) =>
          list.some((t) => t.id === resultId)
            ? list
            : [
                ...list,
                {
                  id: resultId,
                  incognito,
                  kind: "web",
                  url,
                  title: "新标签页",
                },
              ],
        );
        setActive(resultId);
      }
      return result;
    },
    [
      status,
      settings?.browser_home_url,
      current?.incognito,
      browserAvailable,
      notify,
      setTailnetLogin,
      action,
      setManagementPage,
      setDesktopOpen,
      setHome,
      setTabs,
      setActive,
    ],
  );

  const newPage = useCallback(() => openBrowserPage(), [openBrowserPage]);

  const showBrowserResult = useCallback(
    (result?: WorkspaceTab | BrowserActionResult | null) => {
      if (!result?.id) return;
      const nextTab: WorkspaceTab = {
        ...result,
        id: result.id,
        kind: result.kind || "web",
      };
      browserDismissedRef.current = false;
      setTailnetLogin(null);
      setManagementPage("");
      setDesktopOpen(false);
      setHome(false);
      setTabs((previous) =>
        previous.some((tab) => tab.id === nextTab.id)
          ? previous.map((tab) => (tab.id === nextTab.id ? { ...tab, ...nextTab } : tab))
          : [...previous, nextTab],
      );
      setLayout({ active: nextTab.id });
    },
    [setTailnetLogin, setManagementPage, setDesktopOpen, setHome, setTabs, setLayout],
  );

  const openBrowserSettings = useCallback(
    async (section = "general") => {
      const result = await action<BrowserActionResult>("/browser/settings", { mode: section });
      if (result) showBrowserResult(result);
    },
    [action, showBrowserResult],
  );

  const openInternalPage = useCallback(
    async (mode: string, id?: string) => {
      const result = await action<BrowserActionResult>("/browser/internal-page", { mode, id });
      if (result) showBrowserResult(result);
    },
    [action, showBrowserResult],
  );

  const openSettingsPageResult = useCallback(
    async (result: { id?: string; url?: string }) =>
      result.id ? showBrowserResult(result) : openBrowserPage(result.url, false),
    [showBrowserResult, openBrowserPage],
  );

  const openBrowser = useCallback(() => {
    const tab =
      tabs.find((t) => t.id === lastBrowserTabRef.current && t.kind !== "terminal") ||
      tabs.find((t) => t.id === browser.active && t.kind !== "terminal") ||
      tabs.find((t) => t.kind !== "terminal");
    return tab ? select(tab.id) : newPage();
  }, [tabs, browser.active, select, newPage]);

  const showTerminal = useCallback(
    (result: TerminalApiItem) => {
      setTailnetLogin(null);
      setManagementPage("");
      const tab: WorkspaceTab = {
        ...result,
        id: `terminal:${result.id}`,
        sessionId: result.id,
        terminalKind: result.kind,
        kind: "terminal",
      };
      setTabs((list) => [
        ...list.filter(
          (t) =>
            t.id !== tab.id && (!tab.cli_session_id || t.cli_session_id !== tab.cli_session_id),
        ),
        tab,
      ]);
      if (result.workspace) setSelectedProject(result.workspace);
      setDesktopOpen(false);
      setHome(false);
      setActive(tab.id);
    },
    [
      setTailnetLogin,
      setManagementPage,
      setTabs,
      setSelectedProject,
      setDesktopOpen,
      setHome,
      setActive,
    ],
  );

  const createTerminal = useCallback(
    async (path: string, kind: string, loginAccountId?: string) => {
      setTerminalChoice(null);
      const result = await api<TerminalApiItem>("/terminals", {
        workspace: path,
        kind,
        ...(loginAccountId ? { claude_account_id: loginAccountId } : {}),
      });
      showTerminal(result);
      sessionsChanged();
      if (
        kind === "claude" &&
        result.claude_account_id &&
        !claudeProfiles.accounts?.some((profile) => profile.id === result.claude_account_id)
      ) {
        claudeProfiles.load();
      }
    },
    [setTerminalChoice, showTerminal, claudeProfiles],
  );

  const newTerminal = useCallback(
    (path = workspace, anchor: HTMLElement | null = terminalTriggerRef.current) => {
      if (system === "windows-remote" && !guestCapability(status, "claude-cli")) {
        createTerminal(status?.workspace || "", "shell").catch((error: unknown) =>
          notify(getErrorMessage(error)),
        );
        return;
      }
      if (!path && system !== "windows-remote") {
        openProjectDialog("");
        return;
      }
      toggleTerminalChoice(path, anchor);
    },
    [system, status, workspace, createTerminal, notify, openProjectDialog, toggleTerminalChoice],
  );

  const newTerminalHere = useCallback(
    (event?: { currentTarget?: EventTarget | null }) => {
      const target =
        event?.currentTarget instanceof HTMLElement && event.currentTarget.tagName === "BUTTON"
          ? event.currentTarget
          : terminalTriggerRef.current;
      newTerminal(contentWorkspace, target);
    },
    [newTerminal, contentWorkspace],
  );

  const openSessionTerminal = useCallback(
    async (session: Pick<CLISession, "id" | "running">) => {
      if (session.running) return;
      if (sessionOpenRequestRef.current?.id === session.id) return;
      sessionOpenRequestRef.current?.controller.abort();
      const controller = new AbortController();
      const request = { id: session.id, controller };
      sessionOpenRequestRef.current = request;
      setOpeningSession(session.id);
      setSessionOpenError(null);
      const timer = setTimeout(
        () =>
          controller.abort(
            new Error("打开会话超时，历史已保留。请重新打开；若仍失败，请在设置中导出诊断包。"),
          ),
        60000,
      );
      try {
        const view = await api<{ desktop_terminal_id?: string }>(
          `/cli/sessions/${session.id}/open`,
          {},
          undefined,
          {},
          { signal: controller.signal },
        );
        const terminals = await api<TerminalApiItem[]>(
          "/terminals",
          undefined,
          undefined,
          {},
          { signal: controller.signal },
        );
        if (sessionOpenRequestRef.current !== request) return;
        const found = terminals.find(
          (item) => item.id === view.desktop_terminal_id && item.cli_session_id === session.id,
        );
        if (!found) throw new Error("终端状态已变化，请重新打开会话");
        showTerminal(found);
        sessionsChanged();
      } catch (error) {
        const errorCode =
          typeof error === "object" && error && "code" in error
            ? (error as { code?: string }).code
            : undefined;
        if (sessionOpenRequestRef.current === request && errorCode !== "connection_changed") {
          const reason = controller.signal.aborted ? controller.signal.reason : error;
          setSessionOpenError({
            id: session.id,
            message: getErrorMessage(reason),
          });
        }
      } finally {
        clearTimeout(timer);
        if (sessionOpenRequestRef.current === request) {
          sessionOpenRequestRef.current = null;
          setOpeningSession("");
        }
      }
    },
    [setOpeningSession, setSessionOpenError, showTerminal],
  );

  const archiveSession = useCallback(
    async (session: { id: string; title?: string }, anchor?: HTMLElement | null) => {
      await confirm({
        title: "归档这段会话？",
        body: "归档会关闭关联终端。历史将保留，可从设置中的已归档会话恢复。",
        confirm: "归档会话",
        pendingLabel: "正在归档…",
        anchor,
        submit: async () => {
          await api(`/cli/sessions/${session.id}/archive`, {});
          setTabs((list) => list.filter((tab) => tab.cli_session_id !== session.id));
          sessionsChanged();
          void refreshStatus();
        },
      });
    },
    [confirm, setTabs, refreshStatus],
  );

  const pinSession = useCallback(
    async (session: Pick<CLISessionEntry, "id" | "pinned">) => {
      try {
        await api(`/cli/sessions/${session.id}/metadata`, { pinned: !session.pinned });
        sessionsChanged();
      } catch (error) {
        notify(getErrorMessage(error));
      }
    },
    [notify],
  );

  const openEditor = useCallback(
    async (path = workspace) => {
      if (!browserAvailable || !editorAvailable) {
        notify("此 Windows 云端环境的文件编辑器尚未接通。当前可在隔离 PowerShell 中操作文件。");
        return;
      }
      if (!path) {
        openProjectDialog("");
        return;
      }
      browserDismissedRef.current = false;
      setTailnetLogin(null);
      const result = await action<BrowserActionResult>("/browser/editor", { workspace: path });
      if (result?.id) {
        const editorId = result.id;
        setManagementPage("");
        setDesktopOpen(false);
        setHome(false);
        setTabs((list) =>
          list.some((t) => t.id === editorId)
            ? list
            : [
                ...list,
                {
                  id: editorId,
                  kind: "editor",
                  workspace: path,
                  url: `http://127.0.0.1:18080/?folder=${encodeURIComponent(path)}`,
                  title: "文件编辑器",
                },
              ],
        );
        setActive(editorId);
      }
    },
    [
      workspace,
      browserAvailable,
      editorAvailable,
      notify,
      openProjectDialog,
      setTailnetLogin,
      action,
      setManagementPage,
      setDesktopOpen,
      setHome,
      setTabs,
      setActive,
    ],
  );

  const closeTab = useCallback(
    async (tab: WorkspaceTab, anchor?: HTMLElement | null) => {
      if (macGuest && tab.native_window) {
        closeBrowser();
        return;
      }
      if (tab.cli_session_id) {
        await archiveSession({ id: tab.cli_session_id, title: tab.title }, anchor);
        return;
      }
      if (tab.kind === "terminal") {
        if (
          !tab.closed &&
          !(await confirm({
            title: "关闭这个终端会话？",
            body: "该终端中的交互命令可能被中断。网页和其他终端不受影响。",
            confirm: "关闭终端",
          }))
        ) {
          return;
        }
        try {
          await api(`/terminals/${tab.sessionId}`, undefined, "DELETE");
        } catch (error) {
          notify(getErrorMessage(error));
          return;
        }
      } else {
        if (
          tab.kind === "editor" &&
          !(await confirm({
            title: "关闭文件编辑器？",
            body: "请先保存未完成的修改。文件仍保留在共享项目中。",
            confirm: "关闭编辑器",
          }))
        ) {
          return;
        }
        if (!(await action("/browser/close", { id: tab.id }))) return;
        const currentTailnetLogin = useWorkbenchStore.getState().tailnetLogin;
        if (tab.id === currentTailnetLogin?.tabId) setTailnetLogin(null);
      }

      removeTabFromStore(tab.id);

      const remainingTabs = tabs.filter((item) => item.id !== tab.id);
      if (tab.kind !== "terminal" && !remainingTabs.some((item) => item.kind !== "terminal")) {
        return;
      }
      if (split && other && (tab.id === active || tab.id === other.id)) {
        const remaining = tab.id === active ? other.id : active;
        setLayout({ active: remaining });
        await select(remaining);
      } else if (active === tab.id) {
        const group = displayTabs.filter((item) =>
          tab.kind === "terminal"
            ? item.kind === "terminal" && item.workspace === tab.workspace
            : item.kind !== "terminal",
        );
        const at = group.findIndex((item) => item.id === tab.id);
        const next = group[at + 1] || group[at - 1];
        if (next) await select(next.id);
        else setActive("");
      }
    },
    [
      macGuest,
      closeBrowser,
      archiveSession,
      confirm,
      notify,
      action,
      setTailnetLogin,
      removeTabFromStore,
      tabs,
      split,
      other,
      active,
      setLayout,
      select,
      displayTabs,
      setActive,
    ],
  );

  const navigate = useCallback(
    async (id: string, address: string) => {
      try {
        const internal =
          /^cage:\/\/settings(?:#(general|appearance|privacy|extensions|about))?\/?$/.exec(
            address.trim(),
          );
        if (internal) {
          await openBrowserSettings(internal[1] || "general");
          return;
        }
        const url = normalizeURL(address);
        if (network.mode !== "open" && !isGuestLocalURL(url)) {
          setSafetyOpen(true);
          notify("请先完成关键检查，再访问外部网站。");
          return;
        }
        await action("/browser/navigate", { id, url });
        remoteRef.current?.focus();
      } catch (error) {
        notify(getErrorMessage(error));
      }
    },
    [openBrowserSettings, network.mode, setSafetyOpen, notify, action],
  );

  const stop = useCallback(async () => {
    if (
      await confirm({
        title: setupProgress ? "停止安装环境？" : "停止当前环境？",
        body: setupProgress
          ? "当前安装任务会停止。下次启动环境时可以继续安装。"
          : "请先保存文件。当前终端会话会结束，浏览器登录和项目文件会保留。",
        confirm: setupProgress ? "停止安装" : "停止环境",
      })
    ) {
      await action("/stop");
    }
  }, [confirm, setupProgress, action]);

  const cancelAutomaticExit = useCallback(() => {
    quitAfterStopRef.current = null;
    setQuitting(null);
  }, [setQuitting]);

  const stopAndQuit = useCallback(async () => {
    const request = { id: null };
    quitAfterStopRef.current = request;
    setQuitting({ error: "" });
    try {
      await stopAndExit({
        stop: () => api<{ id?: string }>("/stop", {}),
        readStatus: () => api<StopStatusSnapshot>("/status"),
        exit: () => native("quitNow"),
        isCancelled: () => quitAfterStopRef.current !== request,
        onStatus: (nextStatus) => {
          queryClient.setQueryData(queryKeys.status(), (previous: unknown) =>
            previous && typeof previous === "object"
              ? { ...(previous as Record<string, unknown>), ...nextStatus }
              : nextStatus,
          );
        },
      });
    } catch (error) {
      if (quitAfterStopRef.current === request) {
        quitAfterStopRef.current = null;
        setQuitting({ error: getErrorMessage(error) });
      }
    }
  }, [setQuitting, queryClient]);

  useWorkbenchKeyboard({
    status,
    current,
    switchTabs,
    active,
    busy,
    running,
    terminal,
    showHome,
    macGuest,
    projectsAvailable,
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
  });

  const project = projectName(contentWorkspace, groups);

  const renameTab = useCallback(
    (tab: WorkspaceTab) => {
      openRename({
        id: tab.id,
        title: tabName({ ...tab, incognito: false }, metadata, project),
      });
    },
    [openRename, metadata, project],
  );

  const updateSharedMetadata = useCallback(
    async (tab: WorkspaceTab, changes: Record<string, unknown>) => {
      const updated = await api<TerminalApiItem>(`/terminals/${tab.sessionId}/metadata`, changes);
      setTabs((list) =>
        list.map((item) =>
          item.id === tab.id
            ? {
                ...item,
                title: updated.title,
                custom_title: updated.custom_title,
                pinned: updated.pinned,
                metadata_set: true,
              }
            : item,
        ),
      );
    },
    [setTabs],
  );

  const changeTabMetadata = useCallback(
    (next: WorkspaceMetadata) => {
      if (!changeTabMetadataInStore(tabLayoutKey, next)) {
        notify("未能保存界面偏好，请检查本地存储空间。");
      }
    },
    [changeTabMetadataInStore, tabLayoutKey, notify],
  );

  const pinTab = useCallback(
    (id: string) => {
      const tab = tabs.find((item) => item.id === id);
      const entry = metadata[id];
      const isPinned = Boolean(
        typeof entry === "object" && !Array.isArray(entry) && "pinned" in entry
          ? entry.pinned
          : false,
      );
      if (tab?.cli_session_id) {
        void updateSharedMetadata(tab, { pinned: !isPinned }).catch((error: unknown) =>
          notify(getErrorMessage(error)),
        );
        return;
      }
      changeTabMetadata({
        ...metadata,
        [id]: {
          ...(typeof entry === "object" && !Array.isArray(entry) ? entry : {}),
          pinned: !isPinned,
        },
      });
    },
    [tabs, metadata, updateSharedMetadata, notify, changeTabMetadata],
  );

  const reorder = useCallback(
    (from: string, to: string | null, scopeOrder?: readonly string[]) => {
      if (!to && !scopeOrder) return;
      if (
        !reorderTabsInStore(
          tabLayoutKey,
          displayTabs,
          from,
          to ?? from,
          scopeOrder ? [...scopeOrder] : undefined,
        )
      ) {
        notify("未能保存界面偏好，请检查本地存储空间。");
      }
    },
    [reorderTabsInStore, tabLayoutKey, displayTabs, notify],
  );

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

  const expandSidebar = useCallback(() => {
    if (!setSidebarCollapsed(false)) {
      notify("未能保存界面偏好，请检查本地存储空间。");
    }
  }, [setSidebarCollapsed, notify]);

  const collapseSidebar = useCallback(() => {
    if (!setSidebarCollapsed(true)) {
      notify("未能保存界面偏好，请检查本地存储空间。");
    }
  }, [setSidebarCollapsed, notify]);

  const sidebarButton = useCallback(
    (side: PaneSide | "" = "") =>
      sidebarCollapsed && side !== "right" ? <ExpandSidebar onClick={expandSidebar} /> : null,
    [sidebarCollapsed, expandSidebar],
  );

  const expandButton = useCallback(
    (tab?: WorkspaceTab | null) =>
      split && tab ? (
        <ExpandPane
          onClick={() => {
            setLayout({ active: tab.id });
            void select(tab.id);
          }}
        />
      ) : null,
    [split, setLayout, select],
  );

  const focusHeader = useCallback(
    (tab?: WorkspaceTab) => {
      if (tab && tab.id !== activeRef.current) void select(tab.id, false);
    },
    [select],
  );

  const terminalMenuAt = useCallback(
    (location: string) =>
      terminalChoice?.anchor?.dataset.terminalLocation === location ? (
        <TerminalMenu
          choice={terminalChoice}
          busy={busy}
          onClose={() => setTerminalChoice(null)}
          onSelect={(kind) => {
            createTerminal(terminalChoice.path, kind).catch((error: unknown) =>
              notify(getErrorMessage(error)),
            );
          }}
        />
      ) : null,
    [terminalChoice, busy, setTerminalChoice, createTerminal, notify],
  );

  const renderTerminalHeader = useCallback(
    (tab: WorkspaceTab | null) => {
      const path = tab?.workspace || workspace;
      const account = tab?.claude_account_id ? terminalAccountName(tab) : "";
      const detail =
        tab?.terminalKind === "claude-login"
          ? `登录 · ${account || "新账号"}`
          : account
            ? `Claude · ${account}${tab?.claude_account_source === "default" ? "（启动时账号）" : ""}`
            : "";
      const location = split && tab ? `heading-${tab.id}` : "heading";
      return (
        <TerminalHeader
          tab={tab}
          project={projectName(path, groups)}
          metadata={metadata}
          contentWorkspace={path}
          terminalDetail={detail}
          terminalDetailHint={
            tab?.claude_account_source === "default"
              ? "此终端按启动时的普通终端登录标记。若普通终端已换号，请重新打开工作会话确认身份。"
              : detail
          }
          busy={busy}
          onHome={() => setHome(true)}
          sidebarButton={sidebarButton(paneSide(tab?.id))}
          exitButton={expandButton(tab)}
          location={location}
          triggerRef={!tab || tab.id === active ? terminalTriggerRef : undefined}
          menu={terminalMenuAt(location)}
          onClose={() => {
            if (tab) void closeTab(tab);
          }}
        />
      );
    },
    [
      workspace,
      terminalAccountName,
      split,
      groups,
      metadata,
      busy,
      setHome,
      sidebarButton,
      paneSide,
      expandButton,
      active,
      terminalMenuAt,
      closeTab,
    ],
  );

  const recoverEditor = useCallback(
    async (tab: WorkspaceTab) => {
      if (
        !(await confirm({
          title: "重启编辑器？",
          body: "请先保存文件。浏览器、终端和环境会继续运行。",
          confirm: "重启编辑器",
        }))
      ) {
        return;
      }
      setRecoveringEditor(true);
      try {
        await api("/browser/editor-restart", { workspace: tab.workspace || workspace });
        notify("编辑器已恢复");
      } catch (error) {
        notify(getErrorMessage(error));
      } finally {
        setRecoveringEditor(false);
      }
    },
    [confirm, setRecoveringEditor, workspace, notify],
  );

  const paneTabs = useCallback(
    (tab: WorkspaceTab) =>
      !dualBrowser
        ? browserTabs
        : browserTabs.filter(
            (item) => item.id === tab.id || (tab.id === leftId && item.id !== rightId),
          ),
    [dualBrowser, browserTabs, leftId, rightId],
  );

  const renderBrowserHeader = useCallback(
    (tab: WorkspaceTab) => (
      <BrowserHeader
        tab={tab}
        tabs={paneTabs(tab)}
        metadata={metadata}
        vertical={browserTabLayout === "vertical"}
        ready={Boolean(status?.ready)}
        busy={busy}
        focused={active === tab.id}
        compact={split}
        splitDrag={splitDrag}
        sidebarButton={sidebarButton(paneSide(tab.id))}
        exitButton={expandButton(tab)}
        triggerRef={tab.id === active ? terminalTriggerRef : undefined}
        location={split ? `heading-${tab.id}` : "heading"}
        menu={terminalMenuAt(split ? `heading-${tab.id}` : "heading")}
        back={
          tab.kind !== "browser-settings" &&
          (browser.split?.history?.[tab.id]?.back ?? (tab.id === browser.active && browser.back))
        }
        forward={
          tab.kind !== "browser-settings" &&
          (browser.split?.history?.[tab.id]?.forward ??
            (tab.id === browser.active && browser.forward))
        }
        action={action}
        onSelect={select}
        onClose={closeTab}
        onRename={renameTab}
        onPin={pinTab}
        onReorder={reorder}
        onNew={newPage}
        onNavigate={(address: string) => void navigate(tab.id, address)}
        onOpen={openBrowserPage}
        onNewPrivate={() => void openBrowserPage(undefined, true)}
        onNewRegular={() => void openBrowserPage(undefined, false)}
        onSettings={openBrowserSettings}
        onReload={() =>
          tab.kind === "browser-settings"
            ? bumpBrowserSettingsRevision()
            : void action("/browser/reload", { id: tab.id })
        }
        onCloseBrowser={!dualBrowser || tab.id === rightId ? closeBrowser : undefined}
        downloads={downloads}
        onStatus={notify}
        onEditor={() => void openEditor(tab.workspace || workspace)}
        recoveringEditor={recoveringEditor}
        onRecover={() => void recoverEditor(tab)}
      />
    ),
    [
      paneTabs,
      metadata,
      browserTabLayout,
      status?.ready,
      busy,
      active,
      split,
      splitDrag,
      sidebarButton,
      paneSide,
      expandButton,
      terminalMenuAt,
      browser,
      action,
      select,
      closeTab,
      renameTab,
      pinTab,
      reorder,
      newPage,
      navigate,
      openBrowserPage,
      openBrowserSettings,
      bumpBrowserSettingsRevision,
      dualBrowser,
      rightId,
      closeBrowser,
      downloads,
      notify,
      openEditor,
      workspace,
      recoveringEditor,
      recoverEditor,
    ],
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
        className={`app h-dvh flex flex-col overflow-hidden ${sidebarCollapsed ? "sidebar-collapsed" : ""}`}
      >
        <div
          className={`workbench-shell flex h-full min-h-0 ${
            settingsOpen
              ? "settings-open [&_.workspace-sidebar]:invisible [&_.workspace-sidebar]:pointer-events-none [&_.status-bar]:invisible [&_.status-bar]:pointer-events-none [&_.workbench-main>.chrome]:invisible [&_.workbench-main>.chrome]:pointer-events-none"
              : ""
          }`}
          inert={settingsOpen || undefined}
        >
          {!sidebarCollapsed && (
            <WorkspaceSidebar
              onClaudeAccounts={() => openManagementPage("claude-accounts")}
              claudeAccountsOpen={managementPage === "claude-accounts"}
              tailscaleOpen={managementPage === "tailscale"}
              updateAction={<SidebarAppUpdateButton appUpdates={appUpdates} />}
              workspace={selectedProject || status.workspace || ""}
              guestSystem={status.guest_system || guestSystem?.guest_system || "debian-13"}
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
              onProjectRefresh={projectFilesCached ? refreshProjectFiles : undefined}
              projectRefreshing={projectRefreshing}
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
              runtimeLabel={runtimeLabel}
              network={network}
              onHome={() => {
                setManagementPage("");
                setDesktopOpen(false);
                setHome(true);
              }}
              browserAvailable={browserAvailable}
              editorAvailable={editorAvailable}
              projectsAvailable={projectsAvailable}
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
              onBrowser={openBrowser}
              onTailscale={() => openManagementPage("tailscale")}
              desktopOpen={!managementPage && desktopOpen}
              onClaudeWeb={() => void openBrowserPage("https://claude.ai/")}
              onClaudeDesktop={() => {
                setManagementPage("");
                setHome(false);
                setDesktopOpen(true);
              }}
              onEditor={openEditor}
              onSettings={openSettings}
              onSafety={() => setSafetyOpen(true)}
              onCollapse={collapseSidebar}
            />
          )}

          <div className="workbench-main flex flex-col flex-1 min-w-0">
            {!managementPage && showHome && renderTerminalHeader(null)}

            {!managementPage &&
              status.ready &&
              status.guest_system === "windows-remote" &&
              !status.workload_ready &&
              !connectionError && (
                <div
                  className="remote-capability-banner flex-none flex flex-wrap items-center gap-x-2.5 gap-y-1.5 px-3 py-1.5 bg-chrome border-b border-line text-xs"
                  role="status"
                >
                  <span className="flex-[1_1_20em]">
                    {browserAvailable
                      ? `Windows 云端：隔离 PowerShell 和浏览器已接通，外网${guestCapability(status, "network") ? "已开放" : "尚未开放"}；桌面和外部项目仍在适配。`
                      : "Windows 云端适配中：隔离 PowerShell 已接通，浏览器、桌面和外部项目尚未接通。"}
                  </span>
                  {browserAvailable && (
                    <button
                      type="button"
                      className={BTN_BASE}
                      disabled={!status.ready || busy}
                      onClick={() => void openBrowser()}
                    >
                      打开浏览器
                    </button>
                  )}
                  <button
                    type="button"
                    className={BTN_BASE}
                    disabled={!status.ready || busy}
                    onClick={() =>
                      createTerminal(status.workspace || "", "shell").catch((error: unknown) =>
                        notify(getErrorMessage(error)),
                      )
                    }
                  >
                    打开 PowerShell
                  </button>
                </div>
              )}

            {browserAvailable && browserError && running && !connectionError && (
              <div className={CONNECTION_BANNER} role="status">
                <span>客机浏览器暂时无法连接。{browserError}</span>
                <button type="button" className={BTN_BASE} onClick={() => void refreshStatus()}>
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
                  onClick={() => (nativeAvailable() ? void native("reconnect") : location.reload())}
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
              macGuest={macGuest}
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
              onExpandSidebar={expandSidebar}
              onRefreshStatus={refreshStatus}
              onAction={action}
              onOpenBrowserPage={openBrowserPage}
              onCreateTerminal={createTerminal}
              onSelectTab={select}
              onCloseTab={closeTab}
              onRenameTab={renameTab}
              onPinTab={pinTab}
              onReorderTabs={reorder}
              onNewPage={newPage}
              onOpenBrowserSettings={openBrowserSettings}
              onOpenInternalPage={openInternalPage}
              onOpenSettingsPageResult={openSettingsPageResult}
              onSaveSettings={updateSettingsCache}
              onShowBrowserResult={showBrowserResult}
              onOpenSessionTerminal={openSessionTerminal}
              onFocusHeader={focusHeader}
              welcomeProps={{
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
                cliSessions: cliSessions.sessions,
                metadata,
                terminalMenuAt,
                onStartEnvironment: startEnvironment,
                onStop: stop,
                onNewTerminal: newTerminal,
                onNewTerminalHere: () => newTerminalHere(),
                onOpenEditor: openEditor,
                onOpenBrowser: openBrowser,
                onSelectTab: select,
                onOpenSessionTerminal: openSessionTerminal,
              }}
            />

            <WorkbenchStatusBar
              status={status}
              settings={settings}
              proxy={proxy}
              running={running}
              busy={busy}
              network={network}
              appUpdates={appUpdates}
              audio={audio}
              onStop={stop}
            />
          </div>
        </div>

        <BrowserUploads
          requests={
            status.ready ? ((browser.uploads as UploadRequestItem[] | undefined) ?? []) : []
          }
          onStatus={notify}
        />

        {settingsOpen && (
          <SettingsPanel
            current={settings}
            status={status}
            initialSection={settingsSection}
            onClose={closeSettings}
            onSaved={refreshSettings}
            onConfirm={confirm}
          />
        )}

        {projectDialog && (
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
        )}

        {safetyOpen && (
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
        )}

        {dialogs}
      </div>
    </SafetyChecklistContext.Provider>
  );
}

function SidebarAppUpdateButton({ appUpdates }: { appUpdates: UseAppUpdatesResult }) {
  return <AppUpdateButton updates={appUpdates} />;
}

function AppearanceMotionBridge({ children }: { children: ReactNode }) {
  const { appearance } = useAppearance();
  return (
    <MotionConfig
      reducedMotion={reducedMotionMode(appearance)}
      transition={{ duration: 0.2, ease: MOTION_EASE }}
    >
      {children}
    </MotionConfig>
  );
}

/** Root workbench shell providing appearance theming, motion config, and first-run initialization gate. */
export function Workbench() {
  return (
    <AppearanceProvider>
      <AppearanceMotionBridge>
        <InitializationGate>
          <AppContent />
        </InitializationGate>
      </AppearanceMotionBridge>
    </AppearanceProvider>
  );
}

export default Workbench;
