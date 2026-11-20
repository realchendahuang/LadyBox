import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Check, Computer, LoaderCircle, Plus, Server, ShieldCheck } from "lucide-react";
import type { ReactNode } from "react";
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { ApiError, api, native, nativeAvailable } from "./api";
import { queryKeys } from "./api/query-client";
import {
  type ClientCandidate,
  type ClientConnection,
  type ClientContext,
  setClientContext,
} from "./client-context";
import logo from "./logo.png";
import { Modal } from "./modal";
import { AnimatedPill, AnimatedView, LayoutGroup, MOTION_EASE, m } from "./motion";
import { BTN_BASE, BTN_ICON, BTN_PRIMARY, ERROR_BANNER, INPUT_LG } from "./panel-ui";
import { HostForm, type RemoteHostConfig } from "./remote-host-form";

export interface SSHNavigationContextValue {
  expanded: boolean;
  open: () => void;
}

const Navigation = createContext<SSHNavigationContextValue | null>(null);

export const useSSHNavigation = (): SSHNavigationContextValue | null => useContext(Navigation);

interface LocalHostStatus {
  known: boolean;
  message?: string;
  running?: boolean;
  busy?: boolean;
  live_terminals?: number;
  service_running?: boolean;
  available?: boolean;
  controller_id?: string;
}

interface HostKeyDetails {
  algorithm?: string;
  fingerprint?: string;
}

interface PendingDecision {
  pending: ClientCandidate;
  status: LocalHostStatus;
}

interface DisconnectResponse {
  connection_id?: string;
}

interface ExtendedClientContext extends ClientContext {
  controller_id?: string;
}

const identity = (context: ClientContext): string =>
  `${context.mode}:${context.connection_id || "disconnected"}`;

const occupied = (status: LocalHostStatus | null | undefined): boolean =>
  Boolean(status?.running || status?.busy || status?.live_terminals);

const unknownStatus = (): LocalHostStatus => ({ known: false, message: "本机状态待确认" });

const recentKey = "cage-recent-environment";

function recent(): string {
  try {
    return localStorage.getItem(recentKey) || "";
  } catch {
    return "";
  }
}

function remember(value: string): void {
  try {
    localStorage.setItem(recentKey, value);
  } catch {
    /* Optional preference. */
  }
}

function localSummary(status: LocalHostStatus | null | undefined): string {
  if (!status?.known) return "本机状态待确认";
  if (status.busy) return "本机正在处理环境操作";
  if (status.live_terminals) return `本机有 ${status.live_terminals} 个活动终端`;
  if (status.running) return "本机环境正在运行";
  return status.service_running ? "本机控制服务已启动" : "本机环境已停止";
}

function errorMessage(error: unknown, fallback = "操作失败"): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error || fallback);
}

function formatHostKey(hostKey: unknown): HostKeyDetails | null {
  if (!hostKey || typeof hostKey !== "object") return null;
  const candidate = hostKey as Record<string, unknown>;
  return {
    algorithm: typeof candidate.algorithm === "string" ? candidate.algorithm : "",
    fingerprint: typeof candidate.fingerprint === "string" ? candidate.fingerprint : "",
  };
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
  const [sessionReady, setSessionReady] = useState(false);
  const [context, setContext] = useState<ClientContext | null>(null);
  const [error, setError] = useState("");
  const currentIdentity = useRef<string | null>(null);
  const mounted = useRef(true);
  const serial = useRef(0);

  const fetchAndSyncContext = useCallback(async (): Promise<ClientContext> => {
    const query = ++serial.current;
    const value = await api<ExtendedClientContext>("/client/context");
    if (!mounted.current || query !== serial.current) return value;
    if (!["none", "local", "remote"].includes(value.mode)) {
      throw new Error("客户端未返回有效的工作环境，请更新 Lady Box。");
    }
    const next = identity(value);
    if (currentIdentity.current && currentIdentity.current !== next) {
      // Destroy callbacks, local files in flight and input handlers from the previous generation.
      location.reload();
      return value;
    }
    currentIdentity.current = next;
    setClientContext(value);
    setContext(value);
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
    refetchInterval: 2000,
    refetchIntervalInBackground: true,
    retry: false,
  });

  return (
    <div className="client-shell h-screen flex flex-col min-w-0">
      {error && (
        <div
          className={`${ERROR_BANNER} client-error flex items-center gap-2.5 justify-between m-2.5 text-sm`}
          role="alert"
        >
          {error}
          <button type="button" className={BTN_BASE} onClick={() => location.reload()}>
            重新连接
          </button>
        </div>
      )}
      {context ? (
        <Environment context={context} refresh={refresh}>
          {children}
        </Environment>
      ) : (
        !error && (
          <div className="client-loading flex-1 flex items-center justify-center gap-2.5 text-muted text-base">
            <LoaderCircle className="spin" size={18} aria-hidden="true" />
            正在连接 Lady Box…
          </div>
        )
      )}
    </div>
  );
}

