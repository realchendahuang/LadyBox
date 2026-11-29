import {
  ArrowLeft,
  ArrowRight,
  Globe2,
  Minus,
  Plus,
  RefreshCw,
  SlidersHorizontal,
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
import type { ClaudeAccountProfile } from "../../claude-accounts";
import { BTN_ICON } from "../../panel-ui";
import { useIdeStore } from "../../stores/ide";
import type { WorkspaceTab } from "../../stores/workspace";
import type { WorkbenchRemoteHandle } from "../../types/workbench";
import { projectName } from "../../workspace-state";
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
  ready: boolean;
  busy: boolean;
  keyboard?: "mac" | "native";
  systemClipboard?: boolean;
  accounts: readonly ClaudeAccountProfile[];
  browserTabs: readonly WorkspaceTab[];
  activeBrowserTabId?: string;
  browserBack?: boolean;
  browserForward?: boolean;
  remoteRef?: MutableRefObject<WorkbenchRemoteHandle | null>;
  onBrowserAction?: (path: string, body?: Record<string, unknown>) => unknown;
  onNavigateBrowser?: (tabId: string, address: string) => void;
  onSelectBrowserTab?: (tabId: string) => void;
  onOpenBrowserSettings?: () => void;
  onOpenProject: () => void;
  onManageAccounts: () => void;
  onOpenSettings: () => void;
  onNotify: (message: string) => void;
  onFallbackClipboard: (text: string, message: string) => void;
  onRegisterActions?: (actions: {
    newConversation: () => void;
    toggleLayoutMode: () => void;
  }) => void;
}

