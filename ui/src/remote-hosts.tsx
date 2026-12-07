import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Computer, LoaderCircle } from "lucide-react";
import type { ReactNode } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, api, native, nativeAvailable } from "./api";
import { useControlWSConnected } from "./api/control-ws";
import { queryKeys } from "./api/query-client";
import {
  type ClientCandidate,
  type ClientConnection,
  type ClientContext,
  setClientContext,
} from "./client-context";
import logo from "./logo.png";
import { BTN_BASE, BTN_PRIMARY, ERROR_BANNER } from "./panel-ui";
import { useWorkbenchStore } from "./stores";
import { useWindowVisibility } from "./window-visibility";

interface LocalHostStatus {
  known: boolean;
  message?: string;
  running?: boolean;
  busy?: boolean;
  live_terminals?: number;
  service_running?: boolean;
  available?: boolean;
}

const identity = (context: ClientContext): string =>
  `${context.mode}:${context.connection_id || "disconnected"}`;

const unknownStatus = (): LocalHostStatus => ({ known: false, message: "本机状态待确认" });

function errorMessage(error: unknown, fallback = "操作失败"): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error || fallback);
}

function strField(record: ClientConnection | null | undefined, key: string): string {
  if (!record) return "";
  const value = record[key];
  return typeof value === "string" ? value : "";
}

export interface ClientRootProps {
  children: ReactNode;
}

export function ClientRoot({ children }: ClientRootProps) {
  const queryClient = useQueryClient();
  const windowVisible = useWindowVisibility();
  const [sessionReady, setSessionReady] = useState(false);
  const [context, setContext] = useState<ClientContext | null>(null);
  const [error, setError] = useState("");
  const currentIdentity = useRef<string | null>(null);
  const mounted = useRef(true);
  const serial = useRef(0);
  const wasVisibleRef = useRef(windowVisible);

  const lastContextJsonRef = useRef("");

  const fetchAndSyncContext = useCallback(async (): Promise<ClientContext> => {
    const query = ++serial.current;
    const value = await api<ClientContext>("/client/context");
    if (!mounted.current || query !== serial.current) return value;
    if (value.mode !== "none" && value.mode !== "local") {
      throw new Error("客户端未返回有效的工作环境，请更新 LadyBox。");
    }
    const next = identity(value);
    if (
      currentIdentity.current &&
      !currentIdentity.current.startsWith("none:") &&
      currentIdentity.current !== next
    ) {
      location.reload();
      return value;
    }
    currentIdentity.current = next;
    const serialized = JSON.stringify(value);
    if (serialized !== lastContextJsonRef.current) {
      lastContextJsonRef.current = serialized;
      setClientContext(value);
      setContext(value);
    }
    setError("");
    return value;
  }, []);

  const refresh = useCallback(
    () =>
      queryClient.fetchQuery({
        queryKey: queryKeys.client.context(),
        queryFn: fetchAndSyncContext,
        staleTime: 0,
      }),
    [queryClient, fetchAndSyncContext],
  );

  useEffect(() => {
    mounted.current = true;
    let active = true;
    (async () => {
      if (location.hash) {
        await api("/session", { token: location.hash.slice(1) });
        history.replaceState(null, "", location.pathname);
      }
      window.dispatchEvent(new Event("cage-session-ready"));
      if (active) setSessionReady(true);
    })().catch((caught) => {
      if (active) setError(errorMessage(caught));
    });
    return () => {
      active = false;
      mounted.current = false;
    };
  }, []);

  const wsConnected = useControlWSConnected();
  const connectionError = useWorkbenchStore((state) => state.connectionError);
  const hasConnectionError = Boolean(connectionError);

  const isLocalConnected = Boolean(
    context &&
      context.mode === "local" &&
      !context.candidate &&
      !error &&
      (!context.desktop_gateway || context.connection?.state === "connected"),
  );
  const isHealthyLocalConnected = isLocalConnected && wsConnected && !hasConnectionError;

  const prevWsConnectedRef = useRef(wsConnected);
  const prevConnectionErrorRef = useRef(hasConnectionError);

  useQuery({
    queryKey: queryKeys.client.context(),
    enabled: sessionReady,
    queryFn: async () => {
      try {
        return await fetchAndSyncContext();
      } catch (caught) {
        if (mounted.current) setError(errorMessage(caught));
        throw caught;
      }
    },
    refetchInterval: !windowVisible || isHealthyLocalConnected ? false : 4000,
    refetchIntervalInBackground: false,
    retry: false,
  });

  useEffect(() => {
    const wasWsConnected = prevWsConnectedRef.current;
    const hadConnectionError = prevConnectionErrorRef.current;
    prevWsConnectedRef.current = wsConnected;
    prevConnectionErrorRef.current = hasConnectionError;
    if (!sessionReady || !windowVisible || !context?.desktop_gateway) return;
    if ((wasWsConnected && !wsConnected) || (!hadConnectionError && hasConnectionError)) {
      void refresh().catch(() => {});
    }
  }, [
    sessionReady,
    windowVisible,
    context?.desktop_gateway,
    wsConnected,
    hasConnectionError,
    refresh,
  ]);

  useEffect(() => {
    const wasVisible = wasVisibleRef.current;
    wasVisibleRef.current = windowVisible;
    if (!wasVisible && windowVisible && sessionReady && !isHealthyLocalConnected) {
      void refresh().catch(() => {});
    }
  }, [windowVisible, sessionReady, isHealthyLocalConnected, refresh]);

  return (
    <div className="client-shell min-h-dvh h-dvh flex flex-col min-w-0 bg-[var(--tone-bg,var(--dh-bg))] text-[var(--tone-ink,var(--dh-ink))]">
      {error && (
        <div
          className={`${ERROR_BANNER} client-error flex items-center gap-2.5 justify-between m-2.5 [:root[data-macos-titlebar='inline']_&]:mt-11 text-sm`}
          role="alert"
        >
          {error}
          <button type="button" className={BTN_BASE} onClick={() => location.reload()}>
            重新连接
          </button>
        </div>
      )}
      {context ? (
        <LocalEnvironment context={context} refresh={refresh}>
          {children}
        </LocalEnvironment>
      ) : (
        !error && (
          <div className="client-loading flex-1 flex items-center justify-center gap-2.5 bg-[var(--tone-bg,var(--dh-bg))] text-[var(--tone-ink-muted,var(--dh-ink-muted))] text-base">
            <LoaderCircle className="spin" size={18} strokeWidth={1.5} aria-hidden="true" />
            正在连接 LadyBox…
          </div>
        )
      )}
    </div>
  );
}

