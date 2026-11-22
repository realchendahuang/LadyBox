import { useMutation, useQuery } from "@tanstack/react-query";
import { Check, LoaderCircle, Server } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { apiClient, unwrapApi } from "./api";
import { useControlWSConnected } from "./api/control-ws";
import { queryKeys } from "./api/query-client";
import { ProxyConnectionsTab } from "./features/proxy/ProxyConnectionsTab";
import { ProxyDiagnosticsTab } from "./features/proxy/ProxyDiagnosticsTab";
import { ProxyNodesTab } from "./features/proxy/ProxyNodesTab";
import { ProxySourcesTab } from "./features/proxy/ProxySourcesTab";
import {
  buildManualImportPayload,
  EMPTY_FORM,
  EMPTY_MANUAL,
  getErrorMessage,
  isManualNodeValid,
  type ManualNodeFormState,
  type ProxyConnectionsView,
  type ProxyLogsView,
  type ProxyMutationOutcome,
  type ProxyMutationVars,
  type ProxySettingsProps,
  type ProxySettingsStatus,
  type ProxyTab,
  type ProxyView,
  type SourceFormState,
  type SourceMode,
  TAB_BAR_CLASS,
  TABS,
} from "./features/proxy/types";
import { ERROR_BANNER, SECTION_TITLE, useActiveQueryClient } from "./panel-helpers";
import { SafetyMessage } from "./safety-message";

export type {
  ProxyConnectionItem,
  ProxyConnectionsView,
  ProxyLogsView,
  ProxyNode,
  ProxySettingsProps,
  ProxySettingsStatus,
  ProxySkippedNode,
  ProxySource,
  ProxyView,
} from "./features/proxy/types";

const PROXY_CONNECTIONS_KEY = [...queryKeys.proxy(), "connections"] as const;
const PROXY_LOGS_KEY = [...queryKeys.proxy(), "logs"] as const;

