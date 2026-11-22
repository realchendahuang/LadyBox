import { type MutableRefObject, useCallback } from "react";
import type { DownloadItem } from "../browser-downloads";
import { BrowserHeader, ExpandPane, ExpandSidebar, TerminalHeader } from "../pane-headers";
import {
  type PaneSide,
  type ProjectGroup,
  projectName,
  useOverlayStore,
  useWorkbenchStore,
  useWorkspaceStore,
  type WorkspaceMetadata,
  type WorkspaceTab,
} from "../stores";
import { TerminalMenu } from "../terminal-menu";
import type { LocalPreviewTarget } from "../terminal-url-probe";
import type { BrowserActionResult } from "../types/workbench";
import type { SplitDragController } from "../workspace-tabs";

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface UseWorkbenchHeadersOptions {
  workspace: string;
  groups: ProjectGroup[];
  metadata: WorkspaceMetadata;
  tabs: WorkspaceTab[];
  browserTabs: WorkspaceTab[];
  active: string;
  split: boolean;
  dualBrowser: boolean;
  leftId: string;
  rightId: string;
  busy: boolean;
  ready: boolean;
  browserTabLayout: "horizontal" | "vertical";
  splitDrag: SplitDragController;
  downloads: DownloadItem[];
  localPreviews: Record<string, LocalPreviewTarget>;
  terminalTriggerRef: MutableRefObject<HTMLButtonElement | null>;
  paneSide: (id?: string) => PaneSide | "";
  terminalAccountName: (tab: WorkspaceTab) => string;
  action: <T = unknown>(path: string, body?: Record<string, unknown>) => Promise<T | null>;
  select: (id: string, focusContent?: boolean) => Promise<void>;
  closeTab: (tab: WorkspaceTab, anchor?: HTMLElement | null) => Promise<void>;
  renameTab: (tab: WorkspaceTab) => void;
  pinTab: (id: string) => void;
  reorder: (from: string, to: string | null, scopeOrder?: readonly string[]) => void;
  newPage: () => Promise<BrowserActionResult | null>;
  navigate: (id: string, address: string) => Promise<void>;
  openBrowserPage: (url?: string, incognito?: boolean) => Promise<BrowserActionResult | null>;
  closeBrowser: () => Promise<void> | void;
  previewLocalURL: (terminalTabId: string, url: string) => Promise<void>;
  createTerminal: (path: string, kind: string, loginAccountId?: string) => Promise<void>;
}

/** Builds pane header, sidebar expand button, and terminal launcher menu renderers for the workbench. */
export function useWorkbenchHeaders({
  workspace,
  groups,
  metadata,
  browserTabs,
  active,
  split,
  dualBrowser,
  leftId,
  rightId,
  busy,
  ready,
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
  closeBrowser,
  previewLocalURL,
  createTerminal,
}: UseWorkbenchHeadersOptions) {
  const sidebarCollapsed = useWorkbenchStore((state) => state.sidebarCollapsed);
  const setHome = useWorkbenchStore((state) => state.setHome);
  const setSidebarCollapsed = useWorkbenchStore((state) => state.setSidebarCollapsed);

  const browser = useWorkspaceStore((state) => state.browser);
  const setLayout = useWorkspaceStore((state) => state.setLayout);
  const bumpBrowserSettingsRevision = useWorkspaceStore(
    (state) => state.bumpBrowserSettingsRevision,
  );

  const terminalChoice = useOverlayStore((state) => state.terminalChoice);
  const setTerminalChoice = useOverlayStore((state) => state.setTerminalChoice);
  const notify = useOverlayStore((state) => state.notify);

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
          previewURL={tab ? localPreviews[tab.id] : null}
          onPreviewURL={tab ? (url) => void previewLocalURL(tab.id, url) : undefined}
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
      localPreviews,
      previewLocalURL,
      split,
      groups,
      metadata,
      busy,
      setHome,
      sidebarButton,
      paneSide,
      expandButton,
      active,
      terminalTriggerRef,
      terminalMenuAt,
      closeTab,
    ],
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
        ready={ready}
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
        onReload={() =>
          tab.kind === "browser-settings"
            ? bumpBrowserSettingsRevision()
            : void action("/browser/reload", { id: tab.id })
        }
        onCloseBrowser={!dualBrowser || tab.id === rightId ? closeBrowser : undefined}
        downloads={downloads}
        onStatus={notify}
      />
    ),
    [
      paneTabs,
      metadata,
      browserTabLayout,
      ready,
      busy,
      active,
      split,
      splitDrag,
      sidebarButton,
      paneSide,
      expandButton,
      terminalTriggerRef,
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
      bumpBrowserSettingsRevision,
      dualBrowser,
      rightId,
      closeBrowser,
      downloads,
      notify,
    ],
  );

  return {
    collapseSidebar,
    sidebarButton,
    terminalMenuAt,
    renderTerminalHeader,
    renderBrowserHeader,
  };
}
