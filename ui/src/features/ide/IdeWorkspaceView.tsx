import {
  ArrowLeft,
  ArrowRight,
  Globe2,
  Minus,
  Plug,
  Plus,
  RefreshCw,
  ShieldAlert,
  SlidersHorizontal,
  WifiOff,
  X,
} from "lucide-react";
import {
  lazy,
  type MutableRefObject,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { BrowserDownloads, type DownloadItem } from "../../browser-downloads";
import type { ClaudeAccountProfile, ClaudeExitNode } from "../../claude-accounts";
import { AnimatePresence, MOTION_EASE, m } from "../../motion";
import { BTN_ICON, BTN_SM_BASE, BTN_SM_PRIMARY } from "../../panel-ui";
import { isGuestLocalURL } from "../../safety-state";
import { useIdeStore } from "../../stores/ide";
import type { WorkspaceTab } from "../../stores/workspace";
import type { WorkbenchRemoteHandle } from "../../types/workbench";
import { projectName } from "../../workspace-state";
import type { ClaudeProvidersState, ProviderActiveMode } from "../providers/types";
import type { RemoteViewHandle } from "../remote/RemoteView";
import { IdeHeader } from "./IdeHeader";
import { IdeSidebar } from "./IdeSidebar";
import { IdeViewportPool } from "./IdeViewportPool";
import { type IdeStatus, useIdeSessions, useIdeWorkspace } from "./useIdeWorkspace";

const RemoteView = lazy(() =>
  import("../remote/RemoteView").then((mod) => ({ default: mod.RemoteView })),
);

export interface IdeWorkspaceViewProps {
  ideStatus: IdeStatus | undefined;
  selectedProject: string;
  sidebarCollapsed: boolean;
  settingsOpen: boolean;
  /** False when user temporarily switches to Classic Mode while keeping warm iframes mounted. */
  workspaceVisible?: boolean;
  ready: boolean;
  running?: boolean;
  busy: boolean;
  projectMountModes?: Readonly<Record<string, string>>;
  virtiofsUpgradeAvailable?: boolean;
  onRestartEnvironment?: () => Promise<void> | void;
  keyboard?: "mac" | "native";
  systemClipboard?: boolean;
  setupProxy?: boolean;
  networkMode?: string;
  accountSignedIn?: boolean;
  accountsLoaded?: boolean;
  accounts: readonly ClaudeAccountProfile[];
  exitNodes?: readonly ClaudeExitNode[];
  onAtomicSwitchAccount?: (accountId: string) => Promise<unknown>;
  providersState?: ClaudeProvidersState;
  providerSwitching?: boolean;
  onActivateProvider?: (providerId: string) => Promise<void>;
  onRefreshProviders?: () => void;
  onManageProviders?: () => void;
  onConfigureProxy?: () => void;
  onOpenSafety?: () => void;
  browserTabs: readonly WorkspaceTab[];
  downloads?: DownloadItem[];
  activeBrowserTabId?: string;
  browserBack?: boolean;
  browserForward?: boolean;
  remoteRef?: MutableRefObject<WorkbenchRemoteHandle | null>;
  onBrowserAction?: (path: string, body?: Record<string, unknown>) => unknown;
  onNewBrowserTab?: () => void;
  onCloseBrowserTab?: (tab: WorkspaceTab) => void;
  onNavigateBrowser?: (tabId: string, address: string) => void;
  onSelectBrowserTab?: (tabId: string) => void;
  onOpenBrowserSettings?: () => void;
  onOpenProject: () => void;
  onCreateProject?: () => void;
  onManageProject?: (project: string, action?: "edit" | "remove") => void;
  onActiveProjectChange?: (project: string) => void;
  onManageAccounts: () => void;
  onOpenSettings: () => void;
  onNotify: (message: string) => void;
  onFallbackClipboard: (text: string, message: string) => void;
  onRegisterActions?: (actions: {
    newConversation: () => void;
    toggleLayoutMode: () => void;
    toggleTerminal: () => void;
    newTerminal: () => void;
    selectProject: (project: string) => void;
  }) => void;
}

export function IdeWorkspaceView({
  ideStatus,
  selectedProject,
  sidebarCollapsed,
  settingsOpen,
  workspaceVisible = true,
  ready,
  running = true,
  busy,
  projectMountModes,
  virtiofsUpgradeAvailable = false,
  onRestartEnvironment,
  keyboard = "mac",
  systemClipboard = true,
  setupProxy = false,
  networkMode,
  accountSignedIn,
  accountsLoaded = true,
  accounts,
  exitNodes = [],
  onAtomicSwitchAccount,
  providersState,
  providerSwitching = false,
  onActivateProvider,
  onRefreshProviders,
  onManageProviders,
  onConfigureProxy,
  onOpenSafety,
  browserTabs,
  downloads,
  activeBrowserTabId,
  browserBack = false,
  browserForward = false,
  remoteRef,
  onBrowserAction,
  onNewBrowserTab,
  onCloseBrowserTab,
  onNavigateBrowser,
  onSelectBrowserTab,
  onOpenBrowserSettings,
  onOpenProject,
  onCreateProject,
  onManageProject,
  onActiveProjectChange,
  onManageAccounts,
  onOpenSettings,
  onNotify,
  onFallbackClipboard,
  onRegisterActions,
}: IdeWorkspaceViewProps) {
  const browserDrawerOpen = useIdeStore((state) => state.browserDrawerOpen);
  const setBrowserDrawerOpen = useIdeStore((state) => state.setBrowserDrawerOpen);
  const [drawerZoom, setDrawerZoom] = useState(1);
  const [drawerAddress, setDrawerAddress] = useState("");
  const [guideDismissed, setGuideDismissed] = useState(false);
  const [bypassOfflineUrl, setBypassOfflineUrl] = useState("");
  const drawerRemoteRef = useRef<RemoteViewHandle | null>(null);

  const sessionsQuery = useIdeSessions(Boolean(ideStatus?.available && workspaceVisible));
  const sessionsData = sessionsQuery.data;

  const {
    activeProject,
    activeSessionId,
    layoutMode,
    pool,
    selectProject,
    openSession,
    newConversation,
    toggleLayoutMode,
    toggleTerminal,
    newTerminal,
    switchAccount,
    switchProvider,
    onFrameLoaded,
    ticketPending,
    ticketError,
    modePending,
    accountPending,
    providerPending,
  } = useIdeWorkspace({
    ideStatus,
    sessionsData,
    selectedProject,
    accounts,
    onSelectProjectSync: onActiveProjectChange,
    onAtomicSwitchAccount,
    onActivateProvider,
    onNotify,
  });

  // Expose keyboard actions to App / useWorkbenchKeyboard cleanly.
  useEffect(() => {
    onRegisterActions?.({
      newConversation: () => void newConversation(),
      toggleLayoutMode: () => void toggleLayoutMode(),
      toggleTerminal: () => void toggleTerminal(),
      newTerminal: () => void newTerminal(),
      selectProject: (project: string) => void selectProject(project),
    });
  }, [
    onRegisterActions,
    newConversation,
    toggleLayoutMode,
    toggleTerminal,
    newTerminal,
    selectProject,
  ]);

  // Auto-open right-side isolated browser drawer ONLY for genuine post-hydration newly opened tabs
  // (tab count increases with an unseen tab ID), never on initial hydration, Stop -> Start
  // rehydration, or Chromium cold-start 1->1 target replacement (e.g. about:blank -> home page).
  // Once hydrated for a running VM, keep hydrated=true even if the user closes all tabs so a
  // later 0 -> 1 tab open (e.g. OAuth / xdg-open) still opens the drawer automatically.
  const browserTabsHydratedRef = useRef(ready && running && browserTabs.length > 0);
  const knownBrowserTabsRef = useRef(new Set(ready && running ? browserTabs.map((t) => t.id) : []));
  useEffect(() => {
    if (!ready || !running) {
      browserTabsHydratedRef.current = false;
      knownBrowserTabsRef.current = new Set();
      return;
    }
    if (!browserTabsHydratedRef.current) {
      if (browserTabs.length === 0) {
        knownBrowserTabsRef.current = new Set();
        return;
      }
      browserTabsHydratedRef.current = true;
      knownBrowserTabsRef.current = new Set(browserTabs.map((t) => t.id));
      return;
    }
    const prevKnown = knownBrowserTabsRef.current;
    let hasNewTab = false;
    for (const tab of browserTabs) {
      if (!prevKnown.has(tab.id)) {
        hasNewTab = true;
        break;
      }
    }
    const grewTabCount = browserTabs.length > prevKnown.size;
    knownBrowserTabsRef.current = new Set(browserTabs.map((t) => t.id));
    if (hasNewTab && grewTabCount && workspaceVisible) {
      setBrowserDrawerOpen(true);
    }
  }, [browserTabs, ready, running, setBrowserDrawerOpen, workspaceVisible]);

  // Route external HTTP(S) links intercepted by the macOS native shell inside code-server
  // directly into the guest isolated browser and slide out the right-side browser drawer.
  useEffect(() => {
    if (!workspaceVisible) return undefined;
    const onExternalUrl = (event: Event) => {
      const detail = (event as CustomEvent<{ url?: unknown }>).detail;
      const url = typeof detail?.url === "string" ? detail.url.trim() : "";
      if (!url || !/^https?:\/\//i.test(url)) return;
      setBrowserDrawerOpen(true);
      if (!ready) {
        onNotify("隔离环境安全浏览器尚未就绪，稍后可重试打开链接。");
        return;
      }
      void onBrowserAction?.("/browser/new", { url, incognito: false });
    };
    window.addEventListener("cage-open-external-url", onExternalUrl);
    return () => window.removeEventListener("cage-open-external-url", onExternalUrl);
  }, [onBrowserAction, onNotify, ready, setBrowserDrawerOpen, workspaceVisible]);

  const projects = sessionsData?.projects ?? [];
  const activeProjectMeta = useMemo(
    () => projects.find((item) => item.workspace === activeProject),
    [projects, activeProject],
  );
  const activeSessionMeta = useMemo(
    () => activeProjectMeta?.sessions.find((item) => item.id === activeSessionId),
    [activeProjectMeta, activeSessionId],
  );
  const activeBrowserTab = useMemo(
    () => browserTabs.find((tab) => tab.id === activeBrowserTabId) ?? browserTabs[0],
    [browserTabs, activeBrowserTabId],
  );

  const providers = providersState?.providers ?? [];
  const resolvedActiveMode: ProviderActiveMode =
    ideStatus?.active_mode === "provider" || ideStatus?.active_mode === "subscription"
      ? ideStatus.active_mode
      : providersState?.active_mode === "provider"
        ? "provider"
        : "subscription";
  const resolvedActiveProviderId =
    resolvedActiveMode === "provider"
      ? ideStatus?.active_provider_id || providersState?.active_provider_id || ""
      : "";
  const resolvedActiveProvider = useMemo(
    () =>
      resolvedActiveMode === "provider"
        ? (providers.find((item) => item.id === resolvedActiveProviderId) ?? null)
        : null,
    [resolvedActiveMode, providers, resolvedActiveProviderId],
  );
  const resolvedActiveProviderName =
    resolvedActiveMode === "provider"
      ? resolvedActiveProvider?.name || ideStatus?.active_provider_name || ""
      : "";
  const resolvedActiveProviderModel =
    resolvedActiveMode === "provider"
      ? resolvedActiveProvider?.default_model || ideStatus?.active_provider_model || ""
      : "";

  useEffect(() => {
    setDrawerAddress(activeBrowserTab?.url || "");
  }, [activeBrowserTab?.url]);

  const officialAccountSignedIn =
    accountSignedIn ?? accounts.some((item) => item.status !== "signed_out");
  const isOffline = Boolean(setupProxy || (networkMode && networkMode !== "open"));
  const stateHydrated = ready && running && accountsLoaded && Boolean(ideStatus || providersState);
  const showOnboardingGuide =
    !guideDismissed &&
    stateHydrated &&
    resolvedActiveMode === "subscription" &&
    !officialAccountSignedIn &&
    Boolean(activeProject);
  const currentDrawerUrl = activeBrowserTab?.url || "";
  const showDrawerOfflineOverlay = Boolean(
    ready &&
      isOffline &&
      currentDrawerUrl &&
      !isGuestLocalURL(currentDrawerUrl) &&
      bypassOfflineUrl !== currentDrawerUrl,
  );

  useEffect(() => {
    if (!browserDrawerOpen) return undefined;
    const frameId = requestAnimationFrame(() => {
      drawerRemoteRef.current?.syncSize?.();
    });
    return () => cancelAnimationFrame(frameId);
  }, [browserDrawerOpen]);

  const adjustDrawerZoom = (delta: number) => {
    setDrawerZoom((z) => Math.max(0.75, Math.min(1.5, Math.round((z + delta) * 100) / 100)));
  };

  const setDrawerRemoteRef = useCallback(
    (handle: RemoteViewHandle | null) => {
      const prev = drawerRemoteRef.current;
      drawerRemoteRef.current = handle;
      if (!remoteRef) return;
      if (handle !== null) {
        remoteRef.current = handle;
      } else if (remoteRef.current === prev) {
        remoteRef.current = null;
      }
    },
    [remoteRef],
  );

  // Restore remoteRef when returning from Classic Mode to a Claude workspace with an open drawer.
  useEffect(() => {
    if (workspaceVisible && browserDrawerOpen && ready && remoteRef && drawerRemoteRef.current) {
      remoteRef.current = drawerRemoteRef.current;
    }
  }, [workspaceVisible, browserDrawerOpen, ready, remoteRef]);

  const handleNewDrawerTab = useCallback(() => {
    if (onNewBrowserTab) {
      onNewBrowserTab();
      return;
    }
    void onBrowserAction?.("/browser/new", {
      url: isOffline ? "about:blank" : "https://www.bing.com/",
      incognito: false,
    });
  }, [isOffline, onBrowserAction, onNewBrowserTab]);

  const handleCloseDrawerTab = useCallback(
    (tab: WorkspaceTab) => {
      if (onCloseBrowserTab) {
        onCloseBrowserTab(tab);
        return;
      }
      void onBrowserAction?.("/browser/close", { id: tab.id });
    },
    [onBrowserAction, onCloseBrowserTab],
  );

  return (
    <div className="ide-workspace-shell flex flex-1 min-w-0 min-h-0 overflow-hidden bg-sidebar">
      <AnimatePresence initial={false}>
        {!sidebarCollapsed && (
          <m.div
            key="ide-sidebar-shell"
            className="flex-none flex min-h-0"
            initial={{ opacity: 0, width: 0, overflow: "hidden" }}
            animate={{ opacity: 1, width: 248, transitionEnd: { overflow: "visible" } }}
            exit={{ opacity: 0, width: 0, overflow: "hidden" }}
            transition={{ duration: 0.16, ease: MOTION_EASE }}
          >
            <IdeSidebar
              projects={projects}
              activeProject={activeProject}
              activeSessionId={activeSessionId}
              ideStatus={ideStatus}
              accounts={accounts}
              exitNodes={exitNodes}
              accountSignedIn={officialAccountSignedIn}
              providers={providers}
              activeMode={resolvedActiveMode}
              activeProviderId={resolvedActiveProviderId}
              activeProviderName={resolvedActiveProviderName}
              activeProviderModel={resolvedActiveProviderModel}
              providerSwitching={providerSwitching || providerPending}
              sessionsLoading={sessionsQuery.isFetching}
              sessionsError={
                sessionsQuery.error ? sessionsQuery.error.message : sessionsData?.error || ""
              }
              running={running}
              busy={busy}
              projectMountModes={projectMountModes}
              virtiofsUpgradeAvailable={virtiofsUpgradeAvailable}
              onRestartEnvironment={onRestartEnvironment}
              onNewConversation={(proj) => void newConversation(proj)}
              onSelectProject={(proj) => void selectProject(proj)}
              onSelectSession={(proj, sessId) => void openSession(proj, sessId)}
              onRefreshSessions={() => void sessionsQuery.refetch()}
              onOpenProject={onOpenProject}
              onCreateProject={onCreateProject}
              onManageProject={onManageProject}
              onSwitchAccount={(id) => void switchAccount(id)}
              onActivateProvider={(id) => void switchProvider(id)}
              onRefreshProviders={onRefreshProviders}
              onManageAccounts={onManageAccounts}
              onManageProviders={onManageProviders}
              onOpenProjectTerminal={(proj) => void toggleTerminal(proj)}
              onOpenSettings={onOpenSettings}
            />
          </m.div>
        )}
      </AnimatePresence>

      <div
        className={`flex flex-1 min-w-0 min-h-0 gap-1 pt-0 pr-1.5 pb-1.5 transition-[padding] duration-150 ${
          sidebarCollapsed ? "pl-1.5" : "pl-0"
        }`}
      >
        <div className="ide-main-frame flex flex-col flex-1 min-w-0 min-h-0 rounded-xl border border-ds-card-border bg-paper overflow-hidden">
          <IdeHeader
            activeProject={activeProject}
            activeProjectName={
              activeProjectMeta?.name || (activeProject ? projectName(activeProject) : "")
            }
            activeSessionTitle={activeSessionMeta?.title}
            activeMode={resolvedActiveMode}
            activeProviderName={resolvedActiveProviderName}
            activeProviderModel={resolvedActiveProviderModel}
            activeProviderIconKey={resolvedActiveProvider?.icon_key}
            activeProviderPresetId={resolvedActiveProvider?.preset_id}
            activeProviderBaseUrl={resolvedActiveProvider?.base_url}
            layoutMode={layoutMode}
            modePending={modePending}
            onToggleLayoutMode={() => void toggleLayoutMode()}
            onToggleTerminal={() => void toggleTerminal()}
            onNewTerminal={() => void newTerminal()}
            onReloadViewport={() => void selectProject(activeProject, true)}
            onManageProviders={onManageProviders}
            onOpenSettings={onOpenSettings}
          />

          {showOnboardingGuide && (
            <section
              aria-label="首次使用引导"
              className="relative flex flex-wrap items-center justify-between gap-x-3 gap-y-2 pl-3 pr-9 py-2 bg-chrome/75 dark:bg-chrome-dark/70 border-b border-ds-hairline text-xs flex-none"
            >
              <div className="flex items-center gap-2 min-w-[180px] flex-1">
                {isOffline ? (
                  <WifiOff
                    size={13}
                    strokeWidth={1.7}
                    className="text-accent shrink-0"
                    aria-hidden="true"
                  />
                ) : (
                  <Plug
                    size={13}
                    strokeWidth={1.7}
                    className="text-accent shrink-0"
                    aria-hidden="true"
                  />
                )}
                <span className="text-ink leading-snug">
                  {setupProxy
                    ? "离线模式 · 未登录"
                    : isOffline
                      ? "外网已关闭 · 未登录"
                      : "未登录官方账号"}
                </span>
              </div>
              <div className="flex items-center gap-1.5 flex-wrap min-w-0 max-w-full">
                <button
                  type="button"
                  className={`${BTN_SM_PRIMARY} h-auto min-h-control-sm whitespace-normal text-left max-w-full`}
                  onClick={onManageProviders ?? onOpenSettings}
                >
                  配置自定义供应商
                </button>
                <button
                  type="button"
                  className={`${BTN_SM_BASE} h-auto min-h-control-sm whitespace-normal text-left max-w-full`}
                  onClick={() => {
                    if (setupProxy) {
                      (onConfigureProxy ?? onOpenSettings)();
                    } else if (isOffline) {
                      (onOpenSafety ?? onOpenSettings)();
                    } else {
                      onManageAccounts();
                    }
                  }}
                >
                  {setupProxy ? "去配置代理" : isOffline ? "查看网络检查" : "管理 Claude 账号"}
                </button>
              </div>
              <button
                type="button"
                className={`${BTN_ICON} absolute top-1.5 right-1.5 w-6 h-6 min-h-6 text-muted`}
                aria-label="关闭引导提示"
                title="收起提示"
                onClick={() => setGuideDismissed(true)}
              >
                <X size={12} strokeWidth={1.7} aria-hidden="true" />
              </button>
            </section>
          )}

          <div className="flex flex-1 min-w-0 min-h-0 overflow-hidden">
            <IdeViewportPool
              pool={pool}
              activeProject={activeProject}
              ideRunning={Boolean(ideStatus?.running ?? true)}
              layoutMode={layoutMode}
              obscured={settingsOpen || !workspaceVisible}
              sourceSwitching={providerSwitching || providerPending || accountPending}
              switchingLabel={
                providerSwitching || providerPending
                  ? "正在切换模型供应商…"
                  : accountPending
                    ? "正在切换 Claude 账号…"
                    : ""
              }
              ticketPending={ticketPending}
              ticketError={ticketError}
              onFrameLoaded={onFrameLoaded}
              onRetry={() => void selectProject(activeProject, true)}
              onAddProject={onCreateProject ?? onOpenProject}
            />
          </div>
        </div>

        {workspaceVisible && (
          <AnimatePresence initial={false}>
            {browserDrawerOpen && (
              <m.aside
                key="ide-browser-drawer"
                initial={{ opacity: 0, width: 0 }}
                animate={{ opacity: 1, width: 480 }}
                exit={{ opacity: 0, width: 0 }}
                transition={{ duration: 0.18, ease: MOTION_EASE }}
                onAnimationComplete={() => {
                  if (browserDrawerOpen) drawerRemoteRef.current?.syncSize?.();
                }}
                className="ide-browser-drawer @container/drawer max-w-[50%] flex-none rounded-xl border border-ds-card-border flex flex-col bg-paper min-h-0 overflow-hidden"
                aria-label="安全隔离浏览器抽屉"
              >
                <div className="navigation-row min-h-workbench-header h-workbench-header flex items-center justify-between gap-1.5 px-2.5 border-b border-ds-hairline bg-paper flex-none">
                  <div className="flex items-center gap-0.5 flex-none">
                    <button
                      type="button"
                      className={`${BTN_ICON} w-[24px] h-[24px] min-h-[24px] text-muted`}
                      disabled={!ready || !browserBack || !activeBrowserTab?.id}
                      onClick={() =>
                        activeBrowserTab?.id &&
                        onBrowserAction?.("/browser/back", { id: activeBrowserTab.id })
                      }
                      aria-label="后退"
                      title="后退"
                    >
                      <ArrowLeft size={13} strokeWidth={1.65} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className={`${BTN_ICON} w-[24px] h-[24px] min-h-[24px] text-muted`}
                      disabled={!ready || !browserForward || !activeBrowserTab?.id}
                      onClick={() =>
                        activeBrowserTab?.id &&
                        onBrowserAction?.("/browser/forward", { id: activeBrowserTab.id })
                      }
                      aria-label="前进"
                      title="前进"
                    >
                      <ArrowRight size={13} strokeWidth={1.65} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className={`${BTN_ICON} w-[24px] h-[24px] min-h-[24px] text-muted`}
                      disabled={!ready || !activeBrowserTab?.id}
                      onClick={() =>
                        activeBrowserTab?.id &&
                        onBrowserAction?.("/browser/reload", { id: activeBrowserTab.id })
                      }
                      aria-label="重新加载网页"
                      title="重新加载"
                    >
                      <RefreshCw size={12} strokeWidth={1.65} aria-hidden="true" />
                    </button>
                  </div>
                  <form
                    className="flex-1 min-w-[96px] flex items-center gap-1.5 h-[26px] px-2 rounded-sm border border-[var(--claude-border-strong)] bg-input transition-[border-color,box-shadow] duration-[80ms] focus-within:border-focus focus-within:ring-2 focus-within:ring-focus/30"
                    onSubmit={(event) => {
                      event.preventDefault();
                      const address = drawerAddress.trim();
                      if (!address) return;
                      if (activeBrowserTab?.id) {
                        onNavigateBrowser?.(activeBrowserTab.id, address);
                      } else {
                        void onBrowserAction?.("/browser/new", { url: address, incognito: false });
                      }
                    }}
                  >
                    <Globe2
                      size={12}
                      strokeWidth={1.65}
                      className="text-muted flex-none"
                      aria-hidden="true"
                    />
                    <input
                      type="text"
                      className="w-full min-w-0 bg-transparent border-0 outline-none text-xs text-ink placeholder:text-muted"
                      aria-label="抽屉浏览器地址栏"
                      value={drawerAddress}
                      onChange={(event) => setDrawerAddress(event.target.value)}
                      onFocus={(event) => event.target.select()}
                      placeholder={
                        isOffline ? "输入 http://localhost:端口 预览本地服务…" : "输入网址或搜索…"
                      }
                      disabled={!ready}
                      spellCheck={false}
                    />
                  </form>
                  <div className="flex items-center gap-0.5 flex-none">
                    <div className="flex items-center gap-0.5 @max-[440px]/drawer:hidden">
                      <button
                        type="button"
                        className={`${BTN_ICON} w-[22px] h-[22px] min-h-[22px] text-muted`}
                        onClick={() => adjustDrawerZoom(-0.1)}
                        disabled={!ready || drawerZoom <= 0.75}
                        aria-label="缩小页面"
                        title="缩小页面"
                      >
                        <Minus size={11} strokeWidth={1.75} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="px-1 h-[22px] text-2xs tabular-nums text-muted hover:text-strong bg-transparent border-0 rounded-xs cursor-[var(--control-cursor,default)]"
                        onClick={() => setDrawerZoom(1)}
                        aria-label="重置缩放至 100%"
                        title="重置缩放至 100%"
                      >
                        {Math.round(drawerZoom * 100)}%
                      </button>
                      <button
                        type="button"
                        className={`${BTN_ICON} w-[22px] h-[22px] min-h-[22px] text-muted`}
                        onClick={() => adjustDrawerZoom(0.1)}
                        disabled={!ready || drawerZoom >= 1.5}
                        aria-label="放大页面"
                        title="放大页面"
                      >
                        <Plus size={11} strokeWidth={1.75} aria-hidden="true" />
                      </button>
                    </div>
                    <div className="flex-none flex items-center [&_.browser-download-button]:w-[24px] [&_.browser-download-button]:h-[24px] [&_.browser-download-button]:min-h-[24px] [&_.browser-download-button]:text-muted [&_.browser-download-button_svg]:w-[13px] [&_.browser-download-button_svg]:h-[13px]">
                      <BrowserDownloads
                        downloads={downloads}
                        ready={ready && !busy}
                        onStatus={onNotify}
                      />
                    </div>
                    {onOpenBrowserSettings && (
                      <button
                        type="button"
                        className={`${BTN_ICON} w-[24px] h-[24px] min-h-[24px] text-muted`}
                        disabled={!ready}
                        onClick={onOpenBrowserSettings}
                        aria-label="浏览器设置"
                        title="浏览器设置（Cookie、扩展、主页）"
                      >
                        <SlidersHorizontal size={12} strokeWidth={1.65} aria-hidden="true" />
                      </button>
                    )}
                    <button
                      type="button"
                      className={`${BTN_ICON} w-[24px] h-[24px] min-h-[24px] text-muted`}
                      onClick={() => setBrowserDrawerOpen(false)}
                      aria-label="关闭浏览器抽屉"
                      title="关闭浏览器抽屉"
                    >
                      <X size={13} strokeWidth={1.65} aria-hidden="true" />
                    </button>
                  </div>
                </div>
                {ready && (
                  <div className="flex items-center gap-1 px-2 py-1 border-b border-ds-hairline bg-chrome/60 overflow-x-auto flex-none">
                    <div
                      role="tablist"
                      aria-label="抽屉浏览器标签页"
                      className="flex items-center gap-1 min-w-0"
                    >
                      {browserTabs.map((tab) => {
                        const isCurrent = tab.id === activeBrowserTab?.id;
                        const tabLabel = tab.title || tab.url || "新标签页";
                        return (
                          <div
                            key={tab.id}
                            role="presentation"
                            className={`group inline-flex items-center max-w-[164px] shrink-0 rounded-xs transition-colors duration-[60ms] ${
                              isCurrent
                                ? "bg-paper text-strong font-medium shadow-xs"
                                : "bg-transparent text-muted hover:text-ink hover:bg-hover"
                            }`}
                          >
                            <button
                              type="button"
                              role="tab"
                              aria-selected={isCurrent}
                              onClick={() => onSelectBrowserTab?.(tab.id)}
                              className="flex-1 min-w-0 truncate pl-2 pr-1 py-0.5 text-xs text-inherit bg-transparent border-0 text-left cursor-[var(--control-cursor,default)]"
                              title={tab.title || tab.url}
                            >
                              {tabLabel}
                            </button>
                            <button
                              type="button"
                              className={`inline-flex items-center justify-center w-[18px] h-[18px] mr-0.5 rounded-xs border-0 bg-transparent text-muted hover:text-strong hover:bg-hover shrink-0 cursor-[var(--control-cursor,default)] transition-opacity duration-[60ms] ${
                                isCurrent
                                  ? "opacity-75 hover:opacity-100"
                                  : "opacity-0 group-hover:opacity-75 focus-visible:opacity-100 hover:opacity-100"
                              }`}
                              onClick={(event) => {
                                event.stopPropagation();
                                handleCloseDrawerTab(tab);
                              }}
                              aria-label={`关闭标签页 ${tabLabel}`}
                              title="关闭标签页"
                            >
                              <X size={10} strokeWidth={1.85} aria-hidden="true" />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                    <button
                      type="button"
                      className={`${BTN_ICON} w-[22px] h-[22px] min-h-[22px] text-muted shrink-0`}
                      onClick={handleNewDrawerTab}
                      aria-label="新建标签页"
                      title="新建标签页"
                    >
                      <Plus size={12} strokeWidth={1.75} aria-hidden="true" />
                    </button>
                  </div>
                )}
                <div className="relative flex-1 min-h-0 overflow-hidden">
                  {ready ? (
                    <>
                      <Suspense fallback={null}>
                        <RemoteView
                          ref={setDrawerRemoteRef}
                          visible={workspaceVisible && browserDrawerOpen && !settingsOpen && ready}
                          focused={
                            workspaceVisible &&
                            browserDrawerOpen &&
                            !settingsOpen &&
                            !showDrawerOfflineOverlay
                          }
                          keyboard={keyboard}
                          systemClipboard={systemClipboard}
                          zoom={drawerZoom}
                          tabId={activeBrowserTab?.id}
                          onStatus={onNotify}
                          onFallback={onFallbackClipboard}
                        />
                      </Suspense>
                      {showDrawerOfflineOverlay && (
                        <div
                          role="status"
                          className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-3.5 bg-paper/98 px-6 text-center"
                        >
                          <span className="inline-flex items-center justify-center w-10 h-10 rounded-xl border border-ds-card-border bg-chrome text-accent">
                            {setupProxy ? (
                              <WifiOff size={18} strokeWidth={1.65} aria-hidden="true" />
                            ) : (
                              <ShieldAlert size={18} strokeWidth={1.65} aria-hidden="true" />
                            )}
                          </span>
                          <p className="m-0 text-sm font-medium text-strong">
                            {setupProxy ? "离线模式" : "外网已关闭"}
                          </p>
                          <div className="flex flex-wrap items-center justify-center gap-2">
                            <button
                              type="button"
                              className={`${BTN_SM_PRIMARY} px-3`}
                              onClick={() => {
                                if (setupProxy) {
                                  (onConfigureProxy ?? onOpenSettings)();
                                } else {
                                  (onOpenSafety ?? onOpenSettings)();
                                }
                              }}
                            >
                              {setupProxy ? "去配置代理" : "查看网络检查"}
                            </button>
                            <button
                              type="button"
                              className={`${BTN_SM_BASE} px-3`}
                              onClick={() => setBypassOfflineUrl(currentDrawerUrl)}
                            >
                              查看浏览器画面
                            </button>
                          </div>
                        </div>
                      )}
                    </>
                  ) : (
                    <div className="h-full flex items-center justify-center text-xs text-muted px-4 text-center">
                      隔离环境安全浏览器尚未就绪。
                    </div>
                  )}
                </div>
              </m.aside>
            )}
          </AnimatePresence>
        )}
      </div>
    </div>
  );
}
