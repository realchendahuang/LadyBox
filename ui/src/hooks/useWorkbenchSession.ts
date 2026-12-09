import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type MutableRefObject, useCallback, useEffect, useRef, useState } from "react";
import { apiClient, native, nativeAvailable, unwrapApi } from "../api";
import { type ControlWSState, useControlWebSocket } from "../api/control-ws";
import { queryKeys } from "../api/query-client";
import type { ReceiveCopyPayload } from "../remote-input";
import { type ClipboardSocketLike, shareClipboard } from "../shared-clipboard";
import {
  runtimeSocketURL,
  useClientContextStore,
  useIdeStore,
  useOverlayStore,
  useWorkbenchStore,
  useWorkspaceStore,
  type WorkspaceTab,
} from "../stores";
import type {
  ProxyState,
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

/**
 * Coordinates initial session handshake, Control WebSocket subscriptions,
 * TanStack Query cache hydration, and isolated browser tab synchronization.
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
  const setSelectedProject = useWorkbenchStore((state) => state.setSelectedProject);
  const setWindowVisible = useWorkbenchStore((state) => state.setWindowVisible);

  const browser = useWorkspaceStore((state) => state.browser);
  const setTabs = useWorkspaceStore((state) => state.setTabs);
  const setBrowser = useWorkspaceStore((state) => state.setBrowser);
  const setActive = useWorkspaceStore((state) => state.setActive);
  const notify = useOverlayStore((state) => state.notify);

  const [sessionReady, setSessionReady] = useState(false);

  const initializedRef = useRef(false);
  const browserIdsRef = useRef(new Set<string>());
  const launchAcknowledgedRef = useRef(false);
  const lastJobRef = useRef("");
  const wsConnectedOnceRef = useRef(false);
  const previousWindowVisibleRef = useRef(windowVisible);
  const startBaselineRef = useRef<{ vmRunning: boolean; jobId: string } | null>(null);
  const browserDismissedHolderRef = useRef(browserDismissedRef);
  browserDismissedHolderRef.current = browserDismissedRef;

  useEffect(() => {
    setWindowVisible(windowVisible);
    if (typeof document !== "undefined") {
      document.documentElement.dataset.windowVisible = String(windowVisible);
    }
  }, [windowVisible, setWindowVisible]);

  // 1. Bootstrap session token and initial settings on mount.
  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const token = globalThis.location?.hash?.slice(1) || "";
        if (token) {
          await unwrapApi(apiClient.POST("/api/session", { body: { token } }), "/session", "POST");
          history.replaceState(null, "", location.pathname);
        }
        await queryClient.fetchQuery({
          queryKey: queryKeys.settings(),
          queryFn: async ({ signal }) =>
            (await unwrapApi(
              apiClient.GET("/api/settings", { signal }),
              "/settings",
              "GET",
            )) as WorkbenchSettings,
          staleTime: 0,
        });
        window.dispatchEvent(new Event("cage-session-ready"));
        if (!live) return;
        setSessionReady(true);
        void queryClient
          .fetchQuery({
            queryKey: queryKeys.proxy(),
            queryFn: async ({ signal }) =>
              (await unwrapApi(
                apiClient.GET("/api/proxy", { signal }),
                "/proxy",
                "GET",
              )) as ProxyState,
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
    queryFn: async ({ signal }) =>
      (await unwrapApi(
        apiClient.GET("/api/settings", { signal }),
        "/settings",
        "GET",
      )) as WorkbenchSettings,
    staleTime: 30_000,
    retry: false,
  });

  const proxyQuery = useQuery<ProxyState | null>({
    queryKey: queryKeys.proxy(),
    enabled: sessionReady && !fatal,
    queryFn: async ({ signal }) => {
      try {
        return (await unwrapApi(
          apiClient.GET("/api/proxy", { signal }),
          "/proxy",
          "GET",
        )) as ProxyState;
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
        queryFn: async ({ signal }) =>
          (await unwrapApi(
            apiClient.GET("/api/settings", { signal }),
            "/settings",
            "GET",
          )) as WorkbenchSettings,
        staleTime: 0,
      }),
      queryClient.fetchQuery({
        queryKey: queryKeys.proxy(),
        queryFn: async ({ signal }) =>
          (await unwrapApi(apiClient.GET("/api/proxy", { signal }), "/proxy", "GET")) as ProxyState,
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
          void queryClient.invalidateQueries({ queryKey: queryKeys.browser.tabs() });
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

  // 3. Initial & fallback /status query (only polls if WS was connected and is reconnecting, and window is visible).
  const statusQuery = useQuery<WorkbenchStatus>({
    queryKey: queryKeys.status(),
    enabled: sessionReady && !fatal,
    queryFn: async ({ signal }) =>
      (await unwrapApi(
        apiClient.GET("/api/status", { signal }),
        "/status",
        "GET",
      )) as WorkbenchStatus,
    retry: false,
    staleTime: 0,
    refetchInterval: (query) => {
      if (!windowVisible) return false;
      if (wsState.status === "connected") return false;
      if (
        !wsConnectedOnceRef.current &&
        (wsState.status === "idle" || wsState.status === "connecting")
      ) {
        return false;
      }
      return query.state.data?.job?.running ? 1200 : 3000;
    },
  });

  useEffect(() => {
    if (statusQuery.error) {
      setConnectionError(getErrorMessage(statusQuery.error));
    } else if (statusQuery.data) {
      setConnectionError("");
    }
  }, [statusQuery.data, statusQuery.error, setConnectionError]);

  const serverStatus = statusQuery.data;

  // Clear optimistic startRequest when backend picks up matching job id, a new/stop job
  // supersedes it, or vm_running transitions without an active start job.
  useEffect(() => {
    if (!startRequest) {
      startBaselineRef.current = null;
      return;
    }
    if (!startBaselineRef.current) {
      startBaselineRef.current = {
        vmRunning: Boolean(serverStatus?.vm_running),
        jobId: serverStatus?.job?.id ?? "",
      };
    }
    if (!serverStatus) return;
    const baseline = startBaselineRef.current;
    const incomingJob = serverStatus.job;
    const matchedStartJob = Boolean(startRequest.id && incomingJob?.id === startRequest.id);
    const isNewJobSinceStart = Boolean(incomingJob?.id && incomingJob.id !== baseline.jobId);
    const supersededByOtherJob = Boolean(
      incomingJob?.id &&
        (!startRequest.id || incomingJob.id !== startRequest.id) &&
        (incomingJob.running || isNewJobSinceStart),
    );
    const vmChangedWithoutStart = Boolean(
      Boolean(serverStatus.vm_running) !== baseline.vmRunning &&
        !(incomingJob?.running && incomingJob.kind === "start"),
    );
    if (matchedStartJob || supersededByOtherJob || vmChangedWithoutStart) {
      startBaselineRef.current = null;
      setStartRequest(null);
    }
  }, [startRequest, serverStatus, setStartRequest]);

  // Handle job completion side effects (both HTTP and ControlWS delivered jobs).
  useEffect(() => {
    const job = serverStatus?.job;
    if (!job || job.running || !job.id || lastJobRef.current === job.id) return;
    lastJobRef.current = job.id;
    void (async () => {
      await refreshSettings();
      if (job.error) notify(job.error);
    })();
  }, [serverStatus?.job, refreshSettings, notify]);

  // Compose client-adjusted keyboard mode and optimistic start job.
  const settings = settingsQuery.data;
  const proxy = proxyQuery.data;
  const clientStatus: WorkbenchStatus | undefined = serverStatus
    ? {
        ...serverStatus,
        keyboard: (serverStatus.keyboard || "mac") as WorkbenchStatus["keyboard"],
      }
    : undefined;
  const serverHasActiveOtherJob = Boolean(
    clientStatus?.job?.running &&
      clientStatus.job.kind !== "start" &&
      (!startRequest?.id || clientStatus.job.id !== startRequest.id),
  );
  const status: WorkbenchStatus | undefined =
    clientStatus && startRequest && !serverHasActiveOtherJob
      ? {
          ...clientStatus,
          job: {
            running: true,
            kind: "start",
            message: "正在启动 LadyBox 环境…",
          },
        }
      : clientStatus;

  const connectionError = useWorkbenchStore((state) => state.connectionError);
  const storageRecovery = Boolean(status?.storage_recovery?.required);

  useEffect(() => {
    if (!status?.workspace) return;
    setSelectedProject(status.workspace);
  }, [status?.workspace, setSelectedProject]);

  useEffect(() => {
    if (storageRecovery) {
      setStartRequest(null);
    }
  }, [storageRecovery, setStartRequest]);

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

  // Clear stale browser tab snapshots whenever the VM stops or becomes unready so a
  // Stop -> Start cycle never rehydrates the first ready frame with pre-stop CDP tab IDs.
  const runtimeReady = Boolean(status?.vm_running && status?.ready);
  useEffect(() => {
    if (!status || runtimeReady) return;
    initializedRef.current = false;
    browserIdsRef.current = new Set();
    queryClient.removeQueries({ queryKey: queryKeys.browser.tabs() });
    setBrowser((previous) =>
      previous.tabs.length > 0 || previous.active || previous.split ? { tabs: [] } : previous,
    );
    setTabs((previous) => (previous.length > 0 ? [] : previous));
  }, [status, runtimeReady, queryClient, setBrowser, setTabs]);

  // 4. Initial /browser/tabs query when guest becomes ready; live snapshots stream over ControlWS.
  const browserTabsQuery = useQuery({
    queryKey: queryKeys.browser.tabs(),
    enabled: Boolean(runtimeReady && !status?.environment_update_required),
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
    queryFn: async ({ signal }) =>
      (await unwrapApi(
        apiClient.GET("/api/browser/tabs", { signal }),
        "/browser/tabs",
        "GET",
      )) as Partial<typeof browser>,
  });

  useEffect(() => {
    if (browserTabsQuery.error) {
      setBrowserError(getErrorMessage(browserTabsQuery.error));
    } else if (browserTabsQuery.data && runtimeReady) {
      setBrowserError("");
      const next = browserTabsQuery.data;
      setBrowser((previous) => ({ ...previous, ...next }));
    }
  }, [browserTabsQuery.data, browserTabsQuery.error, runtimeReady, setBrowser, setBrowserError]);

  // Synchronize isolated browser tabs into WorkspaceStore and reveal the browser drawer
  // whenever guest processes (such as Claude OAuth login) open a brand-new active browser tab.
  useEffect(() => {
    if (!runtimeReady) return;
    const browserTabs: WorkspaceTab[] = Array.isArray(browser.tabs)
      ? browser.tabs.filter((item) => item.kind !== "terminal")
      : [];
    if (!browserTabsQuery.isFetched && browserTabs.length === 0) {
      return;
    }
    if (
      !initializedRef.current &&
      (browserTabsQuery.data?.tabs?.length ?? 0) > 0 &&
      browserTabs.length === 0
    ) {
      return;
    }

    setTabs((previous) => {
      const map = new Map(browserTabs.map((item) => [item.id, item]));
      return [
        ...previous.filter((item) => map.has(item.id)).map((item) => map.get(item.id) ?? item),
        ...browserTabs.filter((item) => !previous.some((prev) => prev.id === item.id)),
      ];
    });

    const currentActive = useWorkspaceStore.getState().layout.active;
    const activeBrowserId = browser.active;
    const newActiveBrowserIntroduced =
      !browserDismissedHolderRef.current.current &&
      initializedRef.current &&
      Boolean(activeBrowserId) &&
      activeBrowserId !== currentActive &&
      !browserIdsRef.current.has(activeBrowserId || "");

    if (newActiveBrowserIntroduced) {
      useIdeStore.getState().setBrowserDrawerOpen(true);
    }

    if (
      !currentActive ||
      !browserTabs.some((item) => item.id === currentActive) ||
      newActiveBrowserIntroduced
    ) {
      setActive(activeBrowserId || browserTabs[0]?.id || "");
    }

    browserIdsRef.current = new Set(browserTabs.map((item) => item.id));
    initializedRef.current = true;
  }, [
    runtimeReady,
    browser,
    browserTabsQuery.isFetched,
    browserTabsQuery.data?.tabs?.length,
    setTabs,
    setActive,
  ]);

  // Refetch status immediately when window becomes visible again.
  const refetchStatus = statusQuery.refetch;
  const refetchBrowserTabs = browserTabsQuery.refetch;

  const refreshStatus = useCallback(async () => {
    await Promise.all([
      refetchStatus(),
      ...(status?.ready && !status?.environment_update_required ? [refetchBrowserTabs()] : []),
    ]);
  }, [refetchStatus, refetchBrowserTabs, status?.ready, status?.environment_update_required]);

  useEffect(() => {
    const wasVisible = previousWindowVisibleRef.current;
    previousWindowVisibleRef.current = windowVisible;
    if (!wasVisible && windowVisible && sessionReady && !fatal && wsState.status !== "connected") {
      void refetchStatus();
    }
  }, [windowVisible, sessionReady, fatal, wsState.status, refetchStatus]);

  // Clipboard synchronization bridge over /clipboard WebSocket.
  useEffect(() => {
    if (!status?.ready || !nativeAvailable()) return undefined;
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
  }, [status?.ready, connectionId, notify]);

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