interface EnvironmentProps {
  context: ClientContext;
  refresh: () => Promise<ClientContext>;
  children: ReactNode;
}

function Environment({ context, refresh, children }: EnvironmentProps) {
  const queryClient = useQueryClient();
  const gateway = Boolean(context.desktop_gateway);
  const local = context.mode === "local" && !context.client_only;
  const remote = context.mode === "remote";
  const active = context.connection?.state === "connected" && remote;
  const localLost = gateway && local && context.connection?.state !== "connected";
  const ready = (local && !localLost) || active;

  const [expanded, setExpanded] = useState(false);
  const [selected, setSelected] = useState(() => context.host_id || recent());
  const [form, setForm] = useState<{ host: RemoteHostConfig | null } | null>(null);
  const [remove, setRemove] = useState<RemoteHostConfig | null>(null);
  const [stop, setStop] = useState<LocalHostStatus | null>(null);
  const [decision, setDecision] = useState<PendingDecision | null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [password, setPassword] = useState("");

  const runningAction = useRef(false);
  const serial = useRef(0);
  const secretForTrust = useRef<{ id: string; secret: string } | null>(null);
  const shellPresent = useRef(true);
  const acknowledged = useRef(false);

  const awaitingTarget = !ready && gateway && !context.client_only && context.mode === "none";
  const [stayInSSH, setStayInSSH] = useState(() => {
    try {
      return sessionStorage.getItem("cage-disconnected-generation") === context.connection_id;
    } catch {
      return false;
    }
  });
  const defaultLocal = awaitingTarget && !stayInSSH && context.candidate?.mode !== "remote";
  const showHosts = expanded || (!ready && !defaultLocal);
  const candidate = gateway ? context.candidate : null;
  const verifying = candidate?.connection?.state === "connecting";
  const connection = candidate?.connection || (!gateway ? context.connection : null);

  const hostsQuery = useQuery<RemoteHostConfig[]>({
    queryKey: queryKeys.client.hosts(),
    queryFn: async () => {
      const response = await api<{ hosts?: RemoteHostConfig[] }>("/client/hosts");
      return response.hosts || [];
    },
  });
  const hosts = hostsQuery.data ?? [];

  useEffect(() => {
    if (hostsQuery.error) {
      setError(errorMessage(hostsQuery.error));
    }
  }, [hostsQuery.error]);

  useEffect(() => {
    if (!hosts.length) return;
    setSelected((id) => (hosts.some((item) => item.id === id) ? id : hosts[0]?.id || ""));
  }, [hosts]);

  const load = useCallback(async () => {
    const fetched = await queryClient.fetchQuery<RemoteHostConfig[]>({
      queryKey: queryKeys.client.hosts(),
      queryFn: async () => {
        const response = await api<{ hosts?: RemoteHostConfig[] }>("/client/hosts");
        return response.hosts || [];
      },
      staleTime: 0,
    });
    setSelected((id) => (fetched.some((item) => item.id === id) ? id : fetched[0]?.id || ""));
    return fetched;
  }, [queryClient]);

  const shouldPollLocal = gateway && (!local || showHosts || Boolean(decision));

  const localStatusQuery = useQuery<LocalHostStatus>({
    queryKey: queryKeys.client.localStatus(),
    enabled: shouldPollLocal,
    queryFn: async () => {
      try {
        return await api<LocalHostStatus>("/client/local-status");
      } catch {
        return unknownStatus();
      }
    },
    refetchInterval: () =>
      typeof document !== "undefined" && document.visibilityState === "hidden" ? false : 4500,
    retry: false,
  });
  const localStatus = localStatusQuery.data ?? null;

  const readLocal = useCallback(async (): Promise<LocalHostStatus> => {
    return queryClient.fetchQuery<LocalHostStatus>({
      queryKey: queryKeys.client.localStatus(),
      queryFn: async () => {
        try {
          return await api<LocalHostStatus>("/client/local-status");
        } catch {
          return unknownStatus();
        }
      },
      staleTime: 0,
    });
  }, [queryClient]);

  useEffect(() => {
    shellPresent.current = true;
    return () => {
      shellPresent.current = false;
      ++serial.current;
    };
  }, []);

  useEffect(() => {
    if (!ready && !defaultLocal && !acknowledged.current && nativeAvailable()) {
      native<boolean>("workbenchReady")
        .then((ok) => {
          if (ok === true) acknowledged.current = true;
        })
        .catch(() => {});
    }
  }, [ready, defaultLocal]);

  const host = hosts.find((item) => item.id === selected);
  const hostConnected = Boolean(active && host?.id === context.host_id);
  const connectionHostID = connection?.host_id || candidate?.host_id;
  const pinnedFailure = Boolean(
    connectionHostID === selected &&
      connection?.host_key &&
      ["host_key_unknown", "host_key_changed"].includes(connection.error_code || ""),
  );
  const hostKeyDetails = pinnedFailure ? formatHostKey(connection?.host_key) : null;
  const needsDeploy =
    connectionHostID === selected && connection?.error_code === "deployment_required";
  const phase = connection?.phase || "";
  const connectingLabel = phase.startsWith("cloud_upload_")
    ? `正在上传部署包 ${phase.slice("cloud_upload_".length)}%`
    : {
        cloud_install: "正在安装云端环境…",
        cloud_detect: "正在检测服务器…",
        cloud_start: "正在启动服务…",
      }[phase] || "正在验证…";
  const hostName = remote ? context.name || "远程主机" : local ? "本机环境" : "选择工作环境";
  const route = () => ({ connection_id: context.connection_id || "" });

  const actionMutation = useMutation({
    mutationFn: async (operation: () => Promise<void>) => {
      await operation();
    },
  });

  const act = async (name: string, operation: () => Promise<void>) => {
    if (runningAction.current) return;
    runningAction.current = true;
    setBusy(name);
    setError("");
    try {
      await actionMutation.mutateAsync(operation);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      runningAction.current = false;
      setBusy("");
    }
  };

  const closeSidebar = () => {
    secretForTrust.current = null;
    setExpanded(false);
    setPassword("");
    setError("");
  };

  const openSidebar = () => {
    setExpanded(true);
    setError("");
  };

  const cancel = async (pending = candidate) => {
    ++serial.current;
    if (pending) {
      try {
        await api("/client/cancel", { ...route(), candidate_id: pending.id });
      } catch (caught) {
        // Another window may already have cancelled this candidate. Never
        // dismiss a newer one, and keep retry available for a real failure.
        const isConflict = caught instanceof ApiError && caught.status === 409;
        if (!isConflict || (await refresh()).candidate?.id === pending.id) throw caught;
      }
    }
    secretForTrust.current = null;
    setDecision(null);
    setPassword("");
    await refresh();
  };

  async function commit(
    pending: ClientCandidate,
    localAction: "auto" | "keep" | "stop",
    status?: LocalHostStatus,
  ) {
    try {
      await api("/client/commit", {
        ...route(),
        candidate_id: pending.id,
        local_action: localAction,
        ...(localAction === "stop" ? { local_controller_id: status?.controller_id } : {}),
      });
    } catch (caught) {
      const isConflict = caught instanceof ApiError && caught.status === 409;
      if (localAction === "auto" && isConflict && pending.mode === "remote") {
        const result = await readLocal();
        if (occupied(result) || !result.known) {
          setDecision({ pending, status: result });
          return;
        }
      }
      if (localAction === "stop") {
        const actual = await readLocal();
        if (actual.known && !actual.service_running && !occupied(actual)) {
          setDecision(null);
          throw new Error("本机环境已停止。目标连接未完成，请重新连接 SSH 主机。");
        }
      }
      throw caught;
    }
    remember(
      pending.mode === "local"
        ? "local"
        : pending.connection?.host_id || pending.host_id || selected,
    );
    setDecision(null);
    setPassword("");
    await refresh();
  }

  async function verified(pending: ClientCandidate) {
    if (pending.mode === "remote") {
      const status = await readLocal();
      if (!status.known || occupied(status)) {
        setDecision({ pending, status });
        return;
      }
    }
    await commit(pending, "auto");
  }

  // Advance only the candidate this window requested. An interrupted window can
  // explicitly resume a verified candidate without applying another window's choice.
  async function requestTarget(
    mode: "local" | "remote",
    item: RemoteHostConfig | null = null,
    secret = "",
    cancelled = false,
    deploy = false,
  ) {
    setPassword("");
    if (!gateway) {
      const old = context.connection;
      const oldConnectionId = strField(old, "connection_id");
      if (mode === "local") {
        await api("/client/local", { connection_id: oldConnectionId });
      } else {
        if (oldConnectionId) {
          await api("/client/disconnect", { connection_id: oldConnectionId });
        }
        await api("/client/connect", { host_id: item?.id, passphrase: secret, deploy });
      }
      await refresh();
      return;
    }
    if (candidate && !cancelled) await cancel(candidate);
    secretForTrust.current = null;
    const pending = await api<ClientCandidate>("/client/candidate", {
      ...route(),
      mode,
      ...(item ? { host_id: item.id, passphrase: secret, deploy } : {}),
    });
    const request = ++serial.current;

    let progress: ClientCandidate | null | undefined = pending;
    while (shellPresent.current && serial.current === request && progress) {
      if (progress.connection?.state === "connected") {
        await verified(progress);
        return;
      }
      if (
        progress.connection?.state === "failed" ||
        progress.connection?.state === "disconnected"
      ) {
        if (
          item?.id &&
          secret &&
          (progress.connection?.host_key ||
            progress.connection?.error_code === "deployment_required")
        ) {
          secretForTrust.current = { id: item.id, secret };
        }
        await refresh();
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
  }

  const trust = async () => {
    const saved = hosts.find((candidateHost) => candidateHost.id === connectionHostID);
    if (!saved || !connection?.host_key) {
      throw new Error("主机配置已变化，请重新连接。");
    }
    const trustedSecret = secretForTrust.current;
    const secret =
      password || (trustedSecret && trustedSecret.id === saved.id ? trustedSecret.secret : "");
    if (candidate) await cancel(candidate);
    await api(`/client/hosts/${saved.id}`, { ...saved, host_key: connection.host_key }, "PUT");
    await load();
    setSelected(saved.id || "");
    await requestTarget("remote", saved, secret, true);
  };

  const disconnect = async () => {
    const next = await api<DisconnectResponse>(
      "/client/disconnect",
      gateway ? route() : { connection_id: strField(context.connection, "connection_id") },
    );
    remember(context.host_id || selected);
    setPassword("");
    setExpanded(true);
    if (gateway) {
      try {
        if (next.connection_id) {
          sessionStorage.setItem("cage-disconnected-generation", next.connection_id);
        }
      } catch {
        /* Storage is optional. */
      }
      setStayInSSH(true);
    }
    await refresh();
  };

  const choose = (item: RemoteHostConfig) => {
    secretForTrust.current = null;
    setSelected(item.id || "");
    setPassword("");
    setError("");
    openSidebar();
  };

  // Enter the ordinary local workbench on a fresh desktop launch.
  // Connecting this control service never invokes /start (the VM stays manual).
  const attemptedDefault = useRef(false);
  const latestActRef = useRef({ act, requestTarget });
  latestActRef.current = { act, requestTarget };
  useEffect(() => {
    if (!defaultLocal || attemptedDefault.current) return;
    attemptedDefault.current = true;
    void latestActRef.current.act("local", () => latestActRef.current.requestTarget("local"));
  }, [defaultLocal]);

  const localButton = (label: string) => (
    <button
      type="button"
      className={`${BTN_BASE} inline-flex items-center justify-center gap-1.5`}
      disabled={
        Boolean(busy) ||
        (localStatus?.available === false && localStatus?.known && !localStatus.service_running)
      }
      onClick={() => act("local", () => requestTarget("local"))}
    >
      <Computer size={16} aria-hidden="true" />
      {label}
    </button>
  );

  const modalOpen = Boolean(form || remove || stop || decision);
  const decisionBusy = busy === "commit" || busy === "cancel";
  const cancelDecision = () => {
    if (!decision) return Promise.resolve();
    return act("cancel", () => cancel(decision.pending));
  };
  const access: SSHNavigationContextValue = { expanded: showHosts, open: openSidebar };
  const showBackground =
    gateway &&
    !local &&
    localStatus &&
    (!localStatus.known || occupied(localStatus) || localStatus.service_running);

  const connectionMessage = strField(connection, "message");
  const candidateConnectionMessage = strField(candidate?.connection, "message");

  return (
    <Navigation.Provider value={access}>
      {!local && !defaultLocal && (
        <header className="client-toolbar flex-none flex items-center gap-2 min-h-[30px] px-3.5 py-1 bg-sidebar border-b border-ds-hairline text-sm max-[640px]:px-2.5">
          {local ? (
            <Computer size={16} aria-hidden="true" />
          ) : remote ? (
            <Server size={16} aria-hidden="true" />
          ) : (
            <img className="brand-logo h-4 w-4 object-contain" src={logo} alt="" />
          )}
          <strong className="truncate text-strong">{ready ? hostName : "LadyBox"}</strong>
          {ready && remote && (
            <span className="client-toolbar-hint text-muted text-xs">SSH · 云端</span>
          )}
          {ready && !showHosts && (
            <button
              type="button"
              className={`${BTN_BASE} ssh-fallback ml-auto min-h-6 px-2 py-0.5 text-xs [.client-shell:has(.ssh-navigation)_&]:hidden`}
              onClick={openSidebar}
            >
              <Server size={15} aria-hidden="true" />
              SSH 主机
            </button>
          )}
        </header>
      )}
      {showBackground && localStatus && (
        <div
          className="local-background flex-none flex items-center gap-2 min-h-8 px-3.5 py-1 bg-selected border-b border-ds-hairline text-sm max-[640px]:px-2.5"
          role="status"
        >
          <Computer size={16} aria-hidden="true" />
          <div>
            <strong>{occupied(localStatus) ? "本机也在运行" : localSummary(localStatus)}</strong>
            {occupied(localStatus) && (
              <span className="ml-1.5 text-muted text-xs max-[640px]:block max-[640px]:ml-0">
                {localStatus.live_terminals
                  ? `${localStatus.live_terminals} 个活动终端`
                  : localStatus.busy
                    ? "有操作正在进行"
                    : "正在占用本机资源"}
              </span>
            )}
          </div>
          {localStatus.known && localStatus.controller_id && (
            <button
              type="button"
              className={`${BTN_BASE} ml-auto min-h-6 px-2 py-0.5 text-xs flex-none`}
              disabled={Boolean(busy)}
              onClick={() => {
                setError("");
                setStop(localStatus);
              }}
            >
              停止本机环境
            </button>
          )}
        </div>
      )}
      <div
        className="client-stage flex-1 flex min-h-0 min-w-0 max-[640px]:[&:has(.ssh-sidebar)>.client-workbench]:hidden max-[640px]:[&:has(.ssh-sidebar)>.environment-picker]:hidden"
        inert={modalOpen || undefined}
        data-environment-dialog={modalOpen || undefined}
      >
        {showHosts && (
          <m.aside
            className="workspace-sidebar ssh-sidebar relative flex-[0_0_var(--sidebar-width,224px)] w-[var(--sidebar-width,224px)] min-w-0 flex flex-col px-2.5 bg-sidebar border-r border-ds-hairline select-none max-[640px]:flex-1 max-[640px]:w-full max-[640px]:max-w-none"
            aria-label="SSH 主机"
            initial={{ opacity: 0, x: -16 }}
            animate={{ opacity: 1, x: 0 }}
            transition={{ duration: 0.18, ease: MOTION_EASE }}
          >
            <div className="sidebar-top min-h-workbench-header border-b border-ds-hairline flex items-center justify-between px-1 flex-none">
              <span className="sidebar-brand flex items-center gap-[7px] min-w-0 font-semibold text-base tracking-[-0.015em] text-strong">
                <Server size={18} aria-hidden="true" />
                SSH 主机
              </span>
              {ready && (
                <button
                  type="button"
                  className={BTN_ICON}
                  disabled={Boolean(busy) || verifying}
                  onClick={closeSidebar}
                  aria-label="返回工作台侧栏"
                >
                  <ArrowLeft size={16} aria-hidden="true" />
                </button>
              )}
            </div>
            <div className="ssh-sidebar-body overflow-auto min-h-0 pb-3 text-sm">
              <div className="ssh-list-heading mt-2 mb-1 pl-1.5 flex items-center justify-between text-muted text-xs">
                <span>已保存的主机</span>
                <button
                  type="button"
                  className={`${BTN_ICON} flex-none`}
                  aria-label="添加远程主机"
                  title="添加远程主机"
                  disabled={Boolean(busy)}
                  onClick={() => setForm({ host: null })}
                >
                  <Plus size={16} aria-hidden="true" />
                </button>
              </div>
              <LayoutGroup id="ssh-host-list">
                {hosts.map((item) => (
                  <button
                    type="button"
                    className={`ssh-host-row relative isolate flex w-full items-center gap-2 text-left justify-start px-2.5 py-1.5 border-0 rounded-sm bg-transparent text-ink hover:bg-hover [&>span]:flex-1 [&>span]:min-w-0 [&>span>strong]:block [&>span>strong]:truncate [&>span>strong]:font-[550] [&>span>strong]:text-sm [&>span>small]:block [&>span>small]:truncate [&>span>small]:mt-px [&>span>small]:text-muted [&>span>small]:text-2xs ${
                      selected === item.id
                        ? "selected bg-selected [&:has(.motion-pill)]:bg-transparent"
                        : ""
                    }`}
                    key={item.id || `${item.user}@${item.host}:${item.port}`}
                    aria-pressed={selected === item.id}
                    disabled={Boolean(busy) || verifying}
                    onClick={() => choose(item)}
                  >
                    {selected === item.id && (
                      <AnimatedPill layoutId="ssh-host-pill" className="motion-pill" />
                    )}
                    <Server size={15} className="shrink-0" aria-hidden="true" />
                    <span>
                      <strong>{item.name}</strong>
                      <small>
                        {item.user}@{item.host}:{item.port}
                      </small>
                    </span>
                    {context.host_id === item.id && active && (
                      <Check size={15} aria-label="已连接" />
                    )}
                  </button>
                ))}
              </LayoutGroup>
              {!hosts.length && (
                <div className="ssh-empty grid gap-2 my-2.5 mx-0.5 [&>p]:m-0 [&>p]:text-muted [&>p]:leading-normal [&>p]:text-xs">
                  <p>还没有远程主机</p>
                  <button
                    type="button"
                    className={BTN_BASE}
                    onClick={() => setForm({ host: null })}
                  >
                    <Plus size={14} aria-hidden="true" />
                    添加主机
                  </button>
                </div>
              )}
              {host && (
                <AnimatedView viewKey={host.id || host.host} variant="rise">
                  <section
                    className="ssh-host-actions grid gap-2 my-2.5 mx-0.5"
                    aria-label="所选主机操作"
                  >
                    {host.auth.kind === "key_file" && !hostConnected && (
                      <label className="flex flex-col gap-1 text-xs font-medium text-strong">
                        密钥口令（如果已设置）
                        <input
                          className={INPUT_LG}
                          type="password"
                          autoComplete="off"
                          disabled={Boolean(busy)}
                          value={password}
                          onChange={(event) => setPassword(event.target.value)}
                        />
                      </label>
                    )}
                    {hostConnected ? (
                      <button
                        type="button"
                        className={BTN_BASE}
                        disabled={Boolean(busy)}
                        onClick={() => act("disconnect", disconnect)}
                      >
                        断开连接
                      </button>
                    ) : (
                      !pinnedFailure && (
                        <button
                          type="button"
                          className={BTN_PRIMARY}
                          disabled={Boolean(busy) || verifying || Boolean(decision)}
                          onClick={() => {
                            const trustedSecret = secretForTrust.current;
                            void act("verify", () =>
                              requestTarget(
                                "remote",
                                host,
                                password ||
                                  (needsDeploy && trustedSecret && trustedSecret.id === host.id
                                    ? trustedSecret.secret
                                    : ""),
                                false,
                                needsDeploy,
                              ),
                            );
                          }}
                        >
                          {busy === "verify" || verifying
                            ? connectingLabel
                            : needsDeploy
                              ? "部署并连接"
                              : "连接此主机"}
                        </button>
                      )
                    )}
                    <div className="remote-button-row flex items-center flex-wrap gap-2">
                      <button
                        type="button"
                        className={BTN_BASE}
                        disabled={Boolean(busy) || hostConnected || verifying}
                        onClick={() =>
                          act("edit", async () => {
                            if (candidate?.connection?.host_id === host.id) {
                              await cancel(candidate);
                            }
                            setForm({ host });
                          })
                        }
                      >
                        编辑
                      </button>
                      <button
                        type="button"
                        className={BTN_BASE}
                        disabled={Boolean(busy) || hostConnected || verifying}
                        onClick={() =>
                          act("remove-prompt", async () => {
                            if (candidate?.connection?.host_id === host.id) {
                              await cancel(candidate);
                            }
                            setRemove(host);
                          })
                        }
                      >
                        移除连接
                      </button>
                    </div>
                  </section>
                </AnimatedView>
              )}
              {!context.client_only && (!local || localLost) && (
                <div className="ssh-local-action border-t border-ds-hairline pt-2.5 mt-3 mb-2">
                  {localButton("进入本机工作台")}
                </div>
              )}
              {error && !decision && !stop && !remove && (
                <p className={ERROR_BANNER} role="alert">
                  {error}
                </p>
              )}
              {connection?.state === "failed" &&
                (!connectionHostID || connectionHostID === selected) && (
                  <div
                    className="ssh-connection grid gap-2 my-2.5 mx-0.5 [&>p]:m-0 [&>p]:text-muted [&>p]:leading-normal [&>p]:text-xs"
                    role="alert"
                  >
                    <strong>{connectionMessage || "连接失败，请重试。"}</strong>
                    {pinnedFailure && hostKeyDetails && (
                      <>
                        <p>请与服务器管理员核对“{host?.name}”的主机指纹。</p>
                        <code className="text-2xs break-all select-text">
                          {hostKeyDetails.algorithm}
                          <br />
                          {hostKeyDetails.fingerprint}
                        </code>
                        <button
                          type="button"
                          disabled={Boolean(busy)}
                          className={BTN_PRIMARY}
                          onClick={() => act("trust", trust)}
                        >
                          <ShieldCheck size={15} aria-hidden="true" />
                          我已核对指纹，信任此主机
                        </button>
                      </>
                    )}
                  </div>
                )}
              {remote && !active && !connectionMessage && (
                <p
                  className="ssh-help border-t border-ds-hairline pt-2.5 mt-3 mb-2 text-muted leading-normal text-xs"
                  role="status"
                >
                  连接已断开
                </p>
              )}
              {gateway && candidate && !decision && (
                <div className="grid gap-1.5 mt-2">
                  {candidate.connection?.state === "connected" && !busy && (
                    <button
                      type="button"
                      className={BTN_BASE}
                      onClick={() => act("verify", () => verified(candidate))}
                    >
                      继续连接
                    </button>
                  )}
                  <button
                    type="button"
                    className={BTN_BASE}
                    disabled={decisionBusy}
                    onClick={() => cancel().catch((caught) => setError(errorMessage(caught)))}
                  >
                    取消此次连接
                  </button>
                </div>
              )}
            </div>
          </m.aside>
        )}
        {ready ? (
          <div className="client-workbench flex-1 min-w-0 min-h-0 overflow-hidden [&>.app]:h-full [&>.app]:min-h-0 [&_.account-gate]:h-full [&_.account-gate]:min-h-0 [&_.boot-screen]:h-full">
            {children}
          </div>
        ) : defaultLocal && !error && candidate?.connection?.state !== "failed" && !expanded ? (
          <div
            className="client-loading flex-1 flex items-center justify-center gap-2.5 text-muted text-base"
            role="status"
          >
            正在打开 Lady Box 工作台…
          </div>
        ) : (
          <main className="environment-picker flex-1 min-w-0 overflow-auto grid place-items-center py-6 px-5 bg-paper">
            <div className="w-[min(100%,460px)] px-7 py-[26px] border border-ds-card-border rounded-xl bg-paper shadow-modal">
              <img className="environment-logo w-8 h-8 object-contain mb-3" src={logo} alt="" />
              <h1 className="text-lg font-semibold mt-0 mb-1.5 text-strong">
                {localLost
                  ? "重新连接本机工作台"
                  : remote && !active
                    ? "重新连接 SSH 主机"
                    : defaultLocal
                      ? "本机工作台连接未完成"
                      : "连接 SSH 主机"}
              </h1>
              {!context.client_only &&
                localStatus?.known &&
                localStatus.available === false &&
                !localStatus.service_running && (
                  <p className="text-sm leading-normal mt-0 mb-3.5 text-muted">
                    本机运行组件不可用，可通过 SSH 连接服务器。
                  </p>
                )}
              {!showHosts && error && (
                <p className={ERROR_BANNER} role="alert">
                  {error}
                </p>
              )}
              <div className="environment-actions flex items-center flex-wrap gap-2">
                {!context.client_only && (!showHosts || localLost) && localButton("重新连接本机")}
                {!showHosts && (
                  <button
                    type="button"
                    className={BTN_BASE}
                    disabled={Boolean(busy)}
                    onClick={openSidebar}
                  >
                    <Server size={16} aria-hidden="true" />
                    连接 SSH 主机
                  </button>
                )}
              </div>
              {!showHosts && hosts.length > 0 && (
                <div className="environment-recent mt-4 border-t border-ds-hairline">
                  <h2 className="mt-3 mb-1.5 text-muted text-xs font-medium">已保存的主机</h2>
                  {hosts.map((item) => (
                    <button
                      type="button"
                      className="w-full inline-flex items-center justify-start gap-2 border-0 rounded-sm bg-chrome mb-1 min-h-8 px-2.5 text-sm text-ink hover:bg-hover"
                      key={item.id || item.name}
                      onClick={() => choose(item)}
                    >
                      <Server size={15} aria-hidden="true" />
                      {item.name}
                      {recent() === item.id && (
                        <small className="ml-auto text-muted text-xs">上次使用</small>
                      )}
                    </button>
                  ))}
                </div>
              )}
              {busy === "local" && (
                <p className="text-sm text-muted mt-3 mb-0" role="status">
                  正在连接本机工作台…
                </p>
              )}
              {!showHosts && candidate?.connection?.state === "failed" && (
                <p role="alert" className={ERROR_BANNER}>
                  {candidateConnectionMessage || "连接失败"}
                </p>
              )}
            </div>
          </main>
        )}
      </div>
      {form && (
        <HostForm
          initial={form.host}
          platform={context.client_platform}
          onClose={() => setForm(null)}
          onSaved={async (saved) => {
            await load();
            setSelected(saved.id || "");
            setPassword("");
            setForm(null);
          }}
        />
      )}
      {remove && (
        <Modal
          title="移除 SSH 主机"
          onClose={busy ? undefined : () => setRemove(null)}
          footer={
            <>
              <button
                type="button"
                className={BTN_BASE}
                disabled={Boolean(busy)}
                onClick={() => setRemove(null)}
              >
                取消
              </button>
              <button
                type="button"
                className={BTN_PRIMARY}
                disabled={Boolean(busy)}
                onClick={() =>
                  act("remove", async () => {
                    await api(`/client/hosts/${remove.id}`, undefined, "DELETE");
                    setRemove(null);
                    setPassword("");
                    await load();
                  })
                }
              >
                确认移除
              </button>
            </>
          }
        >
          <div className="ssh-dialog-body px-[18px] pt-3.5 pb-4 overflow-y-auto overscroll-contain [&_p]:mt-0 [&_p]:mb-2 [&_p]:text-ink [&_p]:text-sm [&_p]:leading-[1.55]">
            <p>移除“{remove.name}”的本机连接配置？云端文件和任务会保留。</p>
            {error && <p role="alert">{error}</p>}
          </div>
        </Modal>
      )}
      {decision && (
        <Modal
          title="切换到 SSH 主机"
          onClose={decisionBusy ? undefined : () => void cancelDecision()}
          footer={
            <>
              <button
                type="button"
                className={BTN_BASE}
                disabled={decisionBusy}
                onClick={() => void cancelDecision()}
              >
                取消
              </button>
              <button
                type="button"
                className={BTN_BASE}
                disabled={decisionBusy}
                onClick={() =>
                  act("commit", () => commit(decision.pending, "keep", decision.status))
                }
              >
                保留本机运行
              </button>
              <button
                type="button"
                className={BTN_PRIMARY}
                disabled={decisionBusy || !decision.status.known || !decision.status.controller_id}
                onClick={() =>
                  act("commit", () => commit(decision.pending, "stop", decision.status))
                }
              >
                停止本机并连接
              </button>
            </>
          }
        >
          <div className="ssh-dialog-body px-[18px] pt-3.5 pb-4 overflow-y-auto overscroll-contain [&_p]:mt-0 [&_p]:mb-2 [&_p]:text-ink [&_p]:text-sm [&_p]:leading-[1.55]">
            <p>
              <Check size={16} className="inline align-middle mr-1" aria-hidden="true" /> 已验证{" "}
              {hosts.find(
                (item) =>
                  item.id === (decision.pending.connection?.host_id || decision.pending.host_id),
              )?.name || "目标主机"}{" "}
              的 SSH 与 Lady Box 服务。
            </p>
            <p>
              <strong>{localSummary(decision.status)}。</strong>{" "}
              停止本机会结束终端任务并释放资源，未保存的内容可能丢失。选择保留后可以在云端工作台稍后停止。
            </p>
            {busy === "commit" && <p role="status">正在确认环境切换，请稍候…</p>}
            {error && (
              <p role="alert" className={ERROR_BANNER}>
                {error}
              </p>
            )}
          </div>
        </Modal>
      )}
      {stop && (
        <Modal
          title="停止本机环境？"
          onClose={busy ? undefined : () => setStop(null)}
          footer={
            <>
              <button
                type="button"
                className={BTN_BASE}
                disabled={Boolean(busy)}
                onClick={() => setStop(null)}
              >
                取消
              </button>
              <button
                type="button"
                className={BTN_PRIMARY}
                disabled={Boolean(busy)}
                onClick={() =>
                  act("stop", async () => {
                    await api("/client/local-stop", {
                      ...route(),
                      local_controller_id: stop.controller_id,
                    });
                    await readLocal();
                    setStop(null);
                  })
                }
              >
                确认停止本机
              </button>
            </>
          }
        >
          <div className="ssh-dialog-body px-[18px] pt-3.5 pb-4 overflow-y-auto overscroll-contain [&_p]:mt-0 [&_p]:mb-2 [&_p]:text-ink [&_p]:text-sm [&_p]:leading-[1.55]">
            <p>
              {localSummary(stop)}
              。停止将结束本机终端任务并释放资源，未保存的内容可能丢失。云端任务继续运行。
            </p>
            {busy === "stop" && <p role="status">正在停止本机环境…</p>}
            {error && (
              <p role="alert" className={ERROR_BANNER}>
                {error}
              </p>
            )}
          </div>
        </Modal>
      )}
    </Navigation.Provider>
  );
}
