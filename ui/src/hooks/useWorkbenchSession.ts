import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type MutableRefObject, useCallback, useEffect, useRef, useState } from "react";
import { api, native, nativeAvailable } from "../api";
import { type ControlWSState, useControlWebSocket } from "../api/control-ws";
import { queryKeys } from "../api/query-client";
import { guestCapability } from "../guest-capabilities";
import type { ReceiveCopyPayload } from "../remote-input";
import { type ClipboardSocketLike, shareClipboard } from "../shared-clipboard";
import {
  clientKeyboard,
  clientStorageKey,
  readLocal,
  runtimeSocketURL,
  useClientContextStore,
  useOverlayStore,
  useWorkbenchStore,
  useWorkspaceStore,
  type WorkspaceTab,
} from "../stores";
import type {
  ProxyState,
  TerminalApiItem,
  WorkbenchRemoteHandle,
  WorkbenchSettings,
  WorkbenchStatus,
} from "../types/workbench";
import { useWindowVisibility } from "../window-visibility";

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface UseWorkbenchSessionOptions {
  remoteRef: MutableRefObject<WorkbenchRemoteHandle | null>;
  browserDismissedRef: MutableRefObject<boolean>;
}

export interface UseWorkbenchSessionResult {
  status: WorkbenchStatus | undefined;
  serverStatus: WorkbenchStatus | undefined;
  settings: WorkbenchSettings | undefined;
  proxy: ProxyState | null | undefined;
  wsState: ControlWSState;
  windowVisible: boolean;
  refreshSettings: () => Promise<void>;
  refreshStatus: () => Promise<void>;
}

function mapTerminalTab(item: TerminalApiItem): WorkspaceTab {
  return {
    ...item,
    id: `terminal:${item.id}`,
    sessionId: item.id,
    terminalKind: item.kind,
    kind: "terminal",
  };
}

/**
 * Coordinates initial session handshake, Control WebSocket subscriptions,
 * TanStack Query cache hydration, and Zustand workspace synchronization.
 */