interface LocalEnvironmentProps {
  context: ClientContext;
  refresh: () => Promise<ClientContext>;
  children: ReactNode;
}

function LocalEnvironment({ context, refresh, children }: LocalEnvironmentProps) {
  const windowVisible = useWindowVisibility();
  const gateway = Boolean(context.desktop_gateway);
  const local = context.mode === "local";
  const localLost = gateway && local && context.connection?.state !== "connected";
  const ready = local && !localLost;
  const candidate = gateway ? context.candidate : null;
  const awaitingLocal = !ready && gateway;
  const autoConnect = awaitingLocal && context.mode === "none";

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const runningAction = useRef(false);
  const serial = useRef(0);
  const shellPresent = useRef(true);
  const acknowledged = useRef(false);
  const attemptedAuto = useRef(false);

  const localStatusQuery = useQuery<LocalHostStatus>({
    queryKey: queryKeys.client.localStatus(),
    enabled: gateway && !ready,
    queryFn: async () => {
      try {
        return await api<LocalHostStatus>("/client/local-status");
      } catch {
        return unknownStatus();
      }
    },
    refetchInterval: () => (windowVisible ? 4500 : false),
    retry: false,
  });
  const localStatus = localStatusQuery.data ?? null;

  useEffect(() => {
    shellPresent.current = true;
    return () => {
      shellPresent.current = false;
      ++serial.current;
    };
  }, []);

  useEffect(() => {
    if (!ready && !autoConnect && !acknowledged.current && nativeAvailable()) {
      native<boolean>("workbenchReady")
        .then((ok) => {
          if (ok === true) acknowledged.current = true;
        })
        .catch(() => {});
    }
  }, [ready, autoConnect]);

  const actionMutation = useMutation({
    mutationFn: async (operation: () => Promise<void>) => {
      await operation();
    },
  });

  const cancel = async (pending = candidate) => {
    ++serial.current;
    if (!pending) return;
    try {
      await api("/client/cancel", {
        connection_id: context.connection_id || "",
        candidate_id: pending.id,
      });
    } catch (caught) {
      const isConflict = caught instanceof ApiError && caught.status === 409;
      if (!isConflict || (await refresh()).candidate?.id === pending.id) throw caught;
    }
    await refresh();
  };

  const connectLocal = async () => {
    if (runningAction.current) return;
    runningAction.current = true;
    setBusy(true);
    setError("");
    try {
      await actionMutation.mutateAsync(async () => {
        if (candidate) await cancel(candidate);
        const pending = await api<ClientCandidate>("/client/candidate", {
          connection_id: context.connection_id || "",
          mode: "local",
        });
        const request = ++serial.current;
        let progress: ClientCandidate | null | undefined = pending;
        while (shellPresent.current && serial.current === request && progress) {
          if (progress.connection?.state === "connected") {
            await api("/client/commit", {
              connection_id: context.connection_id || "",
              candidate_id: progress.id,
              local_action: "auto",
            });
            await refresh();
            return;
          }
          if (
            progress.connection?.state === "failed" ||
            progress.connection?.state === "disconnected"
          ) {
            await refresh();
            const reason = strField(progress.connection, "message");
            if (reason) setError(reason);
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 350));
          if (!shellPresent.current || request !== serial.current) return;
          const value = await refresh();
          if (value.connection_id !== context.connection_id || value.candidate?.id !== pending.id) {
            return;
          }
          progress = value.candidate;
        }
      });
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      runningAction.current = false;
      setBusy(false);
    }
  };

  const connectLocalRef = useRef(connectLocal);
  connectLocalRef.current = connectLocal;
  useEffect(() => {
    if (!autoConnect || attemptedAuto.current) return;
    attemptedAuto.current = true;
    void connectLocalRef.current();
  }, [autoConnect]);

  if (ready) {
    return <div className="client-workbench flex-1 min-h-0 flex">{children}</div>;
  }

  const candidateMessage = strField(candidate?.connection, "message");
  const connectionMessage = strField(context.connection, "message");
  const displayError =
    error ||
    (candidate?.connection?.state === "failed" ? candidateMessage : "") ||
    (localLost ? connectionMessage : "");
  const waitingForLocal =
    (busy || candidate?.connection?.state === "connecting") && !displayError && !localLost;

  if (waitingForLocal) {
    return (
      <div
        className="client-loading flex-1 flex items-center justify-center gap-2.5 bg-[var(--tone-bg,var(--dh-bg))] text-[var(--tone-ink-muted,var(--dh-ink-muted))] text-base"
        role="status"
      >
        <LoaderCircle className="spin" size={18} strokeWidth={1.5} aria-hidden="true" />
        正在打开 LadyBox 工作台…
      </div>
    );
  }

  return (
    <main className="environment-picker bg-[var(--tone-bg)] tn-prose-cjk flex-1 min-w-0 overflow-auto grid place-items-center py-6 px-5">
      <div className="tone-card dh-card border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] w-[min(100%,460px)] px-7 py-[26px] rounded-[var(--tone-radius-2xl,16px)]">
        <img className="environment-logo w-8 h-8 object-contain mb-3" src={logo} alt="" />
        <h1 className="text-[20px] font-semibold tracking-[-0.02em] mt-0 mb-1.5 text-[var(--tone-ink,var(--dh-ink))]">
          {localLost ? "重新连接本机工作台" : "本机工作台连接未完成"}
        </h1>
        {localStatus?.known && localStatus.available === false && !localStatus.service_running && (
          <p className="text-sm leading-normal mt-0 mb-3.5 text-[var(--tone-ink-muted,var(--dh-ink-muted))]">
            本机运行组件不可用。
          </p>
        )}
        {displayError && (
          <p className={ERROR_BANNER} role="alert">
            {displayError}
          </p>
        )}
        <div className="environment-actions flex items-center flex-wrap gap-2 mt-3">
          <button
            type="button"
            className={`${BTN_PRIMARY} inline-flex items-center justify-center gap-1.5`}
            disabled={
              busy ||
              (localStatus?.available === false &&
                localStatus?.known &&
                !localStatus.service_running)
            }
            onClick={() => void connectLocal()}
          >
            <Computer size={16} strokeWidth={1.5} aria-hidden="true" />
            重新连接本机
          </button>
        </div>
      </div>
    </main>
  );
}
