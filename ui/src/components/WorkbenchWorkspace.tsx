import { RefreshCw } from "lucide-react";
import { type CSSProperties, type MutableRefObject, type ReactNode, useCallback } from "react";
import { BrowserSettingsPage } from "../browser-settings";
import type { UploadRequestItem } from "../browser-uploads";
import { ClaudeAccountsPanel, type UseClaudeAccountsResult } from "../claude-accounts";
import { ClaudeDesktop } from "../claude-desktop";
import { MacOSAppWindow, type MacOSAppWindowHandle } from "../macos-claude-window";
import { AnimatePresence, MOTION_EASE, m, SPRING_SNAPPY } from "../motion";
import { BrowserTabRail } from "../pane-headers";
import { BTN_BASE, BTN_PRIMARY } from "../panel-ui";
import {
  type PaneSide,
  useOverlayStore,
  useWorkbenchStore,
  useWorkspaceStore,
  type WorkspaceMetadata,
  type WorkspaceTab,
} from "../stores";
import { TailscalePanel } from "../tailscale";
import type {
  TerminalControls,
  WorkbenchRemoteHandle,
  WorkbenchSettings,
  WorkbenchStatus,
} from "../types/workbench";
import { RemoteView, type RemoteViewHandle, TerminalView } from "../views";
import type { SplitDragController } from "../workspace-tabs";
import { WorkbenchWelcome, type WorkbenchWelcomeProps } from "./WorkbenchWelcome";

const WORKSPACE_SPLIT_STYLE_CLASSES = [
  "workspace flex-1 min-h-0 relative overflow-hidden bg-paper",
  "[&[hidden]]:hidden",
  "[&.workspace-split>.split-left]:right-[calc(100%-var(--split-left))]",
  "[&.workspace-split>.split-right]:left-[var(--split-left)]",
  "[&.workspace-split>.pane-lane.split-right]:border-l [&.workspace-split>.pane-lane.split-right]:border-line",
  "[&.workspace-split_.browser-header-cell[data-focused=true]_.browser-tab-bar]:shadow-[inset_0_-1.5px_var(--focus)]",
  "[&.workspace-split_.terminal-lane[data-focused=true]_.content-heading]:shadow-[inset_0_-1.5px_var(--focus)]",
  "[&.workspace-split_.content-heading]:px-1.5 [&.workspace-split_.content-heading]:gap-0.5",
  "[&.workspace-split_.content-breadcrumb>button]:max-w-[45%]",
].join(" ");

const VERTICAL_BROWSER_CLASSES = [
  "vertical-browser grid grid-cols-[min(184px,30%)_minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)]",
  "[&>.browser-tab-rail]:col-start-1 [&>.browser-tab-rail]:row-span-full",
  "[&>.browser-headers]:col-start-2 [&>.browser-headers]:row-start-1",
  "[&>.pane-body]:col-start-2 [&>.pane-body]:row-start-2",
  "[&_.browser-chrome>.navigation-row]:flex-wrap [&_.browser-chrome>.navigation-row]:h-auto [&_.browser-chrome>.navigation-row]:min-h-browser-nav",
].join(" ");

