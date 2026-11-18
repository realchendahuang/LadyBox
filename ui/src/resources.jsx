import React, { useEffect, useState } from "react";
import { api } from "./api";
import { SafetyMessage } from "./safety-message";

const gib = (bytes) => Number.isFinite(bytes) ? `${(bytes / 1073741824).toFixed(1)} GiB` : "—";
const allocationFrom = (data) => ({ automatic: Boolean(data.automatic), memory_gib: data.memory_gib, cpus: data.cpus });

export function ResourceSettings({ status, onConfirm, onDirtyChange }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [readError, setReadError] = useState("");
  const [starting, setStarting] = useState(false);
  const [draft, setDraft] = useState(null);
  const [saved, setSaved] = useState(false);
  const ready = Boolean(
    data &&
    data.runtime !== "container" &&
    Number.isFinite(data.recommended_memory_bytes) &&
    Number.isFinite(data.recommended_cpus) &&
    Number.isFinite(data.memory_gib) &&
    Number.isFinite(data.cpus),
  );
  useEffect(() => {
    if (ready) setDraft((current) => current || allocationFrom(data));
  }, [data, ready]);
  const save = async (event) => {
    event.preventDefault();
    setStarting(true);
    setSaved(false);
    try {
      await api("/environment/resources", { allocation: draft });
      const next = await api("/environment/resources");
      setData(next);
      if (Number.isFinite(next?.memory_gib) && Number.isFinite(next?.cpus)) setDraft(allocationFrom(next));
      setSaved(true);
      setError("");
    } catch (e) { setError(e.message); }
    finally { setStarting(false); }
  };
  useEffect(() => {
    let live = true;
    let timer;
    const refresh = async () => {
      try {
        const next = await api("/environment/resources");
        if (live) { setData(next); setReadError(""); }
      } catch (e) { if (live) setReadError(e.message); }
      if (live) timer = setTimeout(refresh, 4000);
    };
    refresh();
    return () => { live = false; clearTimeout(timer); };
  }, [status.vm_running, status.job?.running]);
  const apply = async () => {
    if (!(await onConfirm({
      title: "重启并应用已保存的资源配置？",
      body: "正在运行的命令会结束，浏览器和编辑器会重启。请先保存内容；项目文件和登录数据保留。手动暂停的网络仍保持暂停。",
      confirm: "重启并应用",
    }))) return;
    setStarting(true);
    try { await api("/environment/resources", {}); setError(""); }
    catch (e) { setError(e.message); }
    finally { setStarting(false); }
  };
  const observation = data?.observation;
  const guest = observation?.guest;
  const macOS = data?.runtime === "vz-macos" || data?.runtime === "qemu-macos";
  const fresh = observation && Date.now() - Date.parse(observation.observed_at) < 10000;
  const resourceError = error || readError || data?.resource_error;
  const resourcesVerified = data?.resources_verified === true && !resourceError;
  const busy = starting || status.job?.running;
  const dirty = draft && ready && (draft.automatic !== Boolean(data.automatic) || (!draft.automatic && (draft.memory_gib !== data.memory_gib || draft.cpus !== data.cpus)));
  useEffect(() => {
    onDirtyChange?.(Boolean(dirty));
    return () => onDirtyChange?.(false);
  }, [dirty, onDirtyChange]);
  const edit = (key, value) => {
    setDraft((current) => ({ ...current, automatic: false, [key]: value === "" ? "" : Number(value) }));
    setSaved(false);
  };
  const reset = () => {
    setDraft({ automatic: true, memory_gib: data.recommended_memory_bytes / 1073741824, cpus: data.recommended_cpus });
    setSaved(false);
    setError("");
  };
  if (data?.runtime === "container") return <section className="environment-versions" aria-label="计算资源">
    <h4>服务器容器资源上限</h4>
    <p className="field-help">CPU、内存与进程数量由服务器容器资源组限制。</p>
    <div className="setting-summary-row"><span>资源限制核验</span><strong>{data.running ? resourcesVerified ? "已核验" : "未通过核验" : "环境未运行"}</strong></div>
    <div className="setting-summary-row"><span>容器内存上限</span><strong>{data.running ? resourcesVerified ? gib(data.configured_memory_bytes) : "未核验" : gib(data.recommended_memory_bytes)}</strong></div>
    <div className="setting-summary-row"><span>容器 CPU 上限</span><strong>{data.running ? resourcesVerified ? `${data.configured_cpus ?? "—"} 个逻辑核心` : "未核验" : `${data.recommended_cpus ?? "—"} 个逻辑核心`}</strong></div>
    <div className="setting-summary-row"><span>进程与线程总数上限</span><strong>{data.running ? resourcesVerified ? data.pids_limit : "未核验" : "运行后核验"}</strong></div>
    <p className="field-help">{data.running ? resourcesVerified ? "已核验容器所属资源组的实际限制。" : "无法确认运行中容器的实际资源限制，请查看下方错误或等待重新核验。" : "环境尚未运行，显示部署配置中的资源上限。"}</p>
    {resourceError && <p role="alert" className="error-message"><SafetyMessage message={resourceError} /></p>}
  </section>;
  return <section className="environment-versions resource-settings" aria-label="计算资源">
    <h4>计算资源</h4>
    <p className="field-help resource-intro">默认上限为主机资源的一半。{macOS ? "macOS 客机按固定启动容量预留内存；需释放主机内存时请调低上限并重启。" : "内存与 CPU 按需占用，空闲后逐步释放。"}</p>
    {ready && draft ? <form className="resource-allocation" onSubmit={save}>
      <fieldset disabled={busy} className="resource-fields">
        <legend className="sr-only">资源配置</legend>
        <label><span>内存{macOS ? "容量" : "上限"}</span>
          <span className="resource-input"><input aria-label="内存上限（GiB）" aria-describedby="resource-memory-help" type="number" min={data.min_memory_gib || 2} max={data.max_memory_gib} step="1" required value={draft.memory_gib} onChange={(e) => edit("memory_gib", e.target.value)} /><span aria-hidden="true">GiB</span></span>
          <small id="resource-memory-help">默认 {gib(data.recommended_memory_bytes)}{Number.isFinite(data.max_memory_gib) ? ` · 可调 ${data.min_memory_gib || 2}–${data.max_memory_gib} GiB` : ""}</small>
        </label>
        <label><span>CPU 上限</span>
          <span className="resource-input"><input aria-label="CPU 逻辑核心数" aria-describedby="resource-cpu-help" type="number" min={data.min_cpus || 1} max={data.max_cpus} step="1" required value={draft.cpus} onChange={(e) => edit("cpus", e.target.value)} /><span aria-hidden="true">逻辑核心</span></span>
          <small id="resource-cpu-help">默认 {data.recommended_cpus} 个{Number.isFinite(data.max_cpus) ? ` · 可调 ${data.min_cpus || 1}–${data.max_cpus} 个` : ""}</small>
        </label>
      </fieldset>
      <div className="resource-actions">
        <span className="resource-mode">{draft.automatic ? "默认配置" : "自定义配置"}{dirty ? " · 未保存" : ""}</span>
        <button className="text-button" type="button" disabled={busy || draft.automatic} onClick={reset}>恢复默认</button>
        <button type="submit" disabled={busy || !dirty}>{starting ? "正在保存…" : "保存资源配置"}</button>
      </div>
      <p role={saved ? "status" : undefined} className="field-help resource-save-note">{saved ? "已保存，" : "保存后，"}{data.running ? "重启环境后生效。" : "下次启动环境时生效。"}</p>
    </form> : !resourceError && <p role="status" className="field-help">正在读取资源配置…</p>}
    {macOS && data.minimum_requirements?.source === "existing-configuration" && <p className="field-help resource-minimum-note">最低值沿用现有启动配置。</p>}
    {data?.running && <div className="resource-runtime">
      <div className="resource-runtime-heading"><h5>当前运行</h5>{data.restart_required && <button className="text-button" disabled={busy} onClick={apply}>重启并应用已保存配置</button>}</div>
      <div className="setting-summary-row"><span>本次启动的内存上限</span><strong>{gib(data.configured_memory_bytes)}</strong></div>
      <div className="setting-summary-row"><span>本次启动的 CPU 上限</span><strong>{Number.isFinite(data.configured_cpus) ? `${data.configured_cpus} 个逻辑核心` : "—"}</strong></div>
      <div className="setting-summary-row"><span>{macOS ? "环境内存用量（估算）" : "环境内存用量"}</span><strong>{fresh && guest && Number.isFinite(guest.total_bytes - guest.available_bytes) ? gib(guest.total_bytes - guest.available_bytes) : "等待采样"}</strong></div>
      <div className="setting-summary-row"><span>{macOS ? "客机物理内存容量" : "环境当前可用内存总量"}</span><strong>{fresh && guest ? gib(guest.total_bytes) : "—"}</strong></div>
      <div className="setting-summary-row"><span>CPU 使用率</span><strong>{fresh && Number.isFinite(observation.cpu_percent) ? `${observation.cpu_percent.toFixed(0)}% / ${observation.cpus} 个核心` : "等待采样"}</strong></div>
      {fresh && guest?.oom_kills > 0 && <p className="field-help" role="status">启动后因内存不足终止过 {guest.oom_kills} 个进程，请减少并行重任务或上调内存上限。</p>}
      {(observation?.pressure || observation?.host_pressure) && <p className="field-help" role="status">{macOS ? "客机内存压力较高，请减少并行任务或上调内存上限并重启。" : observation.host_pressure ? "主机内存紧张，暂缓扩大分配。" : "环境内存紧张，正在上限内扩容。"}</p>}
    </div>}
    {(resourceError || observation?.error) && <p role="alert" className="error-message"><SafetyMessage message={resourceError || observation.error} /></p>}
    {data?.running && <details className="resource-observation-note"><summary>资源统计说明</summary><p className="field-help">{macOS ? "内存按客机物理容量减去空闲与非活跃页估算（含压缩页）；主机监视器另含虚拟化开销。" : data.runtime === "hyperv" ? "用量来自 Windows 客机系统观测；Hyper-V 在上下限间动态分配，主机监视器另含虚拟化开销。" : "内存用量不含可回收缓存；主机监视器另含虚拟化开销。"}</p></details>}
  </section>;
}
