import { useMutation, useQuery } from "@tanstack/react-query";
import {
  Activity,
  ArrowRight,
  Check,
  Download,
  LoaderCircle,
  Pencil,
  Plus,
  RefreshCw,
  Route,
  Search,
  Server,
  Square,
  Trash2,
  X,
} from "lucide-react";
import { Fragment, useEffect, useRef, useState } from "react";
import { api } from "./api";
import { queryKeys } from "./api/query-client";
import { InlineSelect } from "./inline-select";
import {
  BTN_BASE,
  BTN_ICON,
  BTN_PRIMARY,
  ERROR_BANNER,
  FIELD_HELP,
  INPUT_BASE,
  SECTION_TITLE,
  TEXTAREA_BASE,
  useActiveQueryClient,
} from "./panel-helpers";
import { ProxyYAMLInput } from "./proxy-yaml-input";
import { SafetyMessage } from "./safety-message";
import type { ConfirmDialogOptions, ConfirmDialogResult } from "./stores";

export interface ProxyNode {
  id: string;
  name: string;
  type: string;
}

export interface ProxySkippedNode {
  index: number;
  name?: string;
  type?: string;
  reason: string;
}

export interface ProxySource {
  id: string;
  name: string;
  remote?: boolean;
  host?: string;
  interval_hours?: number;
  updated_at: string;
  usage?: string;
  error?: string;
  nodes: ProxyNode[];
  skipped?: ProxySkippedNode[];
}

export interface ProxyView {
  active?: boolean;
  running?: boolean;
  network_open?: boolean;
  state_label?: string;
  core_available?: boolean;
  port: number;
  selected?: string;
  route?: string[];
  route_error?: string;
  version?: string;
  sources: ProxySource[];
}

export interface ProxyConnectionItem {
  id: string;
  host: string;
  port: string | number;
  network?: string;
  upload?: number;
  download?: number;
}

export interface ProxyConnectionsView {
  connections: ProxyConnectionItem[];
  uploadTotal?: number;
  downloadTotal?: number;
}

export interface ProxyLogsView {
  lines: string[];
}

export interface ProxySettingsStatus {
  vm_running?: boolean;
  location?: {
    ip?: string;
    country?: string;
  } | null;
  job?: {
    id?: string;
    running?: boolean;
    error?: string;
    message?: string;
    [key: string]: unknown;
  } | null;
  [key: string]: unknown;
}

export interface ProxySettingsProps {
  status: ProxySettingsStatus;
  onApplied: () => unknown;
  onConfirm: (options: ConfirmDialogOptions) => Promise<ConfirmDialogResult | boolean>;
  onDirty?: (dirty: boolean) => void;
  initializing?: boolean;
}

type ProxyTab = "nodes" | "sources" | "connections" | "diagnostics";
type SourceMode = "url" | "file" | "manual";

interface SourceFormState {
  id?: string;
  name: string;
  url: string;
  content: string;
  interval_hours: number;
  host_download: boolean;
  remote?: boolean;
}

interface ManualNodeFormState {
  name: string;
  type: "socks5" | "http" | "ssh";
  server: string;
  port: string;
  username: string;
  password: string;
  sshAuth: "password" | "private-key";
  privateKey: string;
  passphrase: string;
  hostKey: string;
}

interface ProxyMutationVars {
  action: string;
  input: Record<string, unknown>;
}

interface ProxyMutationOutcome {
  action: string;
  input: Record<string, unknown>;
  updated: ProxyView;
  jobMessage?: string;
}

const EMPTY_FORM: SourceFormState = {
  name: "",
  url: "",
  content: "",
  interval_hours: 24,
  host_download: false,
};

const EMPTY_MANUAL: ManualNodeFormState = {
  name: "",
  type: "socks5",
  server: "",
  port: "1080",
  username: "",
  password: "",
  sshAuth: "password",
  privateKey: "",
  passphrase: "",
  hostKey: "",
};

const PROXY_CONNECTIONS_KEY = [...queryKeys.proxy(), "connections"] as const;
const PROXY_LOGS_KEY = [...queryKeys.proxy(), "logs"] as const;

const formatBytes = (value: number | undefined): string => {
  const n = Math.max(0, Number(value) || 0);
  if (n < 1024) return `${n.toFixed(0)} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KiB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MiB`;
  return `${(n / 1024 ** 3).toFixed(2)} GiB`;
};

