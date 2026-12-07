import { useMutation, useQuery } from "@tanstack/react-query";
import { Check, Globe2, LoaderCircle, Power, Server } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { apiClient, unwrapApi } from "./api";
import { useControlWSConnected } from "./api/control-ws";
import { queryKeys } from "./api/query-client";
import { ProxyConnectionsTab } from "./features/proxy/ProxyConnectionsTab";
import { ProxyDiagnosticsTab } from "./features/proxy/ProxyDiagnosticsTab";
import {
  type ProxyNodeSortMode,
  ProxyNodesTab,
  type ProxyPurityReport,
} from "./features/proxy/ProxyNodesTab";
import { ProxySourcesTab } from "./features/proxy/ProxySourcesTab";
import {
  buildManualImportPayload,
  createEmptySourceForm,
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
  TABS,
} from "./features/proxy/types";
import { SettingsSegmented } from "./features/settings/SettingsPrimitives";
import {
  BTN_PRIMARY,
  BTN_QUIET,
  ERROR_BANNER,
  SECTION_TITLE,
  STATUS_BADGE,
  useActiveQueryClient,
} from "./panel-helpers";
import { SafetyMessage } from "./safety-message";
import { useClientContextStore, useWorkbenchStore } from "./stores";
import { useWindowVisibility } from "./window-visibility";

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

interface ProxyProbeCacheEntry {
  delays: Record<string, string>;
  purities: Record<string, ProxyPurityReport>;
}

const MAX_PROBE_CACHE_KEYS = 16;
const proxyProbeCache = new Map<string, ProxyProbeCacheEntry>();

function getProbeCacheKey(connectionId: string): string {
  return connectionId || "default";
}

function readProbeCache(key: string): ProxyProbeCacheEntry {
  const entry = proxyProbeCache.get(key);
  return entry
    ? { delays: { ...entry.delays }, purities: { ...entry.purities } }
    : { delays: {}, purities: {} };
}

function writeProbeCache(
  key: string,
  updater: (prev: ProxyProbeCacheEntry) => ProxyProbeCacheEntry,
): ProxyProbeCacheEntry {
  const next = updater(readProbeCache(key));
  if (proxyProbeCache.has(key)) {
    proxyProbeCache.delete(key);
  }
  proxyProbeCache.set(key, next);
  if (proxyProbeCache.size > MAX_PROBE_CACHE_KEYS) {
    const oldest = proxyProbeCache.keys().next().value;
    if (oldest !== undefined) proxyProbeCache.delete(oldest);
  }
  return next;
}

/** Clears cached proxy latency and purity probe results for one or all connections. */
export function clearProxyProbeCache(connectionId?: string): void {
  if (connectionId === undefined) {
    proxyProbeCache.clear();
  } else {
    proxyProbeCache.delete(getProbeCacheKey(connectionId));
  }
}

function readErrorStatusAndCode(err: unknown): { status?: number; code?: string } {
  if (typeof err !== "object" || err === null) return {};
  const candidate = err as { status?: unknown; code?: unknown };
  return {
    status: typeof candidate.status === "number" ? candidate.status : undefined,
    code: typeof candidate.code === "string" ? candidate.code : undefined,
  };
}

function isNodeNotLoadedDelayError(err: unknown): boolean {
  const { status, code } = readErrorStatusAndCode(err);
  if (code === "node_not_loaded") return true;
  const message = getErrorMessage(err);
  return (
    (status === 400 || status === undefined) &&
    /未载入核心|请先点击应用代理|请先应用节点以载入/.test(message) &&
    !/测速失败|测速超时|不可用/.test(message)
  );
}

function getBatchAbortDelayError(err: unknown): string | null {
  const { status, code } = readErrorStatusAndCode(err);
  const message = getErrorMessage(err);
  const isCoreStopped = code === "core_not_running" || /代理核心未运行|核心未运行/.test(message);
  if ((status === 400 || status === undefined) && isCoreStopped) {
    return message || "代理核心未运行，请先应用代理节点启动核心";
  }
  return null;
}

