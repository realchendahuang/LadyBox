import { InlineSelect } from "./inline-select";
import React, { useEffect, useRef, useState } from "react";
import {
  Download,
  Plus,
  Search,
  RefreshCw,
  Check,
  Activity,
  Server,
  Trash2,
  Pencil,
  LoaderCircle,
  Square,
  CircleHelp,
  ArrowRight,
  X,
  Route,
} from "lucide-react";
import { api } from "./api";
import { SafetyMessage } from "./safety-message";
import { ProxyYAMLInput } from "./proxy-yaml-input";
import "./proxy.css";

const bytes = (v) => {
  const n = Math.max(0, Number(v) || 0);
  if (n < 1024) return `${n.toFixed(0)} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KiB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MiB`;
  return `${(n / 1024 ** 3).toFixed(2)} GiB`;
};
function usageLabel(raw) {
  const values = Object.fromEntries(
    (raw || "").split(";").map((v) => v.trim().split("=")),
  );
  const used = Number(values.upload || 0) + Number(values.download || 0);
  return [
    values.total ? `${bytes(used)} / ${bytes(values.total)}` : "",
    Number(values.expire) > 0
      ? `到期 ${new Date(Number(values.expire) * 1000).toLocaleDateString()}`
      : "",
  ]
    .filter(Boolean)
    .join(" · ");
}
const emptyForm = {
  name: "",
  url: "",
  content: "",
  interval_hours: 24,
  host_download: false,
};
const emptyManual = {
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

export function ProxySettings({ status, onApplied, onConfirm, onDirty, initializing = false }) {
  const [proxy, setProxy] = useState(null),
    [tab, setTab] = useState("nodes"),
    [search, setSearch] = useState(""),
    [source, setSource] = useState(""),
    [form, setForm] = useState(null),
    [mode, setMode] = useState("url"),
    [error, setError] = useState(""),
    [pending, setPending] = useState(""),
    [notice, setNotice] = useState(""),
    [delays, setDelays] = useState({}),
    [connections, setConnections] = useState({ connections: [] }),
    [logs, setLogs] = useState([]),
    [port, setPort] = useState("17896"),
    [rates, setRates] = useState({ up: 0, down: 0 });
  const [manual, setManual] = useState(emptyManual);
  const [routeDraft, setRouteDraft] = useState(null);
  const [hostRefresh, setHostRefresh] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [readingFile, setReadingFile] = useState(false);
  const alive = useRef(true),
    loading = useRef(false),
    latest = useRef(null),
    measuring = useRef(false),
    portDirty = useRef(false);

  const reload = async () => {
    const value = await api("/proxy");
    if (alive.current) {
      setProxy(value);
      if (!portDirty.current) setPort(String(value.port));
    }
    return value;
  };

  useEffect(() => {
    alive.current = true;
    const tick = async () => {
      if (loading.current) return;
      loading.current = true;
      try {
        await reload();
      } catch (e) {
        if (alive.current) setError(e.message);
      } finally {
        loading.current = false;
      }
    };
    tick();
    const timer = setInterval(tick, 4000);
    return () => {
      alive.current = false;
      clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    if (tab !== "connections" && tab !== "diagnostics") return;
    let cancelled = false;
    const tick = async () => {
      try {
        if (tab === "diagnostics") {
          const result = await api("/proxy/logs");
          if (!cancelled) setLogs(result.lines);
        } else {
          const result = await api("/proxy/connections"),
            now = Date.now();
          if (cancelled) return;
          if (latest.current) {
            const seconds = (now - latest.current.time) / 1000;
            if (seconds > 0)
              setRates({
                up: Math.max(0, (result.uploadTotal - latest.current.uploadTotal) / seconds),
                down: Math.max(0, (result.downloadTotal - latest.current.downloadTotal) / seconds),
              });
          }
          latest.current = { ...result, time: now };
          setConnections(result);
        }
      } catch (e) {
        if (!cancelled) setError(e.message);
      }
    };
    tick();
    const timer = setInterval(tick, 3000);
    return () => {
      cancelled = true;
      clearInterval(timer);
      latest.current = null;
    };
  }, [tab]);

  const busy = Boolean(pending) || Boolean(status.job?.running);

  const mutate = async (action, input = {}) => {
    setError("");
    setNotice("");
    setPending(action);
    try {
      const job = await api(`/proxy/${action}`, input);
      let current;
      do {
        await new Promise((resolve) => setTimeout(resolve, 500));
        current = (await api("/status")).job;
        if (current.id !== job.id)
          throw new Error("操作已被其他任务替代，请查看当前状态");
      } while (current.running);
      portDirty.current = false;
      const updated = await reload();
      await onApplied();
      if (current.error) throw new Error(current.error);
      if (alive.current) {
        setForm(null);
        setManual(emptyManual);
        if (action === "route" || action === "select") setRouteDraft(null);
        const importedSource =
          action === "import"
            ? updated.sources.at(-1)
            : action === "refresh"
              ? updated.sources.find((source) => source.id === input.id)
              : null;
        setNotice(
          importedSource
            ? `已导入 ${importedSource.nodes.length} 个节点，跳过 ${importedSource.skipped?.length || 0} 个${importedSource.skipped?.length ? "；可在来源下查看跳过原因" : ""}`
            : current.message || "已完成",
        );
        setDelays({});
      }
    } catch (e) {
      if (alive.current) setError(e.message);
    } finally {
      if (alive.current) setPending("");
    }
  };

  const applyRoute = async (nodeIDs) => {
    if (
      !proxy.active &&
      status.vm_running &&
      !(await onConfirm({
        title: "启用内置代理并重启环境？",
        body: "首次启用或修改代理端口需要重启，当前终端会结束。后续只切换节点会保留终端进程，但网络连接会重新建立。",
        confirm: "启用并重启",
      }))
    )
      return;
    mutate("route", { node_ids: nodeIDs, port: Number(port) });
  };

  const measure = async (ids) => {
    if (measuring.current) return;
    measuring.current = true;
    setPending("delay");
    setError("");
    try {
      let index = 0;
      await Promise.all(
        Array.from({ length: Math.min(4, ids.length) }, async () => {
          while (index < ids.length && alive.current) {
            const id = ids[index++];
            try {
              const result = await api("/proxy/delay", { node_id: id });
              if (alive.current)
                setDelays((old) => ({ ...old, [id]: `${result.delay} ms` }));
            } catch {
              if (alive.current)
                setDelays((old) => ({ ...old, [id]: "不可用" }));
            }
          }
        }),
      );
    } finally {
      measuring.current = false;
      if (alive.current) setPending("");
    }
  };

  const submit = () => {
    let value = {
      id: form.id || "",
      name: form.name,
      url: form.url,
      content: form.content,
      interval_hours: form.interval_hours,
      host_download: form.host_download,
    };
    if (mode === "manual" && !form.id) {
      if (!manualValid) return;
      const node = {
        name: manual.name.trim(),
        type: manual.type,
        server: manual.server.trim(),
        port: Number(manual.port),
        username: manual.username.trim(),
      };
      if (manual.type === "ssh" && manual.sshAuth === "private-key") {
        node["private-key"] = manual.privateKey;
        if (manual.passphrase) node["private-key-passphrase"] = manual.passphrase;
      } else {
        node.password = manual.password;
      }
      if (manual.type === "ssh" && manual.hostKey.trim())
        node["host-key"] = manual.hostKey.split(/\r?\n/).map((key) => key.trim()).filter(Boolean);
      value = {
        ...form,
        name: form.name || node.name,
        url: "",
        content: JSON.stringify({ proxies: [node] }),
        interval_hours: 0,
      };
    }
    mutate(form.id ? "edit" : "import", value);
  };

  const savedRoute = proxy?.route?.length
    ? proxy.route
    : proxy?.selected
      ? [proxy.selected]
      : [""];
  const route = routeDraft ?? savedRoute;
  const routeChanged = JSON.stringify(route) !== JSON.stringify(savedRoute);
  const manualSSH = manual.type === "ssh";
  const manualValid = Boolean(
    manual.name.trim() && manual.server.trim() &&
    Number.isInteger(Number(manual.port)) && Number(manual.port) > 0 && Number(manual.port) <= 65535 &&
    (!manualSSH || (manual.username.trim() &&
      (manual.sshAuth === "password" ? manual.password : manual.privateKey.includes("PRIVATE KEY")))),
  );

  useEffect(() => {
    onDirty?.(routeChanged || (initializing && Boolean(form)));
    return () => onDirty?.(false);
  }, [onDirty, routeChanged, initializing, Boolean(form)]);

  if (!proxy)
    return <div className="proxy-loading" role={error ? "alert" : "status"}>{error || "正在读取代理配置…"}</div>;

  const allNodes = proxy.sources.flatMap((s) =>
    s.nodes.map((n) => ({ ...n, source: s.name, sourceID: s.id })),
  );
  const selected = allNodes.find((n) => n.id === proxy.selected);
  const routeValid =
    route.every((id) => allNodes.some((n) => n.id === id)) &&
    new Set(route).size === route.length;
  const routeName = (id) => allNodes.find((n) => n.id === id)?.name || "待选择";
  const updateHop = (index, id) =>
    setRouteDraft(route.map((current, i) => (i === index ? id : current)));
  const nodes = allNodes.filter(
    (n) =>
      (!source || n.sourceID === source) &&
      `${n.name} ${n.source} ${n.type}`
        .toLowerCase()
        .includes(search.toLowerCase()),
  );

  return (
    <div className="proxy-manager">
      <div className="section-title">
        <div className="proxy-heading">
          <h3>内置代理</h3>
          <button
            type="button"
            className="icon-button proxy-help-toggle"
            aria-label="代理使用说明"
            title={helpOpen ? "收起代理使用说明" : "查看代理使用说明"}
            aria-expanded={helpOpen}
            aria-controls="proxy-help"
            onClick={() => setHelpOpen((open) => !open)}
          >
            <CircleHelp size={15} aria-hidden="true" />
          </button>
        </div>
        <p>仅放行经所选节点转发的 IPv4 TCP 与加密 DNS，公网 UDP / IPv6 持续阻断。</p>
      </div>
      {helpOpen && (
        <section id="proxy-help" className="proxy-help" aria-labelledby="proxy-help-title">
          <h4 id="proxy-help-title">代理使用说明</h4>
          <ol className="proxy-help-steps">
            <li><strong>导入来源：</strong>在「订阅」添加 Clash/Mihomo HTTPS 订阅、本地 YAML 或 SOCKS5 / HTTP / SSH 手动节点（首次无可用代理时可勾选通过主机网络下载）。</li>
            <li><strong>启用链路：</strong>选择最终出口并点击「应用代理」；住宅 IP 需国内中转时切换「链式代理」前置中转节点。</li>
            <li><strong>核验放行：</strong>{initializing ? "点击「开始安装」完成安装与隔离检测。" : "以工作台联网检查通过为准，「测速」仅检测 HTTP 往返延迟。"}</li>
          </ol>
        </section>
      )}
      <div className="proxy-summary">
        <Server size={15} />
        <div className="proxy-summary-main">
          <strong>{selected ? `出口 · ${selected.name}` : "尚未配置代理节点"}</strong>
          {savedRoute.length > 1 && (
            <span className="proxy-current-route">链路：{savedRoute.map(routeName).join(" → ")}</span>
          )}
          <span className="proxy-summary-meta">
            {proxy.active ? (proxy.running ? "核心运行中" : "核心未就绪") : "待选定应用"} · 端口 {proxy.port}
            {proxy.active && status.location ? ` · ${status.location.ip} (${status.location.country})` : ""}
          </span>
        </div>
        <span className={`proxy-badge ${proxy.network_open ? "online" : ""}`}>
          {proxy.state_label}
        </span>
      </div>
      {!proxy.core_available && (
        <div role="alert" className="error-message">
          安装包缺少随附代理核心，请重新构建或安装完整 Lady Box 应用。
        </div>
      )}
      <div role="tablist" aria-label="代理管理" className="proxy-tabs">
        {[
          ["nodes", "节点"],
          ["sources", "订阅"],
          ["connections", "连接"],
          ["diagnostics", "诊断"],
        ].map(([id, label]) => (
          <button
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
            <section className="proxy-route" aria-labelledby="proxy-route-title">
              <div className="proxy-route-heading">
                <h4 id="proxy-route-title">连接链路</h4>
                <div className="proxy-route-mode" role="group" aria-label="连接方式">
                  <button
                    type="button"
                    aria-pressed={route.length === 1}
                    disabled={busy}
                    onClick={() => setRouteDraft([route.at(-1)])}
                  >
                    单节点
                  </button>
                  <button
                    type="button"
                    aria-pressed={route.length > 1}
                    disabled={busy}
                    onClick={() => {
                      if (route.length === 1) setRouteDraft(["", route[0]]);
                    }}
                  >
                    链式代理
                  </button>
                </div>
              </div>
              <ol className="proxy-route-hops">
                {route.map((id, index) => {
                  const final = index === route.length - 1;
                  const label = final
                    ? "最终出口"
                    : `中转节点${route.length > 2 ? ` ${index + 1}` : ""}`;
                  return (
                    <li key={index} className={`proxy-route-hop ${final ? "is-exit" : ""}`}>
                      {route.length > 1 && (
                        <span className="proxy-hop-number" aria-hidden="true">
                          {index + 1}
                        </span>
                      )}
                      <div className="proxy-hop-control">
                        <label htmlFor={`proxy-hop-${index}`}>{label}</label>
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
                          className="icon-button proxy-hop-remove"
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
                  className="proxy-route-add"
                  disabled={busy || route.length >= allNodes.length}
                  onClick={() => setRouteDraft([...route.slice(0, -1), "", route.at(-1)])}
                >
                  <Plus size={13} />
                  添加中转
                </button>
              )}
              {route.length > 1 && (
                <div className="proxy-route-preview" aria-label="待应用链路">
                  <Route size={13} aria-hidden="true" />
                  <span>Lady Box</span>
                  {route.map((id, index) => (
                    <React.Fragment key={index}>
                      <ArrowRight size={11} aria-hidden="true" />
                      <strong>{routeName(id)}</strong>
                    </React.Fragment>
                  ))}
                  <ArrowRight size={11} aria-hidden="true" />
                  <span>目标网站</span>
                </div>
              )}
              <div className="proxy-route-actions">
                <span aria-live="polite">
                  {routeChanged
                    ? "有未应用的代理修改"
                    : proxy.active
                      ? "当前配置已应用"
                      : "选择完成后应用代理"}
                </span>
                <div>
                  {routeDraft !== null && (
                    <button type="button" disabled={busy} onClick={() => setRouteDraft(null)}>
                      撤销修改
                    </button>
                  )}
                  <button
                    type="button"
                    className={routeChanged || !proxy.active ? "primary" : ""}
                    disabled={busy || !proxy.core_available || !routeValid}
                    onClick={() => applyRoute(route)}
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
                <p role="alert" className="proxy-source-error">
                  <SafetyMessage message={proxy.route_error} />
                </p>
              )}
              {error && (
                <div role="alert" className="error-message">
                  <SafetyMessage message={error} />
                </div>
              )}
            </section>
          )}
          <div className="proxy-toolbar">
            <label className="proxy-search">
              <Search size={13} />
              <input
                aria-label="搜索节点"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜索节点、来源或协议"
              />
            </label>
            {proxy.sources.length > 0 && (
              <InlineSelect
                aria-label="节点来源"
                value={source}
                onValueChange={(next) => setSource(next)}
              >
                <option value="">全部来源</option>
                {proxy.sources.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </InlineSelect>
            )}
            <button
              type="button"
              disabled={busy || !proxy.running || !nodes.length}
              title="检测 HTTP 往返延迟"
              onClick={() => measure(nodes.map((n) => n.id))}
            >
              <Activity size={13} />
              测速
            </button>
            {allNodes.length > 0 && (
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setTab("sources");
                  setForm({ ...emptyForm });
                  setMode("url");
                }}
              >
                <Plus size={13} />
                添加来源
              </button>
            )}
          </div>
          {!allNodes.length ? (
            <div className="proxy-empty">
              <Download size={20} />
              <strong>添加第一份节点来源</strong>
              <p>支持 Clash/Mihomo YAML 订阅、本地配置或手动节点。</p>
              <button
                type="button"
                className="primary"
                onClick={() => {
                  setTab("sources");
                  setForm({ ...emptyForm });
                  setMode("url");
                }}
              >
                <Plus size={14} />
                添加来源
              </button>
            </div>
          ) : (
            <div className="proxy-node-list">
              {nodes.map((n) => (
                <div
                  className={`proxy-node ${n.id === route.at(-1) ? "selected" : ""}`}
                  key={n.id}
                >
                  <button
                    type="button"
                    className="proxy-node-choice"
                    disabled={busy || !proxy.core_available || route.slice(0, -1).includes(n.id)}
                    title={route.slice(0, -1).includes(n.id) ? "此节点已用作中转" : "选为最终出口，点击应用代理后生效"}
                    onClick={() => updateHop(route.length - 1, n.id)}
                    aria-pressed={n.id === route.at(-1)}
                    aria-label={`选择节点 ${n.name}`}
                  >
                    <span className="proxy-radio">
                      {n.id === route.at(-1) && <Check size={10} />}
                    </span>
                    <strong className="proxy-node-name">{n.name}</strong>
                    <small className="proxy-node-meta">
                      {n.source} · {n.type.toUpperCase()}
                    </small>
                  </button>
                  {savedRoute.includes(n.id) && (
                    <span className="proxy-node-role">
                      {n.id === proxy.selected ? "出口" : "中转"}
                    </span>
                  )}
                  <span className="proxy-delay">{delays[n.id] || "—"}</span>
                  <button
                    type="button"
                    className="icon-button proxy-speed-btn"
                    aria-label={`测速 ${n.name}`}
                    title="检测此节点的 HTTP 往返延迟"
                    disabled={busy || !proxy.running}
                    onClick={() => measure([n.id])}
                  >
                    <Activity size={13} />
                  </button>
                </div>
              ))}
              {!nodes.length && <p className="field-help proxy-no-match">没有符合搜索条件的节点。</p>}
            </div>
          )}
        </>
      )}
      {tab === "sources" && (
        <>
          <div className="proxy-toolbar">
            <span>{proxy.sources.length} 个来源 · {allNodes.length} 个节点</span>
            <label className="check-line proxy-host-refresh">
              <input
                type="checkbox"
                checked={hostRefresh}
                onChange={(e) => setHostRefresh(e.target.checked)}
              />
              手动更新走主机网络
            </label>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setForm({ ...emptyForm });
                setMode("url");
              }}
            >
              <Plus size={13} />
              添加来源
            </button>
          </div>
          {proxy.sources.map((s) => (
            <div className="proxy-source" key={s.id}>
              <div>
                <strong>{s.name}</strong>
                <small>
                  {s.remote ? s.host : "本地导入"} · {s.nodes.length} 节点 ·{" "}
                  {s.interval_hours && s.remote ? `每 ${s.interval_hours}h 更新` : "手动更新"}
                  {" · "}更新于 {new Date(s.updated_at).toLocaleString()}
                  {usageLabel(s.usage) && ` · ${usageLabel(s.usage)}`}
                </small>
                {s.error && <span className="proxy-source-error">{s.error}</span>}
                {s.skipped?.length > 0 && (
                  <details className="proxy-source-skipped">
                    <summary>
                      已导入 {s.nodes.length} 个节点，跳过 {s.skipped.length} 个 · 查看原因
                    </summary>
                    <ul>
                      {s.skipped.map((issue) => (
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
              <div className="proxy-source-actions">
                {s.remote && (
                  <button
                    type="button"
                    className="icon-button"
                    disabled={busy}
                    aria-label={`更新 ${s.name}`}
                    onClick={() => mutate("refresh", { id: s.id, host_download: hostRefresh })}
                  >
                    <RefreshCw size={13} />
                  </button>
                )}
                <button
                  type="button"
                  className="icon-button"
                  disabled={busy}
                  aria-label={`编辑 ${s.name}`}
                  onClick={() => {
                    setForm({
                      ...emptyForm,
                      id: s.id,
                      name: s.name,
                      interval_hours: s.interval_hours,
                      remote: s.remote,
                    });
                    setMode("url");
                  }}
                >
                  <Pencil size={13} />
                </button>
                <button
                  type="button"
                  className="icon-button"
                  disabled={busy}
                  aria-label={`删除 ${s.name}`}
                  onClick={async () => {
                    if (
                      await onConfirm({
                        title: `删除来源“${s.name}”？`,
                        body: s.nodes.some((n) => n.id === proxy.selected)
                          ? "当前节点来自此来源。删除后 Lady Box 会保持离线，直到你选择其他节点。"
                          : "将移除此来源及其节点，本地项目文件不受影响。",
                        confirm: "删除来源",
                      })
                    )
                      mutate("delete", { id: s.id });
                  }}
                >
                  <Trash2 size={13} />
                </button>
              </div>
            </div>
          ))}
          {form && (
            <div className="proxy-import">
              <h4>{form.id ? "编辑来源" : "添加节点来源"}</h4>
              {!form.id && (
                <div className="proxy-tabs">
                  {[
                    ["url", "订阅链接"],
                    ["file", "本地 YAML"],
                    ["manual", "手动节点"],
                  ].map(([id, label]) => (
                    <button
                      type="button"
                      key={id}
                      className={mode === id ? "selected" : ""}
                      onClick={() => {
                        setMode(id);
                        setForm((old) => ({ ...old, content: "", url: "" }));
                      }}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              )}
              <label>
                来源名称
                <input
                  value={form.name}
                  maxLength={100}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                  placeholder="例如：日常代理"
                />
              </label>
              {mode === "url" && (!form.id || form.remote) && (
                <>
                  <div className="field-row">
                    <label>
                      {form.id ? "新订阅链接（留空保留）" : "订阅链接"}
                      <input
                        value={form.url}
                        type="url"
                        autoComplete="off"
                        onChange={(e) => setForm({ ...form, url: e.target.value })}
                        placeholder="https://…"
                      />
                    </label>
                    <label>
                      自动更新间隔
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
                          <option value={v} key={v}>{label}</option>
                        ))}
                      </InlineSelect>
                    </label>
                  </div>
                  {!form.id && (
                    <label className="check-line">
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
                  onContentChange={(content) => setForm((old) => ({ ...old, content }))}
                  onFileRead={(value, content) =>
                    setForm((old) => ({
                      ...old,
                      content,
                      name: old.name || value.name.replace(/\.[^.]+$/, "").slice(0, 100),
                      interval_hours: 0,
                    }))
                  }
                />
              )}
              {mode === "manual" && !form.id && (
                <>
                  <div className="field-row">
                    <label>
                      节点名称
                      <input
                        value={manual.name}
                        onChange={(e) => setManual({ ...manual, name: e.target.value })}
                      />
                    </label>
                    <label>
                      协议
                      <InlineSelect
                        aria-label="协议"
                        value={manual.type}
                        onValueChange={(next) =>
                          setManual({
                            ...manual,
                            type: next,
                            port: manual.port === (manualSSH ? "22" : "1080")
                              ? (next === "ssh" ? "22" : "1080")
                              : manual.port,
                          })
                        }
                      >
                        <option value="socks5">SOCKS5</option>
                        <option value="http">HTTP CONNECT</option>
                        <option value="ssh">SSH</option>
                      </InlineSelect>
                    </label>
                  </div>
                  <div className="field-row">
                    <label>
                      服务器
                      <input
                        value={manual.server}
                        onChange={(e) => setManual({ ...manual, server: e.target.value })}
                        placeholder="域名或 IP"
                      />
                    </label>
                    <label>
                      端口
                      <input
                        type="number"
                        min="1"
                        max="65535"
                        value={manual.port}
                        onChange={(e) => setManual({ ...manual, port: e.target.value })}
                      />
                    </label>
                  </div>
                  {manualSSH && (
                    <label>
                      认证方式
                      <InlineSelect
                        aria-label="认证方式"
                        value={manual.sshAuth}
                        onValueChange={(next) => setManual({
                          ...manual,
                          sshAuth: next,
                          ...(next !== manual.sshAuth ? { password: "", privateKey: "", passphrase: "" } : {}),
                        })}
                      >
                        <option value="password">密码</option>
                        <option value="private-key">私钥</option>
                      </InlineSelect>
                    </label>
                  )}
                  <div className="field-row">
                    <label>
                      {manualSSH ? "用户名（必填）" : "用户名"}
                      <input
                        value={manual.username}
                        autoComplete="off"
                        onChange={(e) => setManual({ ...manual, username: e.target.value })}
                      />
                    </label>
                    {(!manualSSH || manual.sshAuth === "password") && (
                      <label>
                        {manualSSH ? "密码（必填）" : "密码"}
                        <input
                          type="password"
                          value={manual.password}
                          autoComplete="new-password"
                          onChange={(e) => setManual({ ...manual, password: e.target.value })}
                        />
                      </label>
                    )}
                  </div>
                  {manualSSH && (
                    <>
                      {manual.sshAuth === "private-key" && (
                        <>
                          <label>
                            私钥内容（必填）
                            <textarea
                              aria-label="私钥内容（必填）"
                              value={manual.privateKey}
                              rows={5}
                              spellCheck={false}
                              autoComplete="off"
                              autoCapitalize="none"
                              onChange={(e) => setManual({ ...manual, privateKey: e.target.value })}
                              placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                            />
                          </label>
                          <label>
                            私钥口令（可选）
                            <input
                              type="password"
                              value={manual.passphrase}
                              autoComplete="new-password"
                              onChange={(e) => setManual({ ...manual, passphrase: e.target.value })}
                            />
                          </label>
                        </>
                      )}
                      <label>
                        服务器公钥（可选，建议填写）
                        <textarea
                          aria-label="服务器公钥（可选，建议填写）"
                          value={manual.hostKey}
                          rows={2}
                          spellCheck={false}
                          autoCapitalize="none"
                          onChange={(e) => setManual({ ...manual, hostKey: e.target.value })}
                          placeholder="ssh-ed25519 AAAA…"
                        />
                      </label>
                    </>
                  )}
                </>
              )}
              <div className="proxy-form-actions">
                <button type="button" disabled={busy} onClick={() => { setForm(null); setManual(emptyManual); }}>
                  取消
                </button>
                <button
                  type="button"
                  className="primary"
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
          <div className="proxy-metrics">
            <span>上传 <strong>{bytes(rates.up)}/s</strong> <small>累计 {bytes(connections.uploadTotal)}</small></span>
            <span>下载 <strong>{bytes(rates.down)}/s</strong> <small>累计 {bytes(connections.downloadTotal)}</small></span>
          </div>
          <div className="proxy-node-list">
            {connections.connections.map((c) => (
              <div className="proxy-connection" key={c.id}>
                <span>{c.host}:{c.port} <small>{c.network}</small></span>
                <small>↑ {bytes(c.upload)} · ↓ {bytes(c.download)}</small>
              </div>
            ))}
            {!connections.connections.length && <p className="proxy-empty">暂无活动连接</p>}
          </div>
        </>
      )}
      {tab === "diagnostics" && (
        <>
          <p className="field-help">随附核心 {proxy.version || "未运行"}（脱敏状态摘要）。</p>
          <div className="proxy-diagnostics" role="log">
            {logs.map((line, i) => (
              <div key={i}>{line}</div>
            ))}
          </div>
          <div className="proxy-port-row">
            <label>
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
              />
            </label>
            <div className="proxy-toolbar">
              <button
                type="button"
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
                  )
                    return;
                  mutate("restart", { port: Number(port) });
                }}
              >
                <RefreshCw size={13} />
                应用端口并重启核心
              </button>
              <button type="button" disabled={busy || !proxy.running} onClick={() => mutate("stop")}>
                <Square size={13} />
                停止核心
              </button>
            </div>
          </div>
        </>
      )}
      {pending && (
        <p className="proxy-progress" role="status">
          <LoaderCircle size={13} className="spin" />
          {pending === "delay" ? "正在检测节点延迟…" : status.job?.message || "正在处理…"}
        </p>
      )}
      {error && !(tab === "nodes" && allNodes.length > 0) && (
        <div role="alert" className="error-message">
          <SafetyMessage message={error} />
        </div>
      )}
      {notice && (
        <p role="status" className="proxy-notice">
          <Check size={13} />
          {notice}
        </p>
      )}
    </div>
  );
}