export interface WorkbenchWorkspaceProps {
  status: WorkbenchStatus;
  settings: WorkbenchSettings;
  tabs: WorkspaceTab[];
  browserTabs: WorkspaceTab[];
  panes: WorkspaceTab[];
  webPanes: WorkspaceTab[];
  liveBrowser?: WorkspaceTab;
  dualBrowser: boolean;
  split: boolean;
  splitReady: boolean;
  liveBrowserVisible: boolean;
  showHome: boolean;
  busy: boolean;
  storageRecovery: boolean;
  macGuest: boolean;
  workspace: string;
  metadata: WorkspaceMetadata;
  claudeProfiles: UseClaudeAccountsResult;
  workspaceBoxRef: MutableRefObject<HTMLElement | null>;
  remoteRef: MutableRefObject<WorkbenchRemoteHandle | null>;
  terminalControlsRef: MutableRefObject<Map<string, TerminalControls>>;
  splitDrag: SplitDragController;
  paneSide: (id?: string) => PaneSide | "";
  sidebarButton: (side?: PaneSide | "") => ReactNode;
  renderTerminalHeader: (tab: WorkspaceTab) => ReactNode;
  renderBrowserHeader: (tab: WorkspaceTab) => ReactNode;
  onExpandSidebar: () => void;
  onRefreshStatus: () => Promise<void>;
  onAction: (path: string, body?: Record<string, unknown>) => Promise<unknown>;
  onOpenBrowserPage: (url?: string, incognito?: boolean) => Promise<unknown>;
  onCreateTerminal: (path: string, kind: string, loginAccountId?: string) => Promise<void>;
  onSelectTab: (id: string, focusContent?: boolean) => Promise<void>;
  onCloseTab: (tab: WorkspaceTab) => Promise<void>;
  onRenameTab: (tab: WorkspaceTab) => void;
  onPinTab: (id: string) => void;
  onReorderTabs: (id: string, targetId: string | null, order?: readonly string[]) => void;
  onNewPage: () => Promise<unknown>;
  onOpenBrowserSettings: (section?: string) => Promise<void>;
  onOpenInternalPage: (mode: string, id?: string) => Promise<void>;
  onOpenSettingsPageResult: (result: { id?: string; url?: string }) => Promise<unknown>;
  onSaveSettings: (next: Partial<WorkbenchSettings>) => void;
  onShowBrowserResult: (result: {
    id: string;
    kind: string;
    login?: boolean;
    incognito?: boolean;
    title?: string;
  }) => void;
  onOpenSessionTerminal: (session: { id: string; running?: boolean }) => Promise<void>;
  onFocusHeader: (tab?: WorkspaceTab) => void;
  welcomeProps: WorkbenchWelcomeProps;
}

/**
 * Renders the main management views (Tailscale / Claude accounts) or split workspace panes
 * (macOS native windows, Claude Desktop, built-in browser/settings/editor, terminals, and home overview).
 */