/** Manages proxy subscriptions, multi-hop chains, latency checks, live connections, and diagnostics. */
export function ProxySettings({
  status,
  onApplied,
  onConfirm,
  onDirty,
  initializing = false,
  hideHeading = false,
}: ProxySettingsProps) {
  const activeQueryClient = useActiveQueryClient();
  const [tab, setTab] = useState<ProxyTab>("nodes");
  const [search, setSearch] = useState("");
  const [source, setSource] = useState("");
  const [form, setForm] = useState<SourceFormState | null>(null);
  const [mode, setMode] = useState<SourceMode>("url");
  const [error, setError] = useState("");
  const [pending, setPending] = useState("");
  const [notice, setNotice] = useState("");
  const [delays, setDelays] = useState<Record<string, string>>({});
  const [port, setPort] = useState("17896");
  const [rates, setRates] = useState<{ up: number; down: number }>({
    up: 0,
    down: 0,
  });
  const [manual, setManual] = useState<ManualNodeFormState>(EMPTY_MANUAL);
  const [routeDraft, setRouteDraft] = useState<string[] | null>(null);
  const [hostRefresh, setHostRefresh] = useState(false);
  const [readingFile, setReadingFile] = useState(false);

  const alive = useRef(true);
  const latestConn = useRef<{
    uploadTotal: number;
    downloadTotal: number;
    time: number;
    updatedAt: number;
  } | null>(null);
  const measuring = useRef(false);
  const portDirty = useRef(false);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const wsConnected = useControlWSConnected();

  const proxyQuery = useQuery<ProxyView>(
    {
      queryKey: queryKeys.proxy(),
      queryFn: async ({ signal }) =>
        (await unwrapApi(apiClient.GET("/api/proxy", { signal }), "/proxy", "GET")) as ProxyView,
      refetchInterval: wsConnected ? false : 8000,
    },
    activeQueryClient,
  );

  const proxy = proxyQuery.data ?? null;

  useEffect(() => {
    if (proxyQuery.data && !portDirty.current) {
      setPort(String(proxyQuery.data.port));
    }
  }, [proxyQuery.data]);

  const connectionsQuery = useQuery<ProxyConnectionsView>(
    {
      queryKey: PROXY_CONNECTIONS_KEY,
      enabled: Boolean(proxy) && tab === "connections",
      queryFn: async ({ signal }) =>
        (await unwrapApi(
          apiClient.GET("/api/proxy/connections", { signal }),
          "/proxy/connections",
          "GET",
        )) as ProxyConnectionsView,
      refetchInterval: 3000,
    },
    activeQueryClient,
  );

  const logsQuery = useQuery<ProxyLogsView>(
    {
      queryKey: PROXY_LOGS_KEY,
      enabled: Boolean(proxy) && tab === "diagnostics",
      queryFn: async ({ signal }) =>
        (await unwrapApi(
          apiClient.GET("/api/proxy/logs", { signal }),
          "/proxy/logs",
          "GET",
        )) as ProxyLogsView,
      refetchInterval: 3000,
    },
    activeQueryClient,
  );

  useEffect(() => {
    if (tab !== "connections") {
      latestConn.current = null;
      return;
    }
    const result = connectionsQuery.data;
    if (!result) return;
    if (latestConn.current?.updatedAt === connectionsQuery.dataUpdatedAt) return;
    const now = Date.now();
    const uploadTotal = Number(result.uploadTotal || 0);
    const downloadTotal = Number(result.downloadTotal || 0);
    if (latestConn.current) {
      const seconds = (now - latestConn.current.time) / 1000;
      if (seconds > 0) {
        setRates({
          up: Math.max(0, (uploadTotal - latestConn.current.uploadTotal) / seconds),
          down: Math.max(0, (downloadTotal - latestConn.current.downloadTotal) / seconds),
        });
      }
    }
    latestConn.current = {
      uploadTotal,
      downloadTotal,
      time: now,
      updatedAt: connectionsQuery.dataUpdatedAt,
    };
  }, [tab, connectionsQuery.data, connectionsQuery.dataUpdatedAt]);

  const connections = connectionsQuery.data ?? { connections: [] };
  const logs = logsQuery.data?.lines ?? [];

  const actionMutation = useMutation<ProxyMutationOutcome, Error, ProxyMutationVars>(
    {
      mutationFn: async ({ action, input }) => {
        const job = (await unwrapApi(
          apiClient.POST("/api/proxy/{action}", {
            params: { path: { action } },
            body: (input ?? {}) as never,
          }),
          `/proxy/${action}`,
          "POST",
        )) as { id?: string };
        let current: ProxySettingsStatus["job"] = null;
        do {
          await new Promise((resolve) => setTimeout(resolve, 500));
          current =
            (
              (await unwrapApi(
                apiClient.GET("/api/status"),
                "/status",
                "GET",
              )) as ProxySettingsStatus
            ).job ?? null;
          if (current?.id !== job.id) {
            throw new Error("操作已被其他任务替代，请查看当前状态");
          }
        } while (current?.running);
        portDirty.current = false;
        const updated = (await unwrapApi(
          apiClient.GET("/api/proxy"),
          "/proxy",
          "GET",
        )) as ProxyView;
        activeQueryClient.setQueryData(queryKeys.proxy(), updated);
        await onApplied();
        if (current?.error) throw new Error(current.error);
        return {
          action,
          input,
          updated,
          jobMessage: current?.message,
        };
      },
      onSuccess: ({ action, input, updated, jobMessage }) => {
        if (!alive.current) return;
        setForm(null);
        setManual(EMPTY_MANUAL);
        if (action === "route" || action === "select") setRouteDraft(null);
        const importedSource =
          action === "import"
            ? updated.sources.at(-1)
            : action === "refresh"
              ? updated.sources.find((item) => item.id === input.id)
              : null;
        setNotice(
          importedSource
            ? `已导入 ${importedSource.nodes.length} 个节点，跳过 ${importedSource.skipped?.length || 0} 个${importedSource.skipped?.length ? "；可在来源下查看跳过原因" : ""}`
            : jobMessage || "已完成",
        );
        setDelays({});
      },
      onError: (failure) => {
        if (alive.current) setError(getErrorMessage(failure));
      },
      onSettled: () => {
        if (alive.current) setPending("");
      },
    },
    activeQueryClient,
  );

  const mutate = (action: string, input: Record<string, unknown> = {}) => {
    setError("");
    setNotice("");
    setPending(action);
    actionMutation.mutate({ action, input });
  };

  const applyRoute = async (nodeIDs: string[]) => {
    if (
      !proxy?.active &&
      status.vm_running &&
      !(await onConfirm({
        title: "启用内置代理并重启环境？",
        body: "首次启用或修改代理端口需要重启，当前终端会结束。后续只切换节点会保留终端进程，但网络连接会重新建立。",
        confirm: "启用并重启",
      }))
    ) {
      return;
    }
    mutate("route", { node_ids: nodeIDs, port: Number(port) });
  };

  const measure = async (ids: string[]) => {
    if (measuring.current || ids.length === 0) return;
    measuring.current = true;
    setPending("delay");
    setError("");
    try {
      let index = 0;
      await Promise.all(
        Array.from({ length: Math.min(4, ids.length) }, async () => {
          while (index < ids.length && alive.current) {
            const id = ids[index++];
            if (!id) continue;
            try {
              const result = await unwrapApi(
                apiClient.POST("/api/proxy/delay", { body: { node_id: id } }),
                "/proxy/delay",
                "POST",
              );
              if (alive.current) {
                setDelays((old) => ({ ...old, [id]: `${result.delay} ms` }));
              }
            } catch {
              if (alive.current) {
                setDelays((old) => ({ ...old, [id]: "不可用" }));
              }
            }
          }
        }),
      );
    } finally {
      measuring.current = false;
      if (alive.current) setPending("");
    }
  };

  const savedRoute = proxy?.route?.length ? proxy.route : proxy?.selected ? [proxy.selected] : [""];
  const route = routeDraft ?? savedRoute;
  const routeChanged = JSON.stringify(route) !== JSON.stringify(savedRoute);
  const formOpen = Boolean(form);

  useEffect(() => {
    onDirty?.(routeChanged || (initializing && formOpen));
    return () => onDirty?.(false);
  }, [onDirty, routeChanged, initializing, formOpen]);

  const busy = Boolean(pending) || Boolean(status.job?.running);
  const queryError =
    proxyQuery.error ||
    (tab === "connections" ? connectionsQuery.error : null) ||
    (tab === "diagnostics" ? logsQuery.error : null);
  const activeError = error || (queryError ? getErrorMessage(queryError) : "");

  const submit = () => {
    if (!form) return;
    let value: Record<string, unknown> = {
      id: form.id || "",
      name: form.name,
      url: form.url,
      content: form.content,
      interval_hours: form.interval_hours,
      host_download: form.host_download,
    };
    if (mode === "manual" && !form.id) {
      if (!isManualNodeValid(manual)) return;
      value = buildManualImportPayload(form, manual);
    }
    mutate(form.id ? "edit" : "import", value);
  };

  if (!proxy) {
    return (
      <div
        className="proxy-loading py-3 px-0 text-sm text-muted"
        role={activeError ? "alert" : "status"}
      >
        {activeError || "正在读取代理配置…"}
      </div>
    );
  }

  const allNodes = proxy.sources.flatMap((src) =>
    src.nodes.map((node) => ({ ...node, source: src.name, sourceID: src.id })),
  );
  const selected = allNodes.find((n) => n.id === proxy.selected);
  const routeValid =
    route.every((id) => allNodes.some((n) => n.id === id)) && new Set(route).size === route.length;
  const routeName = (id: string) => allNodes.find((n) => n.id === id)?.name || "待选择";
  const nodes = allNodes.filter(
    (n) =>
      (!source || n.sourceID === source) &&
      `${n.name} ${n.source} ${n.type}`.toLowerCase().includes(search.toLowerCase()),
  );

  const visibleTabs = initializing
    ? TABS.filter(([id]) => id === "nodes" || id === "sources")
    : TABS;

  return (
    <div className="proxy-manager mb-2 [&_input[type='checkbox']]:accent-accent [&_input[type='radio']]:accent-accent">
      {!hideHeading && !initializing && (
        <div className={SECTION_TITLE}>
          <h3>内置代理</h3>
        </div>
      )}

      <div className="proxy-summary flex items-center gap-2.5 px-4 py-3 border border-ds-card-border rounded-xl bg-ds-card my-2 [&>svg]:flex-none [&>svg]:text-muted">
        <Server size={15} />
        <div className="proxy-summary-main flex-1 min-w-0 flex items-baseline flex-wrap gap-x-2.5 gap-y-1">
          <strong className="text-base font-semibold text-strong [overflow-wrap:anywhere]">
            {selected ? `出口 · ${selected.name}` : "尚未配置代理节点"}
          </strong>
          {savedRoute.length > 1 && (
            <span className="proxy-current-route text-xs text-muted [overflow-wrap:anywhere]">
              链路：{savedRoute.map(routeName).join(" → ")}
            </span>
          )}
          {!initializing && (
            <span className="proxy-summary-meta text-xs text-muted [overflow-wrap:anywhere]">
              {proxy.active ? (proxy.running ? "核心运行中" : "核心未就绪") : "待选定应用"} · 端口{" "}
              {proxy.port}
              {proxy.active && status.location
                ? ` · ${status.location.ip} (${status.location.country})`
                : ""}
            </span>
          )}
        </div>
        <span
          className={`proxy-badge px-2 py-0.5 rounded-md text-2xs font-medium whitespace-nowrap ${
            proxy.network_open
              ? "online text-success bg-[color-mix(in_srgb,var(--success)_12%,transparent)]"
              : "bg-chrome-dark text-muted"
          }`}
        >
          {proxy.state_label}
        </span>
      </div>

      {!proxy.core_available && (
        <div role="alert" className={ERROR_BANNER}>
          安装包缺少随附代理核心，请重新构建或安装完整 Lady Box 应用。
        </div>
      )}

      <div role="tablist" aria-label="代理管理" className={TAB_BAR_CLASS}>
        {visibleTabs.map(([id, label]) => (
          <button
            type="button"
            key={id}
            role="tab"
            aria-selected={tab === id}
            onClick={() => setTab(id)}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === "nodes" && (
        <ProxyNodesTab
          proxy={proxy}
          allNodes={allNodes}
          nodes={nodes}
          route={route}
          savedRoute={savedRoute}
          routeChanged={routeChanged}
          routeValid={routeValid}
          routeDraft={routeDraft}
          search={search}
          source={source}
          delays={delays}
          busy={busy}
          pending={pending}
          activeError={activeError}
          initializing={initializing}
          onSearchChange={setSearch}
          onSourceChange={setSource}
          onRouteDraftChange={setRouteDraft}
          onApplyRoute={applyRoute}
          onMeasure={measure}
          onOpenAddSource={() => {
            setTab("sources");
            setForm({ ...EMPTY_FORM });
            setMode("url");
          }}
        />
      )}

      {tab === "sources" && (
        <ProxySourcesTab
          proxy={proxy}
          nodeCount={allNodes.length}
          hostRefresh={hostRefresh}
          form={form}
          mode={mode}
          manual={manual}
          busy={busy}
          readingFile={readingFile}
          onHostRefreshChange={setHostRefresh}
          onFormChange={setForm}
          onModeChange={setMode}
          onManualChange={setManual}
          onReadingFileChange={setReadingFile}
          onMutate={mutate}
          onConfirm={onConfirm}
          onSubmit={submit}
        />
      )}

      {tab === "connections" && <ProxyConnectionsTab connections={connections} rates={rates} />}

      {tab === "diagnostics" && (
        <ProxyDiagnosticsTab
          proxy={proxy}
          status={status}
          logs={logs}
          port={port}
          busy={busy}
          hasSelectedNode={Boolean(selected)}
          onPortChange={(value) => {
            portDirty.current = true;
            setPort(value);
          }}
          onConfirm={onConfirm}
          onMutate={mutate}
        />
      )}

      {pending && (
        <p
          className="proxy-progress flex items-center gap-1.5 mt-2 mb-0 mx-0 text-xs"
          role="status"
        >
          <LoaderCircle size={13} className="spin" />
          {pending === "delay" ? "正在检测节点延迟…" : status.job?.message || "正在处理…"}
        </p>
      )}

      {activeError && !(tab === "nodes" && allNodes.length > 0) && (
        <div role="alert" className={ERROR_BANNER}>
          <SafetyMessage message={activeError} />
        </div>
      )}

      {notice && (
        <p
          role="status"
          className="proxy-notice flex items-center gap-1.5 mt-2 mb-0 mx-0 text-xs text-success"
        >
          <Check size={13} />
          {notice}
        </p>
      )}
    </div>
  );
}