function puritySortRank(report?: ProxyPurityReport): readonly [number, number] {
  if (!report) return [0, -1];
  if (report.verdict === "blocked") return [1, report.purity_score];
  if (report.active_node) return [3, report.purity_score];
  return [2, report.purity_score];
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Manages proxy subscriptions, multi-hop chains, latency checks, live connections, and diagnostics. */
export function ProxySettings({
  status,
  setupProxy,
  environmentBusy = false,
  onStartEnvironment,
  autoTimezone = false,
  onApplied,
  onConfirm,
  onDirty,
  initializing = false,
  hideHeading = false,
  autoOpenAddSource = false,
  onAutoOpenHandled,
}: ProxySettingsProps) {
  const activeQueryClient = useActiveQueryClient();
  const storeWindowVisible = useWorkbenchStore((state) => state.windowVisible);
  const nativeWindowVisible = useWindowVisibility();
  const windowVisible = storeWindowVisible && nativeWindowVisible;
  const connectionId = useClientContextStore((state) => state.context.connection_id);
  const probeCacheKey = getProbeCacheKey(connectionId);
  const probeCacheKeyRef = useRef(probeCacheKey);
  probeCacheKeyRef.current = probeCacheKey;
  const prevProbeCacheKeyRef = useRef(probeCacheKey);
  const [tab, setTab] = useState<ProxyTab>("nodes");
  const [search, setSearch] = useState("");
  const [source, setSource] = useState("");
  const [form, setForm] = useState<SourceFormState | null>(null);
  const [mode, setMode] = useState<SourceMode>("url");
  const [error, setError] = useState("");
  const [pending, setPending] = useState("");
  const [notice, setNotice] = useState("");
  const [delays, setDelays] = useState<Record<string, string>>(
    () => readProbeCache(probeCacheKey).delays,
  );
  const [purities, setPurities] = useState<Record<string, ProxyPurityReport>>(
    () => readProbeCache(probeCacheKey).purities,
  );
  const [probingPurityId, setProbingPurityId] = useState("");
  const [measuringState, setMeasuringState] = useState(false);
  const [measuringIds, setMeasuringIds] = useState<ReadonlySet<string>>(() => new Set());
  const [measureProgress, setMeasureProgress] = useState<{ done: number; total: number } | null>(
    null,
  );
  const [sortMode, setSortMode] = useState<ProxyNodeSortMode>("default");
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
  const unmountAbort = useRef<AbortController | null>(null);
  const latestConn = useRef<{
    uploadTotal: number;
    downloadTotal: number;
    time: number;
    updatedAt: number;
  } | null>(null);
  const measuring = useRef(false);
  const measureAbort = useRef<AbortController | null>(null);
  const purityAbort = useRef<AbortController | null>(null);
  const portDirty = useRef(false);

  const updateDelaysForKey = (
    cacheKey: string,
    updater: (prev: Record<string, string>) => Record<string, string>,
  ) => {
    const nextEntry = writeProbeCache(cacheKey, (entry) => ({
      ...entry,
      delays: updater(entry.delays),
    }));
    if (alive.current && probeCacheKeyRef.current === cacheKey) {
      setDelays(nextEntry.delays);
    }
  };

  const updatePuritiesForKey = (
    cacheKey: string,
    updater: (prev: Record<string, ProxyPurityReport>) => Record<string, ProxyPurityReport>,
  ) => {
    const nextEntry = writeProbeCache(cacheKey, (entry) => ({
      ...entry,
      purities: updater(entry.purities),
    }));
    if (alive.current && probeCacheKeyRef.current === cacheKey) {
      setPurities(nextEntry.purities);
    }
  };

  useEffect(() => {
    alive.current = true;
    const controller = new AbortController();
    unmountAbort.current = controller;
    return () => {
      alive.current = false;
      controller.abort();
      unmountAbort.current = null;
      measureAbort.current?.abort();
      measureAbort.current = null;
      measuring.current = false;
      purityAbort.current?.abort();
      purityAbort.current = null;
    };
  }, []);

  useEffect(() => {
    if (prevProbeCacheKeyRef.current === probeCacheKey) return;
    prevProbeCacheKeyRef.current = probeCacheKey;
    measureAbort.current?.abort();
    measureAbort.current = null;
    measuring.current = false;
    setMeasuringState(false);
    setMeasuringIds(new Set());
    setMeasureProgress(null);
    purityAbort.current?.abort();
    purityAbort.current = null;
    setProbingPurityId("");
    const cached = readProbeCache(probeCacheKey);
    setDelays(cached.delays);
    setPurities(cached.purities);
  }, [probeCacheKey]);

  const wsConnected = useControlWSConnected();

  const proxyQuery = useQuery<ProxyView>(
    {
      queryKey: queryKeys.proxy(),
      queryFn: async ({ signal }) =>
        (await unwrapApi(apiClient.GET("/api/proxy", { signal }), "/proxy", "GET")) as ProxyView,
      refetchInterval: wsConnected || !windowVisible ? false : 8000,
    },
    activeQueryClient,
  );

  const proxy = proxyQuery.data ?? null;
  const autoOpenedRef = useRef(false);

  useEffect(() => {
    if (!autoOpenAddSource) {
      autoOpenedRef.current = false;
      return;
    }
    if (!proxy || autoOpenedRef.current) return;
    autoOpenedRef.current = true;
    if (proxy.sources.length === 0) {
      setTab("sources");
      setForm(createEmptySourceForm(proxy.active));
      setMode("url");
    }
    onAutoOpenHandled?.();
  }, [autoOpenAddSource, proxy, onAutoOpenHandled]);

  useEffect(() => {
    if (proxyQuery.data && !portDirty.current) {
      setPort(String(proxyQuery.data.port));
    }
  }, [proxyQuery.data]);

  const connectionsQuery = useQuery<ProxyConnectionsView>(
    {
      queryKey: PROXY_CONNECTIONS_KEY,
      enabled: Boolean(proxy) && tab === "connections" && windowVisible,
      queryFn: async ({ signal }) =>
        (await unwrapApi(
          apiClient.GET("/api/proxy/connections", { signal }),
          "/proxy/connections",
          "GET",
        )) as ProxyConnectionsView,
      refetchInterval: windowVisible ? 3000 : false,
    },
    activeQueryClient,
  );

  const logsQuery = useQuery<ProxyLogsView>(
    {
      queryKey: PROXY_LOGS_KEY,
      enabled: Boolean(proxy) && tab === "diagnostics" && windowVisible,
      queryFn: async ({ signal }) =>
        (await unwrapApi(
          apiClient.GET("/api/proxy/logs", { signal }),
          "/proxy/logs",
          "GET",
        )) as ProxyLogsView,
      refetchInterval: windowVisible ? 3000 : false,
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
        const signal = unmountAbort.current?.signal;
        const job = (await unwrapApi(
          apiClient.POST("/api/proxy/{action}", {
            params: { path: { action } },
            body: (input ?? {}) as never,
            signal,
          }),
          `/proxy/${action}`,
          "POST",
        )) as { id?: string };
        let current: ProxySettingsStatus["job"] = null;
        do {
          const waited = await sleepAbortable(500, signal);
          if (!waited || !alive.current || signal?.aborted) {
            return { action, input, updated: null, aborted: true };
          }
          current =
            (
              (await unwrapApi(
                apiClient.GET("/api/status", { signal }),
                "/status",
                "GET",
              )) as ProxySettingsStatus
            ).job ?? null;
          if (!alive.current || signal?.aborted) {
            return { action, input, updated: null, aborted: true };
          }
          if (current?.id !== job.id) {
            throw new Error("操作已被其他任务替代，请查看当前状态");
          }
        } while (current?.running && alive.current && !signal?.aborted);
        if (!alive.current || signal?.aborted) {
          return { action, input, updated: null, aborted: true };
        }
        portDirty.current = false;
        const updated = (await unwrapApi(
          apiClient.GET("/api/proxy", { signal }),
          "/proxy",
          "GET",
        )) as ProxyView;
        if (!alive.current || signal?.aborted) {
          return { action, input, updated: null, aborted: true };
        }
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
      onSuccess: ({ action, input, updated, jobMessage, aborted }) => {
        if (!alive.current || aborted || !updated) return;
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
            ? `已导入 ${importedSource.nodes.length} 个节点${importedSource.skipped?.length ? `（跳过 ${importedSource.skipped.length} 个）` : ""}`
            : jobMessage || "已完成",
        );
        if (
          action === "import" &&
          !updated.active &&
          importedSource &&
          importedSource.nodes.length > 0
        ) {
          const hasSavedSelection = Boolean(updated.selected || updated.route?.length);
          const firstNodeId = importedSource.nodes[0]?.id;
          if (!hasSavedSelection && firstNodeId) {
            const validIds = new Set(updated.sources.flatMap((s) => s.nodes.map((n) => n.id)));
            setRouteDraft((prev) =>
              prev?.some((id) => Boolean(id) && validIds.has(id)) ? prev : [firstNodeId],
            );
          }
          setTab("nodes");
        }
        if (action === "delete" || action === "refresh") {
          const validIds = new Set(updated.sources.flatMap((s) => s.nodes.map((n) => n.id)));
          const cacheKey = probeCacheKeyRef.current;
          updateDelaysForKey(cacheKey, (prev) =>
            Object.fromEntries(Object.entries(prev).filter(([id]) => validIds.has(id))),
          );
          updatePuritiesForKey(cacheKey, (prev) =>
            Object.fromEntries(Object.entries(prev).filter(([id]) => validIds.has(id))),
          );
        }
      },
      onError: (failure) => {
        if (!alive.current || unmountAbort.current?.signal.aborted) return;
        setError(getErrorMessage(failure));
      },
      onSettled: () => {
        if (alive.current) setPending("");
      },
    },
    activeQueryClient,
  );

  const busy = Boolean(pending) || Boolean(status.job?.running);
  const busyRef = useRef(busy);
  busyRef.current = busy;

  const cancelMeasure = () => {
    measureAbort.current?.abort();
    measureAbort.current = null;
    measuring.current = false;
    if (alive.current) {
      setMeasuringState(false);
      setMeasuringIds(new Set());
      setMeasureProgress(null);
    }
  };

  const cancelProbePurity = () => {
    purityAbort.current?.abort();
    purityAbort.current = null;
    if (alive.current) {
      setProbingPurityId("");
    }
  };

  const mutate = (action: string, input: Record<string, unknown> = {}) => {
    if (busyRef.current) return;
    if (
      action === "route" ||
      action === "select" ||
      action === "stop" ||
      action === "restart" ||
      action === "delete"
    ) {
      cancelMeasure();
      cancelProbePurity();
    }
    setError("");
    setNotice("");
    setPending(action);
    actionMutation.mutate({ action, input });
  };

  const applyRoute = async (nodeIDs: string[]) => {
    if (busyRef.current) return;
    const nextPort = Number(port);
    if (status.vm_running) {
      if (!proxy?.active) {
        if (
          !(await onConfirm({
            title: "启用内置代理并重启环境？",
            body: "首次启用代理需重启环境，当前终端会结束。",
            confirm: "启用并重启",
          }))
        ) {
          return;
        }
      } else if (Number.isFinite(nextPort) && nextPort !== proxy.port) {
        if (
          !(await onConfirm({
            title: "更换代理端口并重启环境？",
            body: `端口将从 ${proxy.port} 改为 ${nextPort}，需重启环境生效。`,
            confirm: "应用并重启",
          }))
        ) {
          return;
        }
      } else if (autoTimezone && nodeIDs.at(-1) && nodeIDs.at(-1) !== proxy.selected) {
        if (
          !(await onConfirm({
            title: "切换代理出口节点？",
            body: "已开启自动时区；跨时区切换将重启环境同步时区。",
            confirm: "确认切换",
          }))
        ) {
          return;
        }
      }
    }
    if (busyRef.current || !alive.current) return;
    mutate("route", { node_ids: nodeIDs, port: nextPort });
  };

  const measure = async (ids: string[]) => {
    if (measuring.current || ids.length === 0) return;
    measuring.current = true;
    setMeasuringState(true);
    setMeasuringIds(new Set(ids));
    setMeasureProgress(ids.length > 1 ? { done: 0, total: ids.length } : null);
    const controller = new AbortController();
    measureAbort.current = controller;
    const targetCacheKey = probeCacheKeyRef.current;
    setError("");
    try {
      let index = 0;
      let completed = 0;
      await Promise.all(
        Array.from({ length: Math.min(4, ids.length) }, async () => {
          while (
            index < ids.length &&
            alive.current &&
            !controller.signal.aborted &&
            measureAbort.current === controller
          ) {
            const id = ids[index++];
            if (!id) continue;
            try {
              const result = await unwrapApi(
                apiClient.POST("/api/proxy/delay", {
                  body: { node_id: id },
                  signal: controller.signal,
                }),
                "/proxy/delay",
                "POST",
              );
              if (
                alive.current &&
                !controller.signal.aborted &&
                measureAbort.current === controller
              ) {
                updateDelaysForKey(targetCacheKey, (old) => ({
                  ...old,
                  [id]: `${result.delay} ms`,
                }));
              }
            } catch (err) {
              if (controller.signal.aborted || measureAbort.current !== controller) {
                break;
              }
              const fatalError = getBatchAbortDelayError(err);
              if (fatalError) {
                controller.abort();
                if (alive.current && measureAbort.current === controller) {
                  setError(fatalError);
                }
                break;
              }
              if (isNodeNotLoadedDelayError(err)) {
                if (alive.current && measureAbort.current === controller) {
                  updateDelaysForKey(targetCacheKey, (old) => ({ ...old, [id]: "未载入核心" }));
                }
                continue;
              }
              if (alive.current && measureAbort.current === controller) {
                updateDelaysForKey(targetCacheKey, (old) => ({ ...old, [id]: "不可用" }));
              }
            } finally {
              completed += 1;
              if (
                alive.current &&
                !controller.signal.aborted &&
                measureAbort.current === controller
              ) {
                setMeasuringIds((prev) => {
                  if (!prev.has(id)) return prev;
                  const next = new Set(prev);
                  next.delete(id);
                  return next;
                });
                if (ids.length > 1) {
                  setMeasureProgress({ done: completed, total: ids.length });
                }
              }
            }
          }
        }),
      );
    } finally {
      if (measureAbort.current === controller) {
        measuring.current = false;
        measureAbort.current = null;
        if (alive.current) {
          setMeasuringState(false);
          setMeasuringIds(new Set());
          setMeasureProgress(null);
        }
      }
    }
  };

  const probePurity = async (nodeId: string) => {
    if (!nodeId || purityAbort.current) return;
    const controller = new AbortController();
    purityAbort.current = controller;
    const targetCacheKey = probeCacheKeyRef.current;
    setProbingPurityId(nodeId);
    setError("");
    try {
      const report = await unwrapApi(
        apiClient.POST("/api/proxy/purity", {
          body: { node_id: nodeId },
          signal: controller.signal,
        }),
        "/proxy/purity",
        "POST",
      );
      if (alive.current && !controller.signal.aborted && purityAbort.current === controller) {
        updatePuritiesForKey(targetCacheKey, (prev) => ({ ...prev, [nodeId]: report }));
        if (report.general_latency_ms > 0) {
          updateDelaysForKey(targetCacheKey, (prev) => ({
            ...prev,
            [nodeId]: `${report.general_latency_ms} ms`,
          }));
        }
      }
    } catch (err) {
      if (alive.current && !controller.signal.aborted && purityAbort.current === controller) {
        setError(getErrorMessage(err));
      }
    } finally {
      if (purityAbort.current === controller) {
        purityAbort.current = null;
        if (alive.current) setProbingPurityId("");
      }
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
  const filteredNodes = allNodes.filter(
    (n) =>
      (!source || n.sourceID === source) &&
      `${n.name} ${n.source} ${n.type}`.toLowerCase().includes(search.toLowerCase()),
  );
  const parseDelayNum = (raw?: string) => {
    if (!raw) return Number.POSITIVE_INFINITY;
    const m = /^(\d+)\s*ms$/.exec(raw);
    return m ? Number(m[1]) : Number.POSITIVE_INFINITY;
  };
  const nodes =
    sortMode === "delay"
      ? [...filteredNodes].sort((a, b) => parseDelayNum(delays[a.id]) - parseDelayNum(delays[b.id]))
      : sortMode === "purity"
        ? [...filteredNodes].sort((a, b) => {
            const [tierA, scoreA] = puritySortRank(purities[a.id]);
            const [tierB, scoreB] = puritySortRank(purities[b.id]);
            return tierB !== tierA ? tierB - tierA : scoreB - scoreA;
          })
        : filteredNodes;

  const visibleTabs = initializing
    ? TABS.filter(([id]) => id === "nodes" || id === "sources")
    : TABS;

  const vmRunning = Boolean(status.vm_running);
  const proxyReadyWhenStopped = !vmRunning && (Boolean(proxy.active) || setupProxy === false);
  const proxyMissingWhenStopped = !vmRunning && !proxy.active && setupProxy === true;
  const showSummaryCard = Boolean(
    proxy.active || allNodes.length > 0 || proxyReadyWhenStopped || proxyMissingWhenStopped,
  );
  const summaryTitle = selected
    ? `出口 · ${selected.name}`
    : proxyReadyWhenStopped
      ? "代理已就绪"
      : proxyMissingWhenStopped && allNodes.length === 0
        ? "未配置代理"
        : "尚未选择出口节点";
  const summaryMeta =
    !initializing && (proxy.active || allNodes.length > 0)
      ? [
          proxy.active
            ? vmRunning
              ? proxy.running
                ? "核心运行中"
                : "核心未就绪"
              : ""
            : "待选定应用",
          `端口 ${proxy.port}`,
          proxy.active && status.location
            ? `${status.location.ip}（${status.location.country}）`
            : "",
        ]
          .filter(Boolean)
          .join(" · ")
      : "";
  const badgePositive = Boolean(proxy.network_open || proxyReadyWhenStopped);
  const badgeLabel = proxyReadyWhenStopped
    ? selected
      ? "代理已就绪"
      : ""
    : proxyMissingWhenStopped
      ? allNodes.length > 0
        ? "未配置代理"
        : ""
      : proxy.state_label || "";

  return (
    <div className="proxy-manager mb-2 [&_input[type='checkbox']]:accent-accent [&_input[type='radio']]:accent-accent">
      {!hideHeading && !initializing && (
        <div className={SECTION_TITLE}>
          <h3>内置代理</h3>
        </div>
      )}

      {showSummaryCard && (
        <div
          role={!vmRunning && setupProxy !== undefined ? "status" : undefined}
          className="proxy-summary tone-card dh-card border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] rounded-[var(--tone-radius-xl,12px)] flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 my-2"
        >
          <div className="flex items-center gap-3 min-w-0 flex-1">
            {proxyMissingWhenStopped && allNodes.length === 0 ? (
              <Globe2
                size={16}
                strokeWidth={1.5}
                className="flex-none text-[var(--tone-accent,var(--dh-accent))]"
                aria-hidden="true"
              />
            ) : proxyReadyWhenStopped && !selected ? (
              <Check
                size={16}
                strokeWidth={1.5}
                className="flex-none text-[var(--tone-success,var(--dh-success))]"
                aria-hidden="true"
              />
            ) : (
              <Server
                size={16}
                strokeWidth={1.5}
                className="flex-none text-[var(--tone-ink,var(--dh-ink))]"
                aria-hidden="true"
              />
            )}
            <div className="proxy-summary-main flex-1 min-w-0 flex items-baseline flex-wrap gap-x-2.5 gap-y-1">
              <strong className="text-[14px] font-medium text-[var(--tone-ink,var(--dh-ink))] [overflow-wrap:anywhere]">
                {summaryTitle}
              </strong>
              {savedRoute.length > 1 && (
                <span className="proxy-current-route text-xs text-[var(--tone-ink-muted,var(--dh-ink-muted))] [overflow-wrap:anywhere]">
                  链路：{savedRoute.map(routeName).join(" → ")}
                </span>
              )}
              {summaryMeta && (
                <span className="proxy-summary-meta text-xs text-[var(--tone-ink-muted,var(--dh-ink-muted))] tone-tabular dh-tabular tabular-nums [overflow-wrap:anywhere]">
                  {summaryMeta}
                </span>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0 flex-wrap">
            {badgeLabel && (
              <span
                className={`proxy-badge ${STATUS_BADGE} px-2.5 py-0.5 rounded-full ${
                  badgePositive
                    ? "online bg-[var(--tone-success-soft,var(--dh-success-soft))] text-[var(--tone-success-ink,var(--dh-success-ink))]"
                    : "bg-[var(--tone-bg-muted,var(--dh-bg-muted))] text-[var(--tone-ink-muted,var(--dh-ink-muted))]"
                }`}
              >
                {proxyReadyWhenStopped ? (
                  <Check size={11} strokeWidth={1.5} className="shrink-0" aria-hidden="true" />
                ) : (
                  <span
                    className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                      badgePositive
                        ? "bg-[var(--tone-success,var(--dh-success))]"
                        : "bg-[var(--tone-ink-faint,var(--dh-ink-faint))]"
                    }`}
                    aria-hidden="true"
                  />
                )}
                {badgeLabel}
              </span>
            )}
            {proxyReadyWhenStopped && onStartEnvironment && (
              <button
                type="button"
                className={`${BTN_PRIMARY} min-h-control-sm h-8 px-3.5 text-xs shrink-0`}
                disabled={busy || environmentBusy}
                onClick={() => void onStartEnvironment()}
              >
                <Power size={13} strokeWidth={1.5} aria-hidden="true" />
                <span>立即启动环境</span>
              </button>
            )}
            {proxyMissingWhenStopped && onStartEnvironment && (
              <button
                type="button"
                className={`${BTN_QUIET} min-h-control-sm h-8 px-3 text-xs shrink-0`}
                disabled={busy || environmentBusy}
                onClick={() => void onStartEnvironment()}
              >
                <Power size={13} strokeWidth={1.5} aria-hidden="true" />
                <span>直接启动离线环境</span>
              </button>
            )}
          </div>
        </div>
      )}

      {!proxy.core_available && (
        <div role="alert" className={ERROR_BANNER}>
          缺少随附代理核心，请重新安装 LadyBox。
        </div>
      )}

      <div className="proxy-tabs my-3.5">
        <SettingsSegmented
          ariaLabel="代理管理"
          surface="glass"
          value={tab}
          options={visibleTabs.map(([value, label]) => ({ value, label }))}
          onChange={setTab}
        />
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
          purities={purities}
          probingPurityId={probingPurityId}
          measuring={measuringState}
          measuringIds={measuringIds}
          measureProgress={measureProgress}
          sortMode={sortMode}
          busy={busy}
          pending={pending}
          activeError={activeError}
          initializing={initializing}
          onSearchChange={setSearch}
          onSourceChange={setSource}
          onSortModeChange={setSortMode}
          onRouteDraftChange={setRouteDraft}
          onApplyRoute={applyRoute}
          onMeasure={measure}
          onCancelMeasure={cancelMeasure}
          onProbePurity={probePurity}
          onCancelProbePurity={cancelProbePurity}
          onOpenAddSource={(initialMode = "url") => {
            setTab("sources");
            setForm(createEmptySourceForm(proxy.active));
            setMode(initialMode);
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

      {tab === "connections" && (
        <ProxyConnectionsTab connections={connections} rates={rates} status={status} />
      )}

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
          className="proxy-progress flex items-center gap-1.5 mt-2 mb-0 mx-0 text-xs text-[var(--tone-ink-muted,var(--dh-ink-muted))]"
          role="status"
        >
          <LoaderCircle size={13} strokeWidth={1.5} className="spin" />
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
          className="proxy-notice flex items-center gap-1.5 mt-2 mb-0 mx-0 text-xs text-[var(--tone-success-ink,var(--dh-success-ink))] tone-tabular tabular-nums"
        >
          <Check size={13} strokeWidth={1.5} />
          {notice}
        </p>
      )}
    </div>
  );
}
