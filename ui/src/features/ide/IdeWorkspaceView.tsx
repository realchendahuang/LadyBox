import { Globe2, X } from "lucide-react";
import { lazy, Suspense, useEffect, useMemo, useRef } from "react";
import type { ClaudeAccountProfile } from "../../claude-accounts";
import { BTN_ICON } from "../../panel-ui";
import { useIdeStore } from "../../stores/ide";
import type { WorkspaceTab } from "../../stores/workspace";
import { projectName } from "../../workspace-state";
import type { LadyBoxMood } from "../box-status/boxStateMachine";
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
  healthy: boolean;
  runtimeLabel: string;
  boxMood?: LadyBoxMood;
  busy: boolean;
  keyboard?: "mac" | "native";
  systemClipboard?: boolean;
  accounts: readonly ClaudeAccountProfile[];
  browserTabs: readonly WorkspaceTab[];
  activeBrowserTabId?: string;
  onExpandSidebar: () => void;
  onCollapseSidebar: () => void;
  onOpenProject: () => void;
  onManageAccounts: () => void;
  onOpenBoxStatus?: () => void;
  onOpenSettings: () => void;
  onOpenSafety: () => void;
  onNotify: (message: string) => void;
  onFallbackClipboard: (text: string, message: string) => void;
  onRegisterActions?: (actions: {
    newConversation: () => void;
    toggleLayoutMode: () => void;
  }) => void;
  updateAction?: React.ReactNode;
}

export function IdeWorkspaceView({
  ideStatus,
  selectedProject,
  sidebarCollapsed,
  settingsOpen,
  ready,
  healthy,
  runtimeLabel,
  boxMood,
  busy,
  keyboard = "mac",
  systemClipboard = true,
  accounts,
  browserTabs,
  activeBrowserTabId,
  onExpandSidebar,
  onCollapseSidebar,
  onOpenProject,
  onManageAccounts,
  onOpenBoxStatus,
  onOpenSettings,
  onOpenSafety,
  onNotify,
  onFallbackClipboard,
  onRegisterActions,
  updateAction,
}: IdeWorkspaceViewProps) {
  const browserDrawerOpen = useIdeStore((state) => state.browserDrawerOpen);
  const setBrowserDrawerOpen = useIdeStore((state) => state.setBrowserDrawerOpen);
  const setWorkspaceMode = useIdeStore((state) => state.setWorkspaceMode);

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
          healthy={healthy}
          runtimeLabel={runtimeLabel}
          boxMood={boxMood}
          busy={busy}
          onNewConversation={(proj) => void newConversation(proj)}
          onSelectProject={(proj) => void selectProject(proj)}
          onSelectSession={(proj, sessId) => void openSession(proj, sessId)}
          onRefreshSessions={() => void sessionsQuery.refetch()}
          onOpenProject={onOpenProject}
          onSwitchAccount={(id) => void switchAccount(id)}
          onManageAccounts={onManageAccounts}
          onOpenBoxStatus={onOpenBoxStatus}
          onSwitchToClassic={() => setWorkspaceMode("classic", true)}
          onOpenSettings={onOpenSettings}
          onOpenSafety={onOpenSafety}
          onCollapse={onCollapseSidebar}
          updateAction={updateAction}
        />
      )}

      <div
        className={`flex flex-1 min-w-0 min-h-0 gap-1 pt-1.5 pr-1.5 pb-1.5 ${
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
            sidebarCollapsed={sidebarCollapsed}
            browserDrawerOpen={browserDrawerOpen}
            browserTabCount={browserTabs.length}
            onExpandSidebar={onExpandSidebar}
            onToggleBrowserDrawer={() => setBrowserDrawerOpen(!browserDrawerOpen)}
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
            className="ide-browser-drawer w-[460px] max-w-[48%] flex-none rounded-xl border border-ds-card-border flex flex-col bg-paper min-h-0 overflow-hidden"
            aria-label="安全隔离浏览器抽屉"
          >
            <div className="h-[42px] flex items-center justify-between gap-2 px-3 border-b border-ds-hairline bg-paper flex-none macos-titlebar-drag">
              <span className="flex items-center gap-1.5 text-xs font-medium text-strong truncate">
                <Globe2 size={13} className="text-muted flex-none" aria-hidden="true" />
                <span className="truncate">
                  {activeBrowserTab?.title || activeBrowserTab?.url || "隔离浏览器"}
                </span>
              </span>
              <button
                type="button"
                className={`${BTN_ICON} w-[24px] h-[24px] min-h-[24px] text-muted`}
                onClick={() => setBrowserDrawerOpen(false)}
                aria-label="关闭浏览器抽屉"
              >
                <X size={13} aria-hidden="true" />
              </button>
            </div>
            <div className="relative flex-1 min-h-0 overflow-hidden">
              {ready ? (
                <Suspense fallback={null}>
                  <RemoteView
                    visible={browserDrawerOpen && !settingsOpen && ready}
                    focused={browserDrawerOpen && !settingsOpen}
                    keyboard={keyboard}
                    systemClipboard={systemClipboard}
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