export function IdeWorkspaceView({
  ideStatus,
  selectedProject,
  sidebarCollapsed,
  settingsOpen,
  ready,
  busy,
  keyboard = "mac",
  systemClipboard = true,
  accounts,
  browserTabs,
  activeBrowserTabId,
  browserBack = false,
  browserForward = false,
  remoteRef,
  onBrowserAction,
  onNavigateBrowser,
  onSelectBrowserTab,
  onOpenBrowserSettings,
  onOpenProject,
  onManageAccounts,
  onOpenSettings,
  onNotify,
  onFallbackClipboard,
  onRegisterActions,
}: IdeWorkspaceViewProps) {
  const browserDrawerOpen = useIdeStore((state) => state.browserDrawerOpen);
  const setBrowserDrawerOpen = useIdeStore((state) => state.setBrowserDrawerOpen);
  const setWorkspaceMode = useIdeStore((state) => state.setWorkspaceMode);
  const [drawerZoom, setDrawerZoom] = useState(1);
  const [drawerAddress, setDrawerAddress] = useState("");

  const sessionsQuery = useIdeSessions(Boolean(ideStatus?.available));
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
    switchAccount,
    markPoolLoaded,
    ticketPending,
    ticketError,
    modePending,
  } = useIdeWorkspace({
    ideStatus,
    sessionsData,
    selectedProject,
    onNotify,
  });

  // Expose keyboard actions to App / useWorkbenchKeyboard cleanly.
  useEffect(() => {
    onRegisterActions?.({
      newConversation: () => void newConversation(),
      toggleLayoutMode: () => void toggleLayoutMode(),
    });
  }, [onRegisterActions, newConversation, toggleLayoutMode]);

  // Auto-open right-side isolated browser drawer when a guest link (e.g. OAuth login) opens a new tab.
  const knownBrowserTabsRef = useRef(new Set(browserTabs.map((t) => t.id)));
  useEffect(() => {
    for (const tab of browserTabs) {
      if (!knownBrowserTabsRef.current.has(tab.id)) {
        knownBrowserTabsRef.current.add(tab.id);
        setBrowserDrawerOpen(true);
      }
    }
    knownBrowserTabsRef.current = new Set(browserTabs.map((t) => t.id));
  }, [browserTabs, setBrowserDrawerOpen]);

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

  useEffect(() => {
    setDrawerAddress(activeBrowserTab?.url || "");
  }, [activeBrowserTab?.url]);

  const adjustDrawerZoom = (delta: number) => {
    setDrawerZoom((z) => Math.max(0.75, Math.min(1.5, Math.round((z + delta) * 100) / 100)));
  };

  const setDrawerRemoteRef = useCallback(
    (handle: RemoteViewHandle | null) => {
      if (remoteRef) {
        remoteRef.current = handle;
      }
    },
    [remoteRef],
  );

  return (
    <div className="ide-workspace-shell flex flex-1 min-w-0 min-h-0 overflow-hidden bg-sidebar">
      {!sidebarCollapsed && (
        <IdeSidebar
          projects={projects}
          activeProject={activeProject}
          activeSessionId={activeSessionId}
          ideStatus={ideStatus}
          accounts={accounts}
          sessionsLoading={sessionsQuery.isFetching}
          sessionsError={
            sessionsQuery.error ? sessionsQuery.error.message : sessionsData?.error || ""
          }
          busy={busy}
          onNewConversation={(proj) => void newConversation(proj)}
          onSelectProject={(proj) => void selectProject(proj)}
          onSelectSession={(proj, sessId) => void openSession(proj, sessId)}
          onRefreshSessions={() => void sessionsQuery.refetch()}
          onOpenProject={onOpenProject}
          onSwitchAccount={(id) => void switchAccount(id)}
          onManageAccounts={onManageAccounts}
          onSwitchToClassic={() => setWorkspaceMode("classic", true)}
          onOpenSettings={onOpenSettings}
        />
      )}

      <div
        className={`flex flex-1 min-w-0 min-h-0 gap-1 pt-0 pr-1.5 pb-1.5 ${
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
            layoutMode={layoutMode}
            modePending={modePending}
            onToggleLayoutMode={() => void toggleLayoutMode()}
            onReloadViewport={() => void selectProject(activeProject, true)}
            onSwitchToClassic={() => setWorkspaceMode("classic", true)}
            onOpenSettings={onOpenSettings}
          />

          <div className="flex flex-1 min-w-0 min-h-0 overflow-hidden">
            <IdeViewportPool
              pool={pool}
              activeProject={activeProject}
              ideRunning={Boolean(ideStatus?.running ?? true)}
              obscured={settingsOpen}
              ticketPending={ticketPending}
              ticketError={ticketError}
              onFrameLoaded={(proj) => markPoolLoaded(proj, true)}
              onRetry={() => void selectProject(activeProject, true)}
            />
          </div>
        </div>

        {browserDrawerOpen && (
          <aside
            className="ide-browser-drawer w-[480px] max-w-[50%] flex-none rounded-xl border border-ds-card-border flex flex-col bg-paper min-h-0 overflow-hidden"
            aria-label="安全隔离浏览器抽屉"
          >
            <div className="min-h-workbench-header h-workbench-header flex items-center justify-between gap-1.5 px-2.5 border-b border-ds-hairline bg-paper flex-none">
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
                className="flex-1 min-w-0 flex items-center gap-1.5 h-[26px] px-2 rounded-[7px] border border-[var(--claude-border-strong)] bg-input"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (activeBrowserTab?.id && drawerAddress.trim()) {
                    onNavigateBrowser?.(activeBrowserTab.id, drawerAddress.trim());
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
                  placeholder="输入网址或搜索…"
                  disabled={!ready}
                  spellCheck={false}
                />
              </form>
              <div className="flex items-center gap-0.5 flex-none">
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
                  className="px-1 h-[22px] text-[10px] tabular-nums text-muted hover:text-strong bg-transparent border-0 rounded cursor-pointer"
                  onClick={() => setDrawerZoom(1)}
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
                >
                  <X size={13} strokeWidth={1.65} aria-hidden="true" />
                </button>
              </div>
            </div>
            {browserTabs.length > 1 && (
              <div className="flex items-center gap-1 px-2 py-1 border-b border-ds-hairline bg-chrome/60 overflow-x-auto flex-none">
                {browserTabs.map((tab) => {
                  const isCurrent = tab.id === activeBrowserTab?.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => onSelectBrowserTab?.(tab.id)}
                      className={`max-w-[140px] truncate px-2 py-0.5 rounded text-[11px] border-0 cursor-pointer ${
                        isCurrent
                          ? "bg-paper text-strong font-medium shadow-xs"
                          : "bg-transparent text-muted hover:text-ink hover:bg-hover"
                      }`}
                      title={tab.title || tab.url}
                    >
                      {tab.title || tab.url || "新标签页"}
                    </button>
                  );
                })}
              </div>
            )}
            <div className="relative flex-1 min-h-0 overflow-hidden">
              {ready ? (
                <Suspense fallback={null}>
                  <RemoteView
                    ref={setDrawerRemoteRef}
                    visible={browserDrawerOpen && !settingsOpen && ready}
                    focused={browserDrawerOpen && !settingsOpen}
                    keyboard={keyboard}
                    systemClipboard={systemClipboard}
                    zoom={drawerZoom}
                    tabId={activeBrowserTab?.id}
                    onStatus={onNotify}
                    onFallback={onFallbackClipboard}
                  />
                </Suspense>
              ) : (
                <div className="h-full flex items-center justify-center text-xs text-muted px-4 text-center">
                  客机安全浏览器尚未就绪。
                </div>
              )}
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}
