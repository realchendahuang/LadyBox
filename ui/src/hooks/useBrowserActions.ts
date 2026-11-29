import { type MutableRefObject, useCallback } from "react";
import { api, normalizeURL } from "../api";
import { isGuestLocalURL } from "../safety-state";
import {
  clientStorageKey,
  splitTab,
  useOverlayStore,
  useWorkbenchStore,
  useWorkspaceStore,
  type WorkspaceTab,
} from "../stores";
import type { BrowserActionResult, WorkbenchRemoteHandle } from "../types/workbench";

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface UseBrowserActionsOptions {
  defaultHomeUrl?: string;
  currentIncognito?: boolean;
  networkMode: string;
  browserActive?: string;
  tabs: WorkspaceTab[];
  activeRef: MutableRefObject<string>;
  lastBrowserTabRef: MutableRefObject<string>;
  browserDismissedRef: MutableRefObject<boolean>;
  remoteRef: MutableRefObject<WorkbenchRemoteHandle | null>;
}

/** Provides browser tab navigation, creation, split-preview, and tab-selection callbacks. */
export function useBrowserActions({
  defaultHomeUrl,
  currentIncognito,
  networkMode,
  browserActive,
  tabs,
  activeRef,
  lastBrowserTabRef,
  browserDismissedRef,
  remoteRef,
}: UseBrowserActionsOptions) {
  const setManagementPage = useWorkbenchStore((state) => state.setManagementPage);
  const setHome = useWorkbenchStore((state) => state.setHome);
  const setSelectedProject = useWorkbenchStore((state) => state.setSelectedProject);

  const setTabs = useWorkspaceStore((state) => state.setTabs);
  const setLayout = useWorkspaceStore((state) => state.setLayout);
  const setActive = useWorkspaceStore((state) => state.setActive);
  const setBrowser = useWorkspaceStore((state) => state.setBrowser);

  const notify = useOverlayStore((state) => state.notify);
  const setSafetyOpen = useOverlayStore((state) => state.setSafetyOpen);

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
      setManagementPage("");
      const currentTabs = useWorkspaceStore.getState().tabs;
      const tab = currentTabs.find((t) => t.id === id);
      if (tab && tab.kind !== "terminal") browserDismissedRef.current = false;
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
      setManagementPage,
      browserDismissedRef,
      setHome,
      setLayout,
      setActive,
      setSelectedProject,
      activeRef,
      setBrowser,
      remoteRef,
      notify,
    ],
  );

  const openBrowserPage = useCallback(
    async (
      url = defaultHomeUrl || "https://www.bing.com/",
      incognito = Boolean(currentIncognito),
    ) => {
      browserDismissedRef.current = false;
      const result = await action<BrowserActionResult>("/browser/new", { url, incognito });
      if (result?.id) {
        const resultId = result.id;
        setManagementPage("");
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
      defaultHomeUrl,
      currentIncognito,
      browserDismissedRef,
      action,
      setManagementPage,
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
      setManagementPage("");
      setHome(false);
      setTabs((previous) =>
        previous.some((tab) => tab.id === nextTab.id)
          ? previous.map((tab) => (tab.id === nextTab.id ? { ...tab, ...nextTab } : tab))
          : [...previous, nextTab],
      );
      setLayout({ active: nextTab.id });
    },
    [browserDismissedRef, setManagementPage, setHome, setTabs, setLayout],
  );

  const splitBrowserBesideTerminal = useCallback(
    (terminalTabId: string, result?: WorkspaceTab | BrowserActionResult | null) => {
      if (!result?.id) return;
      const nextTab: WorkspaceTab = {
        ...result,
        id: result.id,
        kind: result.kind || "web",
      };
      browserDismissedRef.current = false;
      setManagementPage("");
      setHome(false);
      const currentTabs = useWorkspaceStore.getState().tabs;
      const mergedTabs = currentTabs.some((tab) => tab.id === nextTab.id)
        ? currentTabs.map((tab) => (tab.id === nextTab.id ? { ...tab, ...nextTab } : tab))
        : [...currentTabs, nextTab];
      setTabs(mergedTabs);
      setLayout((previous) =>
        splitTab({ ...previous, active: terminalTabId }, mergedTabs, nextTab.id, "right"),
      );
    },
    [browserDismissedRef, setManagementPage, setHome, setTabs, setLayout],
  );

  const previewLocalURL = useCallback(
    async (terminalTabId: string, url: string) => {
      const normalized = url.replace(/\/+$/, "");
      const existing = useWorkspaceStore
        .getState()
        .tabs.find(
          (tab) =>
            tab.kind !== "terminal" &&
            !tab.incognito &&
            typeof tab.url === "string" &&
            tab.url.replace(/\/+$/, "") === normalized,
        );
      if (existing?.id) {
        await action("/browser/activate", { id: existing.id });
        splitBrowserBesideTerminal(terminalTabId, existing);
        return;
      }
      const result = await action<BrowserActionResult>("/browser/new", { url, incognito: false });
      if (result?.id) {
        splitBrowserBesideTerminal(terminalTabId, {
          ...result,
          kind: "web",
          url,
          incognito: false,
          title: url.replace(/^https?:\/\//, ""),
        });
      }
    },
    [action, splitBrowserBesideTerminal],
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
      tabs.find((t) => t.id === browserActive && t.kind !== "terminal") ||
      tabs.find((t) => t.kind !== "terminal");
    return tab ? select(tab.id) : newPage();
  }, [tabs, lastBrowserTabRef, browserActive, select, newPage]);

  const navigate = useCallback(
    async (id: string, address: string) => {
      try {
        const internal =
          /^(?:cage|ladybox):\/\/settings(?:#(general|appearance|privacy|extensions|about))?\/?$/.exec(
            address.trim(),
          );
        if (internal) {
          await openBrowserSettings(internal[1] || "general");
          return;
        }
        const url = normalizeURL(address);
        if (networkMode !== "open" && !isGuestLocalURL(url)) {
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
    [openBrowserSettings, networkMode, setSafetyOpen, notify, action, remoteRef],
  );

  return {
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
  };
}