function usageLabel(raw: string | undefined): string {
  const entries = (raw || "")
    .split(";")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const idx = entry.indexOf("=");
      return idx === -1
        ? ([entry, ""] as const)
        : ([entry.slice(0, idx), entry.slice(idx + 1)] as const);
    });
  const values = Object.fromEntries(entries);
  const used = Number(values.upload || 0) + Number(values.download || 0);
  return [
    values.total ? `${formatBytes(used)} / ${formatBytes(Number(values.total))}` : "",
    Number(values.expire) > 0
      ? `到期 ${new Date(Number(values.expire) * 1000).toLocaleDateString()}`
      : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const TABS: ReadonlyArray<readonly [ProxyTab, string]> = [
  ["nodes", "节点"],
  ["sources", "订阅"],
  ["connections", "连接"],
  ["diagnostics", "诊断"],
];

const SOURCE_MODES: ReadonlyArray<readonly [SourceMode, string]> = [
  ["url", "订阅链接"],
  ["file", "本地 YAML"],
  ["manual", "手动节点"],
];

const TAB_BAR_CLASS =
  "proxy-tabs flex gap-1 border-b border-ds-hairline my-3 pb-2 [&_button]:min-h-[28px] [&_button]:border-0 [&_button]:bg-transparent [&_button]:text-muted [&_button]:px-3 [&_button]:py-1 [&_button]:text-sm [&_button]:rounded-pill [&_button]:cursor-pointer [&_button:hover:not(:disabled)]:text-strong [&_button:hover:not(:disabled)]:bg-hover [&_button[aria-selected='true']]:text-strong [&_button[aria-selected='true']]:font-semibold [&_button[aria-selected='true']]:bg-selected [&_button.selected]:text-strong [&_button.selected]:font-semibold [&_button.selected]:bg-selected";

const IMPORT_LABEL_CLASS = "flex flex-col gap-[5px] text-sm font-medium mb-3 text-ink";

/** Manages proxy subscriptions, multi-hop chains, latency checks, live connections, and diagnostics. */
export function ProxySettings({
  status,
  onApplied,
  onConfirm,
  onDirty,
  initializing = false,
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

  const proxyQuery = useQuery<ProxyView>(
    {
      queryKey: queryKeys.proxy(),
      queryFn: ({ signal }) => api<ProxyView>("/proxy", undefined, undefined, {}, { signal }),
      refetchInterval: 4000,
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
      queryFn: ({ signal }) =>
        api<ProxyConnectionsView>("/proxy/connections", undefined, undefined, {}, { signal }),
      refetchInterval: 3000,
    },
    activeQueryClient,
  );

  const logsQuery = useQuery<ProxyLogsView>(
    {
      queryKey: PROXY_LOGS_KEY,
      enabled: Boolean(proxy) && tab === "diagnostics",
      queryFn: ({ signal }) =>
        api<ProxyLogsView>("/proxy/logs", undefined, undefined, {}, { signal }),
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
        const job = await api<{ id?: string }>(`/proxy/${action}`, input);
        let current: ProxySettingsStatus["job"] = null;
        do {
          await new Promise((resolve) => setTimeout(resolve, 500));
          current = (await api<ProxySettingsStatus>("/status")).job ?? null;
          if (current?.id !== job.id) {
            throw new Error("操作已被其他任务替代，请查看当前状态");
          }
        } while (current?.running);
        portDirty.current = false;
        const updated = await api<ProxyView>("/proxy");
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
              const result = await api<{ delay: number }>("/proxy/delay", {
                node_id: id,
              });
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
  const manualSSH = manual.type === "ssh";
  const manualPortNum = Number(manual.port);
  const manualValid = Boolean(
    manual.name.trim() &&
      manual.server.trim() &&
      Number.isInteger(manualPortNum) &&
      manualPortNum > 0 &&
      manualPortNum <= 65535 &&
      (!manualSSH ||
        (manual.username.trim() &&
          (manual.sshAuth === "password"
            ? manual.password
            : manual.privateKey.includes("PRIVATE KEY")))),
  );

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
      if (!manualValid) return;
      const node: Record<string, unknown> = {
        name: manual.name.trim(),
        type: manual.type,
        server: manual.server.trim(),
        port: Number(manual.port),
        username: manual.username.trim(),
      };
      if (manual.type === "ssh" && manual.sshAuth === "private-key") {
        node["private-key"] = manual.privateKey;
        if (manual.passphrase) {
          node["private-key-passphrase"] = manual.passphrase;
        }
      } else {
        node.password = manual.password;
      }
      if (manual.type === "ssh" && manual.hostKey.trim()) {
        node["host-key"] = manual.hostKey
          .split(/\r?\n/)
          .map((key) => key.trim())
          .filter(Boolean);
      }
      value = {
        ...form,
        name: form.name || (node.name as string),
        url: "",
        content: JSON.stringify({ proxies: [node] }),
        interval_hours: 0,
      };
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
  const updateHop = (index: number, id: string) =>
    setRouteDraft(route.map((current, i) => (i === index ? id : current)));
  const nodes = allNodes.filter(
    (n) =>
      (!source || n.sourceID === source) &&
      `${n.name} ${n.source} ${n.type}`.toLowerCase().includes(search.toLowerCase()),
  );
  const exitHopId = route.at(-1) ?? "";
  const transitHopIds = route.slice(0, -1);

  return (
    <div className="proxy-manager mb-3.5 [&_input[type='checkbox']]:accent-accent [&_input[type='radio']]:accent-accent">
      <div className={SECTION_TITLE}>
        <h3>内置代理</h3>
      </div>

      <div className="proxy-summary flex items-center gap-2.5 px-4 py-3 border border-ds-card-border rounded-lg bg-ds-card my-2 [&>svg]:flex-none [&>svg]:text-muted">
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
          <span className="proxy-summary-meta text-xs text-muted [overflow-wrap:anywhere]">
            {proxy.active ? (proxy.running ? "核心运行中" : "核心未就绪") : "待选定应用"} · 端口{" "}
            {proxy.port}
            {proxy.active && status.location
              ? ` · ${status.location.ip} (${status.location.country})`
              : ""}
          </span>
        </div>
        <span
          className={`proxy-badge px-2 py-0.5 rounded-pill text-xs whitespace-nowrap ${
            proxy.network_open
              ? "online text-success bg-[color-mix(in_srgb,var(--success)_12%,transparent)]"
              : "bg-[color-mix(in_srgb,currentColor_7%,transparent)]"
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
        {TABS.map(([id, label]) => (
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
        <>
          {allNodes.length > 0 && (
            <section
              className="proxy-route border border-ds-card-border rounded-lg px-4 py-3.5 mb-3 bg-ds-card"
              aria-labelledby="proxy-route-title"
            >
              <div className="proxy-route-heading flex justify-between items-center gap-2 max-[640px]:items-start max-[640px]:flex-col">
                <h4 id="proxy-route-title" className="m-0 text-base font-semibold">
                  连接链路
                </h4>
                <fieldset
                  className="proxy-route-mode inline-flex min-w-0 m-0 shrink-0 gap-0.5 p-[3px] bg-paper border border-ds-card-border rounded-pill"
                  aria-label="连接方式"
                >
                  <button
                    type="button"
                    className="min-h-[22px] border-0 rounded-pill px-2.5 py-0.5 text-xs cursor-pointer disabled:cursor-default aria-pressed:bg-selected aria-pressed:text-strong aria-pressed:font-semibold aria-pressed:shadow-xs not-aria-pressed:bg-transparent not-aria-pressed:text-muted"
                    aria-pressed={route.length === 1}
                    disabled={busy}
                    onClick={() => setRouteDraft([exitHopId])}
                  >
                    单节点
                  </button>
                  <button
                    type="button"
                    className="min-h-[22px] border-0 rounded-pill px-2.5 py-0.5 text-xs cursor-pointer disabled:cursor-default aria-pressed:bg-selected aria-pressed:text-strong aria-pressed:font-semibold aria-pressed:shadow-xs not-aria-pressed:bg-transparent not-aria-pressed:text-muted"
                    aria-pressed={route.length > 1}
                    disabled={busy}
                    onClick={() => {
                      if (route.length === 1) {
                        setRouteDraft(["", route[0] ?? ""]);
                      }
                    }}
                  >
                    链式代理
                  </button>
                </fieldset>
              </div>

              <ol className="proxy-route-hops list-none p-0 my-2 mx-0">
                {route.map((id, index) => {
                  const final = index === route.length - 1;
                  const label = final
                    ? "最终出口"
                    : `中转节点${route.length > 2 ? ` ${index + 1}` : ""}`;
                  const hopKey = final ? "exit" : `transit-${index + 1}`;
                  return (
                    <li
                      key={hopKey}
                      className={`proxy-route-hop flex items-end gap-2 relative pb-2 last:pb-0 animate-[proxy-hop-in_120ms_ease-out] motion-reduce:animate-none ${
                        final ? "is-exit" : ""
                      }`}
                    >
                      {route.length > 1 && (
                        <span
                          className={`proxy-hop-number grid place-items-center w-5 h-5 mb-[5px] flex-none border rounded-full text-xs ${
                            final ? "bg-strong border-strong text-paper" : "border-line text-muted"
                          }`}
                          aria-hidden="true"
                        >
                          {index + 1}
                        </span>
                      )}
                      <div className="proxy-hop-control flex-1 min-w-0 [&_.inline-select]:block [&_.inline-select]:w-full [&_.inline-select-trigger]:w-full [&_.inline-select-trigger]:text-left [&_.inline-select-trigger]:h-[30px] [&_.inline-select-trigger]:border [&_.inline-select-trigger]:border-ds-card-border [&_.inline-select-trigger]:rounded-sm [&_.inline-select-trigger]:bg-input [&_.inline-select-trigger]:text-ink [&_.inline-select-trigger]:px-2 [&_.inline-select-trigger]:py-1 [&_.inline-select-trigger]:text-sm [&_.inline-select-trigger]:font-normal">
                        <label
                          htmlFor={`proxy-hop-${index}`}
                          className="block mt-0 mx-0 mb-[3px] text-xs font-medium text-muted"
                        >
                          {label}
                        </label>
                        <InlineSelect
                          id={`proxy-hop-${index}`}
                          aria-label={label}
                          value={id}
                          disabled={busy}
                          onValueChange={(next) => updateHop(index, next)}
                        >
                          <option value="" disabled>
                            请选择{label}
                          </option>
                          {Boolean(id) && !allNodes.some((n) => n.id === id) && (
                            <option value={id} disabled>
                              节点已被移除，请重新选择
                            </option>
                          )}
                          {proxy.sources.map((src) => (
                            <optgroup key={src.id} label={src.name}>
                              {src.nodes.map((n) => (
                                <option
                                  key={n.id}
                                  value={n.id}
                                  disabled={route.some((hop, i) => i !== index && hop === n.id)}
                                >
                                  {n.name}
                                </option>
                              ))}
                            </optgroup>
                          ))}
                        </InlineSelect>
                      </div>
                      {!final && (
                        <button
                          className={`${BTN_ICON} proxy-hop-remove flex-none mb-0.5`}
                          type="button"
                          disabled={busy}
                          aria-label={`移除${label}`}
                          title={`移除${label}`}
                          onClick={() => setRouteDraft(route.filter((_, i) => i !== index))}
                        >
                          <X size={14} />
                        </button>
                      )}
                    </li>
                  );
                })}
              </ol>

              {route.length > 1 && route.length < allNodes.length && (
                <button
                  type="button"
                  className={`${BTN_BASE} proxy-route-add ml-7 mb-2`}
                  disabled={busy || route.length >= allNodes.length}
                  onClick={() => setRouteDraft([...route.slice(0, -1), "", exitHopId])}
                >
                  <Plus size={13} />
                  添加中转
                </button>
              )}

              {route.length > 1 && (
                <section
                  className="proxy-route-preview flex items-center flex-wrap gap-[5px] border-t border-line pt-2 mb-2 text-xs text-muted [overflow-wrap:anywhere]"
                  aria-label="待应用链路"
                >
                  <Route size={13} aria-hidden="true" />
                  <span>Lady Box</span>
                  {(() => {
                    const seen = new Map<string, number>();
                    return route.map((id) => {
                      const base = id || "empty";
                      const occurrence = (seen.get(base) ?? 0) + 1;
                      seen.set(base, occurrence);
                      return (
                        <Fragment key={`preview-${base}#${occurrence}`}>
                          <ArrowRight size={11} aria-hidden="true" />
                          <strong className="text-strong font-medium">{routeName(id)}</strong>
                        </Fragment>
                      );
                    });
                  })()}
                  <ArrowRight size={11} aria-hidden="true" />
                  <span>目标网站</span>
                </section>
              )}

              <div className="proxy-route-actions flex justify-between items-center gap-2 pt-2 border-t border-line max-[640px]:items-start max-[640px]:flex-col">
                <span aria-live="polite" className="text-muted text-xs">
                  {routeChanged ? "有未应用的代理修改" : ""}
                </span>
                <div className="flex gap-1.5 shrink-0 max-[640px]:w-full">
                  {routeDraft !== null && (
                    <button
                      type="button"
                      className={BTN_BASE}
                      disabled={busy}
                      onClick={() => setRouteDraft(null)}
                    >
                      撤销修改
                    </button>
                  )}
                  <button
                    type="button"
                    className={routeChanged || !proxy.active ? BTN_PRIMARY : BTN_BASE}
                    disabled={busy || !proxy.core_available || !routeValid}
                    onClick={() => void applyRoute(route)}
                  >
                    {pending === "route" ? (
                      <LoaderCircle size={13} className="spin" />
                    ) : !routeChanged && proxy.active ? (
                      <RefreshCw size={13} />
                    ) : (
                      <Check size={13} />
                    )}
                    {routeChanged || !proxy.active ? "应用代理" : "重新应用"}
                  </button>
                </div>
              </div>

              {proxy.route_error && (
                <p role="alert" className="proxy-source-error text-xs text-danger block mt-1">
                  <SafetyMessage message={proxy.route_error} />
                </p>
              )}
              {activeError && (
                <div role="alert" className={ERROR_BANNER}>
                  <SafetyMessage message={activeError} />
                </div>
              )}
            </section>
          )}

          <div className="proxy-toolbar flex items-center gap-1.5 my-2 flex-wrap [&_.inline-select]:max-w-[150px]">
            <label className="proxy-search flex flex-row flex-1 min-w-[140px] items-center gap-1.5 m-0 px-3 h-[30px] border border-ds-card-border rounded-pill bg-ds-control-bg text-muted focus-within:border-focus focus-within:bg-paper">
              <Search size={13} />
              <input
                aria-label="搜索节点"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜索节点、来源或协议"
                className="flex-1 min-w-0 h-full border-0 p-0 m-0 bg-transparent shadow-none text-sm text-ink outline-none placeholder:text-muted"
              />
            </label>
            {proxy.sources.length > 0 && (
              <InlineSelect
                aria-label="节点来源"
                value={source}
                onValueChange={(next) => setSource(next)}
              >
                <option value="">全部来源</option>
                {proxy.sources.map((src) => (
                  <option key={src.id} value={src.id}>
                    {src.name}
                  </option>
                ))}
              </InlineSelect>
            )}
            <button
              type="button"
              className={BTN_BASE}
              disabled={busy || !proxy.running || !nodes.length}
              title="检测 HTTP 往返延迟"
              onClick={() => void measure(nodes.map((n) => n.id))}
            >
              <Activity size={13} />
              测速
            </button>
            {allNodes.length > 0 && (
              <button
                type="button"
                className={BTN_BASE}
                disabled={busy}
                onClick={() => {
                  setTab("sources");
                  setForm({ ...EMPTY_FORM });
                  setMode("url");
                }}
              >
                <Plus size={13} />
                添加来源
              </button>
            )}
          </div>

          {!allNodes.length ? (
            <div className="proxy-empty flex flex-col items-center justify-center py-5 px-3.5 gap-1.5 border border-dashed border-ds-card-border rounded-lg text-center [&_p]:text-xs [&_p]:text-muted [&_p]:m-0">
              <Download size={20} />
              <strong>添加第一份节点来源</strong>
              <button
                type="button"
                className={BTN_PRIMARY}
                onClick={() => {
                  setTab("sources");
                  setForm({ ...EMPTY_FORM });
                  setMode("url");
                }}
              >
                <Plus size={14} />
                添加来源
              </button>
            </div>
          ) : (
            <div className="proxy-node-list max-h-[280px] overflow-y-auto border border-ds-card-border rounded-lg bg-paper">
              {nodes.map((n) => {
                const isSelectedExit = n.id === exitHopId;
                const isTransit = transitHopIds.includes(n.id);
                return (
                  <div
                    className={`proxy-node flex items-center border-b border-ds-hairline last:border-b-0 pr-1.5 gap-1.5 ${
                      isSelectedExit ? "selected bg-ds-brand-soft" : ""
                    }`}
                    key={n.id}
                  >
                    <button
                      type="button"
                      className="proxy-node-choice flex justify-start items-center gap-2 flex-1 min-w-0 min-h-[32px] py-1 px-2.5 border-0 rounded-none bg-transparent text-left text-inherit cursor-pointer enabled:hover:bg-hover disabled:cursor-default"
                      disabled={busy || !proxy.core_available || isTransit}
                      title={isTransit ? "此节点已用作中转" : "选为最终出口，点击应用代理后生效"}
                      onClick={() => updateHop(route.length - 1, n.id)}
                      aria-pressed={isSelectedExit}
                      aria-label={`选择节点 ${n.name}`}
                    >
                      <span
                        className={`proxy-radio w-3.5 h-3.5 border rounded-full shrink-0 grid place-items-center ${
                          isSelectedExit
                            ? "bg-focus border-focus text-accent-ink"
                            : "border-[color-mix(in_srgb,currentColor_32%,transparent)]"
                        }`}
                      >
                        {isSelectedExit && <Check size={10} />}
                      </span>
                      <strong className="proxy-node-name text-sm font-medium text-strong overflow-hidden text-ellipsis whitespace-nowrap">
                        {n.name}
                      </strong>
                      <small className="proxy-node-meta ml-auto text-muted text-xs whitespace-nowrap max-[640px]:hidden">
                        {n.source} · {n.type.toUpperCase()}
                      </small>
                    </button>
                    {savedRoute.includes(n.id) && (
                      <span className="proxy-node-role py-px px-1.5 rounded-pill bg-chrome text-muted text-2xs whitespace-nowrap">
                        {n.id === proxy.selected ? "出口" : "中转"}
                      </span>
                    )}
                    <span className="proxy-delay text-xs text-muted tabular-nums whitespace-nowrap min-w-[38px] text-right">
                      {delays[n.id] || "—"}
                    </span>
                    <button
                      type="button"
                      className={`${BTN_ICON} proxy-speed-btn w-6 h-6 flex-none`}
                      aria-label={`测速 ${n.name}`}
                      title="检测此节点的 HTTP 往返延迟"
                      disabled={busy || !proxy.running}
                      onClick={() => void measure([n.id])}
                    >
                      <Activity size={13} />
                    </button>
                  </div>
                );
              })}
              {!nodes.length && (
                <p className={`${FIELD_HELP} proxy-no-match p-3 m-0 text-center`}>
                  没有符合搜索条件的节点。
                </p>
              )}
            </div>
          )}
        </>
      )}

      {tab === "sources" && (
        <>
          <div className="proxy-toolbar flex items-center gap-1.5 my-2 flex-wrap">
            <span className="mr-auto text-muted text-xs">
              {proxy.sources.length} 个来源 · {allNodes.length} 个节点
            </span>
            <label className="check-line proxy-host-refresh inline-flex items-center gap-[5px] text-xs text-muted">
              <input
                type="checkbox"
                checked={hostRefresh}
                onChange={(e) => setHostRefresh(e.target.checked)}
              />
              手动更新走主机网络
            </label>
            <button
              type="button"
              className={BTN_BASE}
              disabled={busy}
              onClick={() => {
                setForm({ ...EMPTY_FORM });
                setMode("url");
              }}
            >
              <Plus size={13} />
              添加来源
            </button>
          </div>

          {proxy.sources.map((src) => {
            const usage = usageLabel(src.usage);
            return (
              <div
                className="proxy-source flex items-center gap-2.5 py-2.5 border-b border-ds-hairline"
                key={src.id}
              >
                <div className="flex-1 min-w-0 [overflow-wrap:anywhere]">
                  <strong className="block text-base text-strong">{src.name}</strong>
                  <small className="block text-muted text-xs mt-0.5">
                    {src.remote ? src.host : "本地导入"} · {src.nodes.length} 节点 ·{" "}
                    {src.interval_hours && src.remote
                      ? `每 ${src.interval_hours}h 更新`
                      : "手动更新"}
                    {" · "}更新于 {new Date(src.updated_at).toLocaleString()}
                    {usage && ` · ${usage}`}
                  </small>
                  {src.error && (
                    <span className="proxy-source-error text-xs text-danger block mt-1">
                      {src.error}
                    </span>
                  )}
                  {src.skipped && src.skipped.length > 0 && (
                    <details className="proxy-source-skipped mt-1 text-xs leading-[1.5]">
                      <summary className="cursor-pointer text-muted">
                        已导入 {src.nodes.length} 个节点，跳过 {src.skipped.length} 个 · 查看原因
                      </summary>
                      <ul className="mt-1 mb-0 pl-[18px]">
                        {src.skipped.map((issue) => (
                          <li key={issue.index}>
                            第 {issue.index} 个节点
                            {issue.name && `「${issue.name}」`}
                            {issue.type && `（${issue.type}）`}：{issue.reason}
                          </li>
                        ))}
                      </ul>
                    </details>
                  )}
                </div>
                <div className="proxy-source-actions flex gap-0.5">
                  {src.remote && (
                    <button
                      type="button"
                      className={BTN_ICON}
                      disabled={busy}
                      aria-label={`更新 ${src.name}`}
                      onClick={() =>
                        mutate("refresh", {
                          id: src.id,
                          host_download: hostRefresh,
                        })
                      }
                    >
                      <RefreshCw size={13} />
                    </button>
                  )}
                  <button
                    type="button"
                    className={BTN_ICON}
                    disabled={busy}
                    aria-label={`编辑 ${src.name}`}
                    onClick={() => {
                      setForm({
                        ...EMPTY_FORM,
                        id: src.id,
                        name: src.name,
                        interval_hours: src.interval_hours ?? 24,
                        remote: src.remote,
                      });
                      setMode("url");
                    }}
                  >
                    <Pencil size={13} />
                  </button>
                  <button
                    type="button"
                    className={BTN_ICON}
                    disabled={busy}
                    aria-label={`删除 ${src.name}`}
                    onClick={async () => {
                      if (
                        await onConfirm({
                          title: `删除来源“${src.name}”？`,
                          body: src.nodes.some((n) => n.id === proxy.selected)
                            ? "当前节点来自此来源。删除后 Lady Box 会保持离线，直到你选择其他节点。"
                            : "将移除此来源及其节点，本地项目文件不受影响。",
                          confirm: "删除来源",
                        })
                      ) {
                        mutate("delete", { id: src.id });
                      }
                    }}
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              </div>
            );
          })}

          {form && (
            <div className="proxy-import mt-2.5 px-4 py-3.5 border border-ds-card-border rounded-lg bg-ds-card [&_.proxy-tabs]:mt-0 [&_.inline-select-trigger]:h-[30px] [&_.inline-select-trigger]:border [&_.inline-select-trigger]:border-ds-card-border [&_.inline-select-trigger]:rounded-sm [&_.inline-select-trigger]:bg-input [&_.inline-select-trigger]:text-ink [&_.inline-select-trigger]:px-2 [&_.inline-select-trigger]:py-1 [&_.inline-select-trigger]:text-sm [&_.inline-select-trigger]:font-normal">
              <h4 className="mt-0 mx-0 mb-2 text-md">{form.id ? "编辑来源" : "添加节点来源"}</h4>
              {!form.id && (
                <div className={TAB_BAR_CLASS}>
                  {SOURCE_MODES.map(([id, label]) => (
                    <button
                      type="button"
                      key={id}
                      className={mode === id ? "selected" : ""}
                      onClick={() => {
                        setMode(id);
                        setForm((old) => (old ? { ...old, content: "", url: "" } : old));
                      }}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              )}

              <label className={IMPORT_LABEL_CLASS}>
                来源名称
                <input
                  value={form.name}
                  maxLength={100}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                  placeholder="例如：日常代理"
                  className={`${INPUT_BASE} w-full h-[30px] px-2 py-1 text-sm font-normal`}
                />
              </label>

              {mode === "url" && (!form.id || form.remote) && (
                <>
                  <div className="field-row grid grid-cols-2 gap-3 max-[560px]:grid-cols-1">
                    <label className={IMPORT_LABEL_CLASS}>
                      {form.id ? "新订阅链接（留空保留）" : "订阅链接"}
                      <input
                        value={form.url}
                        type="url"
                        autoComplete="off"
                        onChange={(e) => setForm({ ...form, url: e.target.value })}
                        placeholder="https://…"
                        className={`${INPUT_BASE} w-full h-[30px] px-2 py-1 text-sm font-normal`}
                      />
                    </label>
                    <div className={IMPORT_LABEL_CLASS}>
                      <span>自动更新间隔</span>
                      <InlineSelect
                        aria-label="自动更新间隔"
                        value={form.interval_hours}
                        onValueChange={(next) => setForm({ ...form, interval_hours: Number(next) })}
                      >
                        {[
                          [0, "仅手动更新"],
                          [1, "每小时"],
                          [6, "每 6 小时"],
                          [24, "每天"],
                          [168, "每周"],
                        ].map(([v, label]) => (
                          <option value={v} key={v}>
                            {label}
                          </option>
                        ))}
                      </InlineSelect>
                    </div>
                  </div>
                  {!form.id && (
                    <label className="check-line inline-flex items-center gap-2 text-sm text-ink">
                      <input
                        type="checkbox"
                        checked={form.host_download}
                        onChange={(e) => setForm({ ...form, host_download: e.target.checked })}
                      />
                      通过主机网络下载这份订阅（首次尚未配置代理时勾选）
                    </label>
                  )}
                </>
              )}

              {mode === "file" && !form.id && (
                <ProxyYAMLInput
                  content={form.content}
                  disabled={busy}
                  onReadingChange={setReadingFile}
                  onContentChange={(content) => setForm((old) => (old ? { ...old, content } : old))}
                  onFileRead={(value, content) =>
                    setForm((old) =>
                      old
                        ? {
                            ...old,
                            content,
                            name: old.name || value.name.replace(/\.[^.]+$/, "").slice(0, 100),
                            interval_hours: 0,
                          }
                        : old,
                    )
                  }
                />
              )}

              {mode === "manual" && !form.id && (
                <>
                  <div className="field-row grid grid-cols-2 gap-3 max-[560px]:grid-cols-1">
                    <label className={IMPORT_LABEL_CLASS}>
                      节点名称
                      <input
                        value={manual.name}
                        onChange={(e) => setManual({ ...manual, name: e.target.value })}
                        className={`${INPUT_BASE} w-full h-[30px] px-2 py-1 text-sm font-normal`}
                      />
                    </label>
                    <div className={IMPORT_LABEL_CLASS}>
                      <span>协议</span>
                      <InlineSelect
                        aria-label="协议"
                        value={manual.type}
                        onValueChange={(next) => {
                          const nextType = next as ManualNodeFormState["type"];
                          setManual({
                            ...manual,
                            type: nextType,
                            port:
                              manual.port === (manualSSH ? "22" : "1080")
                                ? nextType === "ssh"
                                  ? "22"
                                  : "1080"
                                : manual.port,
                          });
                        }}
                      >
                        <option value="socks5">SOCKS5</option>
                        <option value="http">HTTP CONNECT</option>
                        <option value="ssh">SSH</option>
                      </InlineSelect>
                    </div>
                  </div>

                  <div className="field-row grid grid-cols-2 gap-3 max-[560px]:grid-cols-1">
                    <label className={IMPORT_LABEL_CLASS}>
                      服务器
                      <input
                        value={manual.server}
                        onChange={(e) => setManual({ ...manual, server: e.target.value })}
                        placeholder="域名或 IP"
                        className={`${INPUT_BASE} w-full h-[30px] px-2 py-1 text-sm font-normal`}
                      />
                    </label>
                    <label className={IMPORT_LABEL_CLASS}>
                      端口
                      <input
                        type="number"
                        min="1"
                        max="65535"
                        value={manual.port}
                        onChange={(e) => setManual({ ...manual, port: e.target.value })}
                        className={`${INPUT_BASE} w-full h-[30px] px-2 py-1 text-sm font-normal`}
                      />
                    </label>
                  </div>

                  {manualSSH && (
                    <div className={IMPORT_LABEL_CLASS}>
                      <span>认证方式</span>
                      <InlineSelect
                        aria-label="认证方式"
                        value={manual.sshAuth}
                        onValueChange={(next) => {
                          const nextAuth = next as ManualNodeFormState["sshAuth"];
                          setManual({
                            ...manual,
                            sshAuth: nextAuth,
                            ...(nextAuth !== manual.sshAuth
                              ? { password: "", privateKey: "", passphrase: "" }
                              : {}),
                          });
                        }}
                      >
                        <option value="password">密码</option>
                        <option value="private-key">私钥</option>
                      </InlineSelect>
                    </div>
                  )}

                  <div className="field-row grid grid-cols-2 gap-3 max-[560px]:grid-cols-1">
                    <label className={IMPORT_LABEL_CLASS}>
                      {manualSSH ? "用户名（必填）" : "用户名"}
                      <input
                        value={manual.username}
                        autoComplete="off"
                        onChange={(e) => setManual({ ...manual, username: e.target.value })}
                        className={`${INPUT_BASE} w-full h-[30px] px-2 py-1 text-sm font-normal`}
                      />
                    </label>
                    {(!manualSSH || manual.sshAuth === "password") && (
                      <label className={IMPORT_LABEL_CLASS}>
                        {manualSSH ? "密码（必填）" : "密码"}
                        <input
                          type="password"
                          value={manual.password}
                          autoComplete="new-password"
                          onChange={(e) => setManual({ ...manual, password: e.target.value })}
                          className={`${INPUT_BASE} w-full h-[30px] px-2 py-1 text-sm font-normal`}
                        />
                      </label>
                    )}
                  </div>

                  {manualSSH && (
                    <>
                      {manual.sshAuth === "private-key" && (
                        <>
                          <label className={IMPORT_LABEL_CLASS}>
                            私钥内容（必填）
                            <textarea
                              aria-label="私钥内容（必填）"
                              value={manual.privateKey}
                              rows={5}
                              spellCheck={false}
                              autoComplete="off"
                              autoCapitalize="none"
                              onChange={(e) =>
                                setManual({
                                  ...manual,
                                  privateKey: e.target.value,
                                })
                              }
                              placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                              className={`${TEXTAREA_BASE} w-full resize-y px-2.5 py-2 font-mono text-[11.5px] leading-[1.5]`}
                            />
                          </label>
                          <label className={IMPORT_LABEL_CLASS}>
                            私钥口令（可选）
                            <input
                              type="password"
                              value={manual.passphrase}
                              autoComplete="new-password"
                              onChange={(e) =>
                                setManual({
                                  ...manual,
                                  passphrase: e.target.value,
                                })
                              }
                              className={`${INPUT_BASE} w-full h-[30px] px-2 py-1 text-sm font-normal`}
                            />
                          </label>
                        </>
                      )}
                      <label className={IMPORT_LABEL_CLASS}>
                        服务器公钥（可选，建议填写）
                        <textarea
                          aria-label="服务器公钥（可选，建议填写）"
                          value={manual.hostKey}
                          rows={2}
                          spellCheck={false}
                          autoCapitalize="none"
                          onChange={(e) => setManual({ ...manual, hostKey: e.target.value })}
                          placeholder="ssh-ed25519 AAAA…"
                          className={`${TEXTAREA_BASE} w-full resize-y px-2.5 py-2 font-mono text-[11.5px] leading-[1.5]`}
                        />
                      </label>
                    </>
                  )}
                </>
              )}

              <div className="proxy-form-actions flex justify-end gap-1.5 mt-2.5">
                <button
                  type="button"
                  className={BTN_BASE}
                  disabled={busy}
                  onClick={() => {
                    setForm(null);
                    setManual(EMPTY_MANUAL);
                  }}
                >
                  取消
                </button>
                <button
                  type="button"
                  className={BTN_PRIMARY}
                  disabled={
                    busy ||
                    readingFile ||
                    (!form.id &&
                      (mode === "url"
                        ? !form.url || !form.name
                        : mode === "file"
                          ? !form.content.trim() || !form.name
                          : !manualValid))
                  }
                  onClick={submit}
                >
                  {form.id ? "保存来源" : "导入并验证"}
                </button>
              </div>
            </div>
          )}
        </>
      )}

      {tab === "connections" && (
        <>
          <div className="proxy-metrics grid grid-cols-2 gap-2.5 border border-ds-card-border bg-ds-card px-3.5 py-3 mb-2.5 rounded-lg text-xs tabular-nums [&_strong]:text-md [&_strong]:font-semibold [&_strong]:text-strong [&_strong]:mx-1 [&_small]:text-muted">
            <span>
              上传 <strong>{formatBytes(rates.up)}/s</strong>{" "}
              <small>累计 {formatBytes(connections.uploadTotal)}</small>
            </span>
            <span>
              下载 <strong>{formatBytes(rates.down)}/s</strong>{" "}
              <small>累计 {formatBytes(connections.downloadTotal)}</small>
            </span>
          </div>
          <div className="proxy-node-list max-h-[280px] overflow-y-auto border border-ds-card-border rounded-lg bg-paper">
            {connections.connections.map((conn) => (
              <div
                className="proxy-connection flex items-center justify-between py-1.5 px-2.5 border-b border-ds-hairline last:border-b-0 text-xs gap-2 [overflow-wrap:anywhere] [&_small]:text-muted [&_small]:ml-1.5"
                key={conn.id}
              >
                <span>
                  {conn.host}:{conn.port} <small>{conn.network}</small>
                </span>
                <small>
                  ↑ {formatBytes(conn.upload)} · ↓ {formatBytes(conn.download)}
                </small>
              </div>
            ))}
            {!connections.connections.length && (
              <p className="proxy-empty flex flex-col items-center justify-center py-5 px-3.5 gap-1.5 border border-dashed border-ds-card-border rounded-lg text-center text-xs text-muted m-0">
                暂无活动连接
              </p>
            )}
          </div>
        </>
      )}

      {tab === "diagnostics" && (
        <>
          {proxy.version && <p className={FIELD_HELP}>核心 {proxy.version}</p>}
          <div
            className="proxy-diagnostics max-h-[200px] overflow-y-auto px-3 py-2.5 border border-ds-card-border rounded-md bg-ds-card font-mono text-[11px] leading-[1.55] mb-2.5 [overflow-wrap:anywhere]"
            role="log"
          >
            {(() => {
              const counts = new Map<string, number>();
              return logs.map((line) => {
                const count = (counts.get(line) ?? 0) + 1;
                counts.set(line, count);
                return <div key={`${line.slice(0, 48)}#${count}`}>{line}</div>;
              });
            })()}
          </div>
          <div className="proxy-port-row flex items-end flex-wrap gap-2.5">
            <label className="flex flex-col gap-[5px] text-sm font-medium mb-0 text-ink w-[140px]">
              独立代理端口
              <input
                type="number"
                min="1024"
                max="65535"
                value={port}
                onChange={(e) => {
                  portDirty.current = true;
                  setPort(e.target.value);
                }}
                className={`${INPUT_BASE} w-full h-[30px] px-2 py-1 text-sm font-normal`}
              />
            </label>
            <div className="proxy-toolbar flex items-center gap-1.5 m-0 flex-wrap">
              <button
                type="button"
                className={BTN_BASE}
                disabled={busy || !selected}
                onClick={async () => {
                  if (
                    Number(port) !== proxy.port &&
                    status.vm_running &&
                    !(await onConfirm({
                      title: "更换代理端口并重启环境？",
                      body: "端口变化需要重启环境，当前终端会结束。",
                      confirm: "更换并重启",
                    }))
                  ) {
                    return;
                  }
                  mutate("restart", { port: Number(port) });
                }}
              >
                <RefreshCw size={13} />
                应用端口并重启核心
              </button>
              <button
                type="button"
                className={BTN_BASE}
                disabled={busy || !proxy.running}
                onClick={() => mutate("stop")}
              >
                <Square size={13} />
                停止核心
              </button>
            </div>
          </div>
        </>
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
