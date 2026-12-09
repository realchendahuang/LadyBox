import { type MutableRefObject, useCallback } from "react";
import { api, normalizeURL } from "../api";
import { isGuestLocalURL } from "../safety-state";
import {
  useIdeStore,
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
  networkMode: string;
  setupProxy?: boolean;
  browserActive?: string;
  tabs: WorkspaceTab[];
  browserDismissedRef: MutableRefObject<boolean>;
  remoteRef: MutableRefObject<WorkbenchRemoteHandle | null>;
  onOpenSettingsSection?: (section: string) => void;
}

/** Provides isolated browser drawer navigation, tab creation, activation, and settings routing. */
export function useBrowserActions({
  defaultHomeUrl,
  networkMode,
  setupProxy = false,
  browserActive,
  tabs,
  browserDismissedRef,
  remoteRef,
  onOpenSettingsSection,
}: UseBrowserActionsOptions) {
  const setManagementPage = useWorkbenchStore((state) => state.setManagementPage);
  const openSettings = useWorkbenchStore((state) => state.openSettings);
  const setBrowserDrawerOpen = useIdeStore((state) => state.setBrowserDrawerOpen);

  const setTabs = useWorkspaceStore((state) => state.setTabs);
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
      browserDismissedRef.current = false;
      setManagementPage("");
      setBrowserDrawerOpen(true);
      setActive(id);
      try {
        await api("/browser/activate", { id });
        setBrowser((previous) => ({ ...previous, active: id }));
        if (focusContent) remoteRef.current?.focus();
      } catch (error) {
        notify(getErrorMessage(error));
      }
    },
    [
      browserDismissedRef,
      setManagementPage,
      setBrowserDrawerOpen,
      setActive,
      setBrowser,
      remoteRef,
      notify,
    ],
  );

  const openBrowserPage = useCallback(
    async (url = defaultHomeUrl || "https://www.bing.com/", incognito = false) => {
      browserDismissedRef.current = false;
      const result = await action<BrowserActionResult>("/browser/new", { url, incognito });
      if (result?.id) {
        const resultId = result.id;
        setManagementPage("");
        setBrowserDrawerOpen(true);
        setTabs((list) =>
          list.some((t) => t.id === resultId)
            ? list
            : [
                ...list,
                {
                  id: resultId,
                  incognito,
                  kind: "web",
                  url: result.url || url,
                  title: result.title || "新标签页",
                },
              ],
        );
        setBrowser((previous) => ({ ...previous, active: resultId }));
        setActive(resultId);
      }
      return result;
    },
    [
      defaultHomeUrl,
      browserDismissedRef,
      action,
      setManagementPage,
      setBrowserDrawerOpen,
      setTabs,
      setBrowser,
      setActive,
    ],
  );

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
      setBrowserDrawerOpen(true);
      setTabs((previous) =>
        previous.some((tab) => tab.id === nextTab.id)
          ? previous.map((tab) => (tab.id === nextTab.id ? { ...tab, ...nextTab } : tab))
          : [...previous, nextTab],
      );
      setBrowser((previous) => ({ ...previous, active: nextTab.id }));
      setActive(nextTab.id);
    },
    [browserDismissedRef, setManagementPage, setBrowserDrawerOpen, setTabs, setBrowser, setActive],
  );

  const openBrowserSettings = useCallback(
    (section = "general") => {
      onOpenSettingsSection?.(section);
      const intentMap: Record<string, string> = {
        privacy: "browser.privacy",
        extensions: "browser.extensions",
        appearance: "browser.tabLayout",
        about: "browser.about",
      };
      openSettings("browser", intentMap[section] || "");
    },
    [onOpenSettingsSection, openSettings],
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

  const openBrowser = useCallback(async () => {
    setManagementPage("");
    setBrowserDrawerOpen(true);
    const tab = tabs.find((t) => t.id === browserActive) || tabs[0];
    if (tab) {
      await select(tab.id);
      return;
    }
    await openBrowserPage(
      setupProxy || networkMode !== "open"
        ? "about:blank"
        : defaultHomeUrl || "https://www.bing.com/",
      false,
    );
  }, [
    setManagementPage,
    setBrowserDrawerOpen,
    tabs,
    browserActive,
    select,
    openBrowserPage,
    setupProxy,
    networkMode,
    defaultHomeUrl,
  ]);

  const navigate = useCallback(
    async (id: string, address: string) => {
      try {
        const internal =
          /^(?:ladybox|cage):\/\/settings(?:#(general|appearance|privacy|extensions|about))?\/?$/i.exec(
            address.trim(),
          );
        if (internal) {
          openBrowserSettings(internal[1] || "general");
          return;
        }
        const url = normalizeURL(address);
        if (networkMode !== "open" && !isGuestLocalURL(url)) {
          if (setupProxy) {
            const isClaudeHost = (() => {
              try {
                const host = new URL(url).hostname.toLowerCase();
                return host === "claude.ai" || host.endsWith(".claude.ai");
              } catch {
                return false;
              }
            })();
            notify(
              isClaudeHost
                ? "当前未配置代理，环境处于离线模式；前往「设置 → 网络与代理」配置节点后即可访问 claude.ai。"
                : "当前未配置代理，环境处于离线模式；前往「设置 → 网络与代理」配置节点后即可访问外部网站。",
            );
            return;
          }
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
    [openBrowserSettings, networkMode, setupProxy, setSafetyOpen, notify, action, remoteRef],
  );

  return {
    action,
    select,
    openBrowserPage,
    showBrowserResult,
    openBrowserSettings,
    openInternalPage,
    openSettingsPageResult,
    openBrowser,
    navigate,
  };
}