export function WorkbenchWorkspace({
  status,
  settings,
  tabs,
  browserTabs,
  panes,
  webPanes,
  liveBrowser,
  dualBrowser,
  split,
  splitReady,
  liveBrowserVisible,
  showHome,
  busy,
  storageRecovery,
  macGuest,
  workspace,
  metadata,
  claudeProfiles,
  workspaceBoxRef,
  remoteRef,
  terminalControlsRef,
  splitDrag,
  paneSide,
  sidebarButton,
  renderTerminalHeader,
  renderBrowserHeader,
  onExpandSidebar,
  onRefreshStatus,
  onAction,
  onOpenBrowserPage,
  onCreateTerminal,
  onSelectTab,
  onCloseTab,
  onRenameTab,
  onPinTab,
  onReorderTabs,
  onNewPage,
  onOpenBrowserSettings,
  onOpenInternalPage,
  onOpenSettingsPageResult,
  onSaveSettings,
  onShowBrowserResult,
  onOpenSessionTerminal,
  onFocusHeader,
  welcomeProps,
}: WorkbenchWorkspaceProps) {
  const managementPage = useWorkbenchStore((state) => state.managementPage);
  const desktopOpen = useWorkbenchStore((state) => state.desktopOpen);
  const settingsOpen = useWorkbenchStore((state) => state.settingsOpen);
  const sidebarCollapsed = useWorkbenchStore((state) => state.sidebarCollapsed);
  const browserTabLayout = useWorkbenchStore((state) => state.browserTabLayout);
  const openSettings = useWorkbenchStore((state) => state.openSettings);
  const setTailnetLogin = useWorkbenchStore((state) => state.setTailnetLogin);
  const setBrowserTabLayout = useWorkbenchStore((state) => state.setBrowserTabLayout);

  const active = useWorkspaceStore((state) => state.layout.active);
  const browser = useWorkspaceStore((state) => state.browser);
  const browserSettingsRevision = useWorkspaceStore((state) => state.browserSettingsRevision);
  const dropSide = useWorkspaceStore((state) => state.dropSide);

  const confirm = useOverlayStore((state) => state.confirm);
  const notify = useOverlayStore((state) => state.notify);
  const setDetails = useOverlayStore((state) => state.setDetails);
  const openTransfer = useOverlayStore((state) => state.openTransfer);

  const terminalActive = !desktopOpen && panes.some((pane) => pane.kind === "terminal");
  const nativeSplitFraction = dualBrowser && browser.split?.fraction ? browser.split.fraction : 0.5;
  const uploadRequests = (
    status.ready && Array.isArray(browser.uploads) ? browser.uploads : []
  ) as UploadRequestItem[];

  const setMacRemoteRef = useCallback(
    (handle: MacOSAppWindowHandle | null) => {
      remoteRef.current = handle;
    },
    [remoteRef],
  );

  const setVncRemoteRef = useCallback(
    (handle: RemoteViewHandle | null) => {
      remoteRef.current = handle;
    },
    [remoteRef],
  );

  return (
    <>
      <AnimatePresence mode="wait" initial={false}>
        {managementPage && (
          <m.main
            key={managementPage}
            className="management-page flex-1 min-h-0 flex flex-col overflow-hidden bg-paper"
            aria-labelledby={`${managementPage}-title`}
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -5 }}
            transition={{ duration: 0.18, ease: MOTION_EASE }}
          >
            <header className="chrome management-header min-h-workbench-header flex items-center gap-2 px-[18px] border-b border-ds-hairline bg-paper relative z-[5] flex-none">
              {sidebarButton()}
              <h1
                id={`${managementPage}-title`}
                tabIndex={-1}
                className="m-0 text-md font-semibold text-strong focus:outline-none"
              >
                {managementPage === "tailscale" ? "Tailscale" : "Claude 账号管理"}
              </h1>
            </header>
            <div className="management-content flex flex-col flex-1 min-h-0 px-[18px] py-3.5 overflow-y-auto">
              {managementPage === "tailscale" ? (
                <TailscalePanel
                  status={status}
                  onOpenBrowser={async (url) => Boolean(await onOpenBrowserPage(url, false))}
                  onOpenLogin={async (value) => {
                    const tab = (await onOpenBrowserPage(value.auth_url, false)) as
                      | { id?: string }
                      | null
                      | undefined;
                    if (tab?.id) {
                      setTailnetLogin({ tabId: tab.id, returnID: value.return_id || "" });
                    }
                    return Boolean(tab?.id);
                  }}
                  onConfirm={confirm}
                  onInstall={async () => {
                    const nativeGuest = ["macos", "windows-11"].includes(status.guest_system || "");
                    if (
                      nativeGuest &&
                      !(await confirm({
                        title: "更新环境组件？",
                        body: "更新会重新连接浏览器和显示组件，请先保存工作。设备身份、公钥和个人数据保留。",
                        confirm: "更新组件",
                      }))
                    ) {
                      return;
                    }
                    await onAction(nativeGuest ? "/environment/update" : "/tailscale/install", {});
                  }}
                />
              ) : (
                <ClaudeAccountsPanel
                  store={claudeProfiles}
                  tabs={tabs}
                  onConfirm={confirm}
                  running={status.vm_running}
                  environmentBusy={busy || storageRecovery}
                  login={(id) => onCreateTerminal(workspace, "claude-login", id)}
                />
              )}
            </div>
          </m.main>
        )}
      </AnimatePresence>

      <main
        className={`${WORKSPACE_SPLIT_STYLE_CLASSES} ${split ? "workspace-split" : ""}`}
        ref={workspaceBoxRef}
        hidden={Boolean(managementPage)}
        style={{ "--split-left": `${100 * nativeSplitFraction}%` } as CSSProperties}
      >
        <AnimatePresence>
          {dropSide && (
            <m.div
              key="split-drop"
              aria-hidden="true"
              className={`split-drop split-${dropSide} absolute inset-0 z-10 grid place-items-center bg-[color-mix(in_srgb,var(--accent)_12%,transparent)] border-[1.5px] border-accent text-accent text-sm font-medium pointer-events-none ${
                dropSide === "left"
                  ? "right-[calc(100%-var(--split-left))]"
                  : "left-[var(--split-left)]"
              }`}
              initial={{ opacity: 0, scale: 0.96 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.96 }}
              transition={SPRING_SNAPPY}
            >
              {dropSide === "left" ? "放到左侧" : "放到右侧"}
            </m.div>
          )}
        </AnimatePresence>

        {!storageRecovery && desktopOpen && macGuest && (
          <MacOSAppWindow
            key="claude-desktop"
            uploads={uploadRequests}
            keyboard={status.keyboard}
            remoteRef={setMacRemoteRef}
            onStatus={notify}
            onFallback={(text: string, message: string) => openTransfer({ text, message })}
            visible={!settingsOpen && !managementPage}
            onConfirm={confirm}
            sidebarCollapsed={sidebarCollapsed}
            onExpand={onExpandSidebar}
          />
        )}

        {!storageRecovery && desktopOpen && !macGuest && (
          <ClaudeDesktop
            uploads={
              uploadRequests as Array<{ id: string; directory?: boolean; [k: string]: unknown }>
            }
            onProjectOpened={() => void onRefreshStatus()}
            status={status}
            visible={!settingsOpen && !managementPage}
            remoteRef={setVncRemoteRef}
            onStatus={notify}
            onFallback={(text: string, message: string) => openTransfer({ text, message })}
            onConfirm={confirm}
            onDetails={() => setDetails(true)}
            sidebarCollapsed={sidebarCollapsed}
            onExpand={onExpandSidebar}
          />
        )}

        {status.environment_update_required && !busy && (
          <div
            className="environment-update-banner absolute z-[8] top-2 inset-x-3 px-3 py-[7px] flex items-center gap-2.5 justify-between bg-paper border border-line rounded-md shadow-sm text-sm"
            role="status"
          >
            <span>
              {status.environment_update_error || "环境组件需要更新。请先保存编辑器中的文件。"}
            </span>
            <button type="button" className={BTN_BASE} onClick={() => openSettings("project")}>
              查看并更新
            </button>
          </div>
        )}

        {!storageRecovery && (status.vm_running || terminalActive) && (
          <>
            {macGuest && !desktopOpen && !showHome && webPanes[0] && (
              <section
                className={`pane-lane browser-lane split-${paneSide(webPanes[0].id)} absolute inset-0 flex flex-col min-w-0`}
              >
                {status.ready && (
                  <MacOSAppWindow
                    key="chrome"
                    browser
                    onOpenPage={onOpenBrowserPage}
                    visible={!settingsOpen}
                    uploads={uploadRequests}
                    keyboard={status.keyboard}
                    remoteRef={setMacRemoteRef}
                    onStatus={notify}
                    sidebarCollapsed={sidebarCollapsed}
                    onExpand={onExpandSidebar}
                    onFallback={(text: string, message: string) => openTransfer({ text, message })}
                  />
                )}
              </section>
            )}

            {!macGuest && !desktopOpen && !showHome && webPanes[0] && (
              <section
                className={`pane-lane browser-lane ${
                  browserTabLayout === "vertical" ? VERTICAL_BROWSER_CLASSES : ""
                } ${dualBrowser ? "" : `split-${paneSide(webPanes[0].id)}`} absolute inset-0 flex flex-col min-w-0`}
              >
                {browserTabLayout === "vertical" && (
                  <BrowserTabRail
                    tabs={browserTabs}
                    metadata={metadata}
                    active={liveBrowser?.id}
                    ready={status.ready}
                    busy={busy}
                    splitDrag={splitDrag}
                    sidebarButton={sidebarButton(paneSide(webPanes[0].id))}
                    onSelect={onSelectTab}
                    onClose={onCloseTab}
                    onRename={onRenameTab}
                    onPin={onPinTab}
                    onReorder={onReorderTabs}
                    onNew={onNewPage}
                  />
                )}
                <div className="browser-headers flex min-w-0 bg-chrome">
                  {webPanes.map((tab) => (
                    <div
                      key={paneSide(tab.id) || "single"}
                      className="browser-header-cell flex-1 min-w-0 first:has-[+.browser-header-cell]:flex-[0_0_var(--split-left)] [&+.browser-header-cell]:border-l [&+.browser-header-cell]:border-line"
                      data-focused={active === tab.id}
                      onPointerDownCapture={() => onFocusHeader(tab)}
                      onFocusCapture={() => onFocusHeader(tab)}
                    >
                      {renderBrowserHeader(tab)}
                    </div>
                  ))}
                </div>
                <div
                  className="pane-body relative flex-1 min-h-0 overflow-hidden"
                  onPointerDownCapture={() => {
                    if (!dualBrowser && liveBrowser?.id !== active) {
                      onFocusHeader(liveBrowser);
                    }
                  }}
                >
                  {status.ready && liveBrowser?.kind === "browser-settings" && (
                    <BrowserSettingsPage
                      key={`${liveBrowser.id}:${browserSettingsRevision}`}
                      tab={liveBrowser}
                      tabs={tabs}
                      currentHome={settings.browser_home_url}
                      layout={browserTabLayout}
                      onLayoutChange={(value) => setBrowserTabLayout(value)}
                      onSectionChange={onOpenBrowserSettings}
                      onSaved={(next) =>
                        onSaveSettings({ browser_home_url: next.browser_home_url })
                      }
                      onInternal={onOpenInternalPage}
                      onOpenPage={onOpenSettingsPageResult}
                      onConfirm={(options) => confirm(options).then((result) => Boolean(result))}
                    />
                  )}
                  {status.ready && (
                    <RemoteView
                      ref={setVncRemoteRef}
                      visible={Boolean(
                        liveBrowserVisible &&
                          !settingsOpen &&
                          liveBrowser?.kind !== "browser-settings",
                      )}
                      copyScope={webPanes.map((tab) => `${tab.id}:${tab.document || ""}`).join("|")}
                      focused={dualBrowser || liveBrowser?.id === active}
                      keyboard={status.keyboard}
                      guestPlatform={status.guest_system}
                      systemClipboard={browser.capabilities?.systemClipboard !== false}
                      tabId={liveBrowser?.id}
                      onStatus={notify}
                      onFallback={(text, message) => openTransfer({ text, message })}
                    />
                  )}
                  {!status.ready && (
                    <div className="view-overlay absolute inset-0 flex flex-col items-center justify-center bg-paper text-ink text-sm">
                      <RefreshCw />
                      <h3 className="text-md font-semibold mt-3 mb-1">浏览器连接暂时不可用</h3>
                      <button
                        type="button"
                        className={BTN_PRIMARY}
                        disabled={busy}
                        onClick={() => void welcomeProps.onStartEnvironment({})}
                      >
                        恢复浏览器
                      </button>
                    </div>
                  )}
                  {status.ready && !splitReady && (
                    <div className="view-overlay absolute inset-0 flex flex-col items-center justify-center bg-paper text-ink text-sm">
                      正在调整浏览器布局…
                    </div>
                  )}
                </div>
              </section>
            )}

            {tabs
              .filter((tab) => tab.kind === "terminal")
              .map((tab) => {
                const visible =
                  !desktopOpen && !showHome && panes.some((pane) => pane.id === tab.id);
                return (
                  <section
                    key={tab.id}
                    className={`pane-lane terminal-lane split-${paneSide(tab.id)} absolute inset-0 flex flex-col min-w-0 [&[hidden]]:hidden`}
                    data-focused={active === tab.id}
                    hidden={!visible}
                    onPointerDownCapture={() => onFocusHeader(tab)}
                    onFocusCapture={() => onFocusHeader(tab)}
                  >
                    {visible && renderTerminalHeader(tab)}
                    <div className="pane-body relative flex-1 min-h-0 overflow-hidden">
                      <TerminalView
                        session={{ ...tab, id: tab.sessionId || tab.id }}
                        onLoginTab={(loginTab) => {
                          const typed = loginTab as { id?: string } | null;
                          if (typed?.id) {
                            onShowBrowserResult({
                              id: typed.id,
                              kind: "web",
                              login: true,
                              incognito: true,
                              title: "账号授权",
                            });
                          }
                        }}
                        onControls={(control) => {
                          if (control) {
                            terminalControlsRef.current.set(tab.id, control);
                          } else {
                            terminalControlsRef.current.delete(tab.id);
                          }
                        }}
                        visible={visible && !settingsOpen && !managementPage}
                        focused={active === tab.id}
                        onStatus={notify}
                        onAccountChanged={(view) => {
                          if (
                            view?.desktop_terminal_id &&
                            view.desktop_terminal_id !== tab.sessionId &&
                            tab.cli_session_id
                          ) {
                            void onOpenSessionTerminal({ id: tab.cli_session_id });
                          }
                        }}
                      />
                    </div>
                  </section>
                );
              })}
          </>
        )}

        {showHome && <WorkbenchWelcome {...welcomeProps} />}
      </main>
    </>
  );
}