export function useWorkbenchSession({
  remoteRef,
  browserDismissedRef,
}: UseWorkbenchSessionOptions): UseWorkbenchSessionResult {
  const queryClient = useQueryClient();
  const windowVisible = useWindowVisibility();
  const connectionId = useClientContextStore((state) => state.context.connection_id);

  const fatal = useWorkbenchStore((state) => state.fatal);
  const startRequest = useWorkbenchStore((state) => state.startRequest);
  const setFatal = useWorkbenchStore((state) => state.setFatal);
  const setConnectionError = useWorkbenchStore((state) => state.setConnectionError);
  const setBrowserError = useWorkbenchStore((state) => state.setBrowserError);
  const setStartRequest = useWorkbenchStore((state) => state.setStartRequest);
  const setGuestSystem = useWorkbenchStore((state) => state.setGuestSystem);
  const setDesktopOpen = useWorkbenchStore((state) => state.setDesktopOpen);
  const setHome = useWorkbenchStore((state) => state.setHome);
  const setSelectedProject = useWorkbenchStore((state) => state.setSelectedProject);
  const setWindowVisible = useWorkbenchStore((state) => state.setWindowVisible);

  const browser = useWorkspaceStore((state) => state.browser);
  const layout = useWorkspaceStore((state) => state.layout);
  const setTabs = useWorkspaceStore((state) => state.setTabs);
  const setBrowser = useWorkspaceStore((state) => state.setBrowser);
  const setLayout = useWorkspaceStore((state) => state.setLayout);
  const setActive = useWorkspaceStore((state) => state.setActive);
  const notify = useOverlayStore((state) => state.notify);

  const [sessionReady, setSessionReady] = useState(false);

  const initializedRef = useRef(false);
  const browserIdsRef = useRef(new Set<string>());
  const launchAcknowledgedRef = useRef(false);
  const lastJobRef = useRef("");
  const wsConnectedOnceRef = useRef(false);
  const previousWindowVisibleRef = useRef(windowVisible);
  const browserDismissedHolderRef = useRef(browserDismissedRef);
  browserDismissedHolderRef.current = browserDismissedRef;

  useEffect(() => {
    setWindowVisible(windowVisible);
  }, [windowVisible, setWindowVisible]);

  // 1. Bootstrap session token and initial settings on mount.
  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const token = globalThis.location?.hash?.slice(1) || "";
        if (token) {
          await api("/session", { token });
          history.replaceState(null, "", location.pathname);
        }
        await queryClient.fetchQuery({
          queryKey: queryKeys.settings(),
          queryFn: ({ signal }) =>
            api<WorkbenchSettings>("/settings", undefined, undefined, {}, { signal }),
          staleTime: 0,
        });
        window.dispatchEvent(new Event("cage-session-ready"));
        if (!live) return;
        setSessionReady(true);
        void queryClient
          .fetchQuery({
            queryKey: queryKeys.proxy(),
            queryFn: ({ signal }) =>
              api<ProxyState>("/proxy", undefined, undefined, {}, { signal }),
            staleTime: 0,
          })
          .catch(() => {
            if (live) queryClient.setQueryData(queryKeys.proxy(), null);
          });
      } catch (error) {
        if (live) setFatal(getErrorMessage(error));
      }
    })();
    return () => {
      live = false;
    };
  }, [queryClient, setFatal]);

  const settingsQuery = useQuery<WorkbenchSettings>({
    queryKey: queryKeys.settings(),
    enabled: sessionReady && !fatal,
    queryFn: ({ signal }) =>
      api<WorkbenchSettings>("/settings", undefined, undefined, {}, { signal }),
    staleTime: 30_000,
    retry: false,
  });

  const proxyQuery = useQuery<ProxyState | null>({
    queryKey: queryKeys.proxy(),
    enabled: sessionReady && !fatal,
    queryFn: async ({ signal }) => {
      try {
        return await api<ProxyState>("/proxy", undefined, undefined, {}, { signal });
      } catch {
        return null;
      }
    },
    staleTime: 30_000,
    retry: false,
  });

  const refreshSettings = useCallback(async () => {
    const results = await Promise.allSettled([
      queryClient.fetchQuery({
        queryKey: queryKeys.settings(),
        queryFn: ({ signal }) =>
          api<WorkbenchSettings>("/settings", undefined, undefined, {}, { signal }),
        staleTime: 0,
      }),
      queryClient.fetchQuery({
        queryKey: queryKeys.proxy(),
        queryFn: ({ signal }) => api<ProxyState>("/proxy", undefined, undefined, {}, { signal }),
        staleTime: 0,
      }),
    ]);
    if (results[0].status === "rejected") {
      notify(getErrorMessage(results[0].reason));
    }
    if (results[1].status === "rejected") {
      queryClient.setQueryData(queryKeys.proxy(), null);
    }
  }, [notify, queryClient]);

  // 2. Control WebSocket stream replaces EventSource(/browser/events) & status polling.
  const wsState = useControlWebSocket({
    enabled: sessionReady && !fatal,
    queryClient,
    callbacks: {
      onHello: (hello) => {
        if (hello.reset || hello.replay_truncated) {
          void queryClient.invalidateQueries({ queryKey: queryKeys.terminals.list() });
        }
      },
      onBrowserClipboard: (clipboard) => {
        if (clipboard && typeof clipboard === "object") {
          void remoteRef.current?.receiveCopy?.(clipboard as ReceiveCopyPayload);
        }
      },
    },
  });

  useEffect(() => {
    if (wsState.status === "connected") {
      wsConnectedOnceRef.current = true;
    }
  }, [wsState.status]);

  // 3. Initial & fallback /status query (only polls if WS was connected and is reconnecting).
  const cachedStatus = queryClient.getQueryData<WorkbenchStatus>(queryKeys.status());
  const statusQuery = useQuery<WorkbenchStatus>({
    queryKey: queryKeys.status(),
    enabled: sessionReady && !fatal,
    queryFn: ({ signal }) => api<WorkbenchStatus>("/status", undefined, undefined, {}, { signal }),
    retry: false,
    staleTime: 0,
    refetchInterval: () => {
      if (wsState.status === "connected" || !wsConnectedOnceRef.current) return false;
      return cachedStatus?.job?.running ? 1200 : windowVisible ? 3000 : 15000;
    },
  });

  useEffect(() => {
    if (statusQuery.data) {
      setConnectionError("");
    } else if (statusQuery.error) {
      setConnectionError(getErrorMessage(statusQuery.error));
    }
  }, [statusQuery.data, statusQuery.error, setConnectionError]);

  const serverStatus = statusQuery.data;

  // Clear optimistic startRequest when backend picks up matching job id.
  useEffect(() => {
    if (startRequest?.id && startRequest.id === serverStatus?.job?.id) {
      setStartRequest(null);
    }
  }, [startRequest?.id, serverStatus?.job?.id, setStartRequest]);

  // Handle job completion side effects (both HTTP and ControlWS delivered jobs).
  useEffect(() => {
    const job = serverStatus?.job;
    if (!job || job.running || !job.id || lastJobRef.current === job.id) return;
    lastJobRef.current = job.id;
    let live = true;
    void (async () => {
      await refreshSettings();
      if (job.kind === "guest-install" && !job.error) {
        try {
          const install = await api<{ activate?: boolean }>("/environment/guest-systems");
          if (live && install?.activate) {
            const currentChoice = useWorkbenchStore.getState().guestSystem;
            setGuestSystem({
              guest_system: currentChoice?.guest_system || "debian-13",
              ...currentChoice,
              activate: true,
            });
          }
        } catch {
          // Non-fatal; picker queries guest-systems independently when mounted.
        }
      }
      if (job.error) notify(job.error);
    })();
    return () => {
      live = false;
    };
  }, [serverStatus?.job, refreshSettings, notify, setGuestSystem]);

  // Compose client-adjusted keyboard mode and optimistic start job.
  const settings = settingsQuery.data;
  const proxy = proxyQuery.data;
  const clientStatus: WorkbenchStatus | undefined = serverStatus
    ? {
        ...serverStatus,
        keyboard: clientKeyboard(serverStatus.keyboard || "mac") as WorkbenchStatus["keyboard"],
      }
    : undefined;
  const status: WorkbenchStatus | undefined =
    clientStatus && startRequest
      ? {
          ...clientStatus,
          job: {
            running: true,
            kind: "start",
            message: "正在启动 Lady Box 环境…",
          },
        }
      : clientStatus;

  const connectionError = useWorkbenchStore((state) => state.connectionError);
  const storageRecovery = Boolean(status?.storage_recovery?.required);
  const browserAvailable = guestCapability(status, "browser");

  useEffect(() => {
    if (!status?.workspace) return;
    setSelectedProject(status.workspace);
  }, [status?.workspace, setSelectedProject]);

  useEffect(() => {
    if (storageRecovery) {
      setDesktopOpen(false);
      setHome(true);
      setStartRequest(null);
    }
  }, [storageRecovery, setDesktopOpen, setHome, setStartRequest]);

  useEffect(() => {
    if (!browserAvailable) setBrowserError("");
  }, [browserAvailable, setBrowserError]);

  // Acknowledge native launch readiness once startup state settles without error.
  useEffect(() => {
    if (
      !settings ||
      !status ||
      fatal ||
      connectionError ||
      launchAcknowledgedRef.current ||
      !nativeAvailable()
    ) {
      return undefined;
    }
    let live = true;
    native<boolean>("workbenchReady")
      .then((accepted) => {
        if (live && accepted === true) launchAcknowledgedRef.current = true;
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [settings, status, fatal, connectionError]);

  // 4. Initial /browser/tabs query when guest becomes ready; live snapshots stream over ControlWS.
  const browserTabsQuery = useQuery({
    queryKey: queryKeys.browser.tabs(),
    enabled: Boolean(status?.ready && browserAvailable && !status?.environment_update_required),
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
    queryFn: ({ signal }) =>
      api<typeof browser>("/browser/tabs", undefined, undefined, {}, { signal }),
  });

  useEffect(() => {
    if (browserTabsQuery.data) {
      setBrowserError("");
      const next = browserTabsQuery.data;
      setBrowser((previous) => ({ ...previous, ...next }));
    } else if (browserTabsQuery.error) {
      setBrowserError(
        status?.guest_system === "macos"
          ? "请在环境设置中同步 macOS 组件，并确认已登录客机图形账户。"
          : getErrorMessage(browserTabsQuery.error),
      );
    }
  }, [
    browserTabsQuery.data,
    browserTabsQuery.error,
    status?.guest_system,
    setBrowser,
    setBrowserError,
  ]);

  // 5. Terminals query (no dedicated ControlWS topic for shell exit / external terminal changes).
  const envKey =
    status?.environment_identity_directory ||
    status?.environment_directory ||
    status?.workspace ||
    "";
  const terminalsQuery = useQuery<TerminalApiItem[]>({
    queryKey: queryKeys.terminals.list(),
    enabled: Boolean(status?.ready),
    staleTime: 0,
    retry: false,
    refetchInterval: windowVisible ? 3000 : 15000,
    queryFn: async ({ signal }) => {
      const list = await api<TerminalApiItem[]>("/terminals", undefined, undefined, {}, { signal });
      const legacyMetadata =
        readLocal<Record<string, Record<string, { title?: string; pinned?: boolean }>>>(
          clientStorageKey("cage-tab-layout"),
          {},
        )[envKey] || {};
      for (const item of list) {
        const saved = legacyMetadata[`terminal:${item.id}`];
        if (
          !item.cli_session_id ||
          item.metadata_set ||
          !saved ||
          (!saved.title && !saved.pinned)
        ) {
          continue;
        }
        try {
          const updated = await api<TerminalApiItem>(`/terminals/${item.id}/metadata`, {
            ...(saved.title ? { title: saved.title } : {}),
            pinned: Boolean(saved.pinned),
          });
          Object.assign(item, {
            title: updated.title,
            custom_title: updated.custom_title,
            pinned: updated.pinned,
            metadata_set: true,
          });
        } catch {
          // Keep existing local label until host accepts it.
        }
      }
      return list;
    },
  });

  // Synchronize combined browser + terminal tabs into WorkspaceStore and reconcile active tab.
  useEffect(() => {
    if (!status?.ready) return;
    const activeBrowser = browserAvailable ? browser : { tabs: [] as WorkspaceTab[] };
    const browserTabs = Array.isArray(activeBrowser.tabs) ? activeBrowser.tabs : [];
    const terminalItems = terminalsQuery.data ?? [];
    if (!terminalsQuery.isFetched && terminalItems.length === 0 && browserTabs.length === 0) {
      return;
    }

    const allTabs: WorkspaceTab[] = [...browserTabs, ...terminalItems.map(mapTerminalTab)];

    setTabs((previous) => {
      const map = new Map(allTabs.map((item) => [item.id, item]));
      return [
        ...previous.filter((item) => map.has(item.id)).map((item) => map.get(item.id) ?? item),
        ...allTabs.filter((item) => !previous.some((prev) => prev.id === item.id)),
      ];
    });

    const currentLayout = useWorkspaceStore.getState().layout;
    const currentActive = currentLayout.active;
    const activeBrowserId = activeBrowser.active;
    const newActiveBrowserIntroduced =
      !browserDismissedHolderRef.current.current &&
      initializedRef.current &&
      Boolean(activeBrowserId) &&
      activeBrowserId !== currentActive &&
      !browserIdsRef.current.has(activeBrowserId || "");

    if (newActiveBrowserIntroduced) {
      setDesktopOpen(false);
      setHome(false);
    }

    if (
      !currentActive ||
      !allTabs.some((item) => item.id === currentActive) ||
      newActiveBrowserIntroduced
    ) {
      if (
        browserDismissedHolderRef.current.current &&
        !allTabs.some((item) => item.id === currentActive)
      ) {
        setHome(true);
      }
      if (!currentLayout.other || allTabs.some((item) => item.id === currentActive)) {
        setActive(activeBrowserId || allTabs[0]?.id || "");
      }
    }

    browserIdsRef.current = new Set(browserTabs.map((item) => item.id));
    initializedRef.current = true;
  }, [
    status?.ready,
    browserAvailable,
    browser,
    terminalsQuery.data,
    terminalsQuery.isFetched,
    setTabs,
    setDesktopOpen,
    setHome,
    setActive,
  ]);

  // Reconcile orphaned split pane when VM stops or either split tab disappears.
  const tabs = useWorkspaceStore((state) => state.tabs);
  useEffect(() => {
    if (!layout.other) return;
    const currentTab = tabs.find((tab) => tab.id === layout.active);
    const otherTab = tabs.find((tab) => tab.id === layout.other);
    if (!status?.vm_running || !otherTab || !currentTab) {
      const survivor = currentTab || otherTab;
      setLayout({ active: survivor?.id || "" });
      if (!currentTab && survivor && survivor.kind !== "terminal" && status?.ready) {
        api("/browser/activate", { id: survivor.id }).catch((error: unknown) =>
          notify(getErrorMessage(error)),
        );
      }
    }
  }, [layout, tabs, status?.vm_running, status?.ready, setLayout, notify]);

  // Refetch status & terminals immediately when window becomes visible again.
  const refreshStatus = useCallback(async () => {
    await Promise.all([
      statusQuery.refetch(),
      ...(status?.ready ? [terminalsQuery.refetch()] : []),
      ...(status?.ready && browserAvailable && !status?.environment_update_required
        ? [browserTabsQuery.refetch()]
        : []),
    ]);
  }, [
    statusQuery,
    terminalsQuery,
    browserTabsQuery,
    status?.ready,
    status?.environment_update_required,
    browserAvailable,
  ]);

  useEffect(() => {
    const wasVisible = previousWindowVisibleRef.current;
    previousWindowVisibleRef.current = windowVisible;
    if (!wasVisible && windowVisible && sessionReady && !fatal) {
      if (wsState.status !== "connected") {
        void statusQuery.refetch();
      }
      if (status?.ready) {
        void terminalsQuery.refetch();
      }
    }
  }, [
    windowVisible,
    sessionReady,
    fatal,
    wsState.status,
    status?.ready,
    statusQuery,
    terminalsQuery,
  ]);

  // Clipboard synchronization bridge over /clipboard WebSocket.
  const clipboardAvailable = guestCapability(status, "clipboard");
  useEffect(() => {
    if (!status?.ready || !clipboardAvailable || !nativeAvailable()) return undefined;
    const clipboard = shareClipboard({
      connect: () => {
        const ws = new WebSocket(
          runtimeSocketURL("/clipboard", {
            ...useClientContextStore.getState().context,
            connection_id: connectionId,
          }),
        );
        let onOpenHandler: ClipboardSocketLike["onopen"] = null;
        let onMessageHandler: ClipboardSocketLike["onmessage"] = null;
        let onCloseHandler: ClipboardSocketLike["onclose"] = null;
        let onErrorHandler: ClipboardSocketLike["onerror"] = null;
        const socket: ClipboardSocketLike = {
          get readyState() {
            return ws.readyState;
          },
          get onopen() {
            return onOpenHandler;
          },
          set onopen(handler: ClipboardSocketLike["onopen"]) {
            onOpenHandler = handler;
            ws.onopen = handler ? () => handler() : null;
          },
          get onmessage() {
            return onMessageHandler;
          },
          set onmessage(handler: ClipboardSocketLike["onmessage"]) {
            onMessageHandler = handler;
            ws.onmessage = handler
              ? (event: MessageEvent) => handler({ data: String(event.data) })
              : null;
          },
          get onclose() {
            return onCloseHandler;
          },
          set onclose(handler: ClipboardSocketLike["onclose"]) {
            onCloseHandler = handler;
            ws.onclose = handler ? () => handler() : null;
          },
          get onerror() {
            return onErrorHandler;
          },
          set onerror(handler: ClipboardSocketLike["onerror"]) {
            onErrorHandler = handler;
            ws.onerror = handler ? () => handler() : null;
          },
          send: (data: string) => ws.send(data),
          close: () => ws.close(),
        };
        return socket;
      },
      native,
      onStatus: notify,
      setActive: (active) => {
        window.cageSharedClipboardActive = active;
      },
    });
    window.cageSyncClipboard = () => clipboard.sync();
    return () => {
      clipboard.dispose();
      delete window.cageSyncClipboard;
    };
  }, [status?.ready, clipboardAvailable, connectionId, notify]);

  return {
    status,
    serverStatus,
    settings,
    proxy,
    wsState,
    windowVisible,
    refreshSettings,
    refreshStatus,
  };
}
