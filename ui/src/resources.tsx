import { useMutation, useQuery } from "@tanstack/react-query";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { api } from "./api";
import { queryKeys } from "./api/query-client";
import {
  BTN_PRIMARY,
  BTN_TEXT,
  CARD_SURFACE,
  ERROR_BANNER,
  FIELD_HELP,
  INPUT_BASE,
  SUMMARY_ROW,
  useActiveQueryClient,
} from "./panel-helpers";
import { SafetyMessage } from "./safety-message";
import type { ConfirmDialogOptions, ConfirmDialogResult } from "./stores";

function gib(bytes?: number): string {
  return typeof bytes === "number" && Number.isFinite(bytes)
    ? `${(bytes / 1073741824).toFixed(1)} GiB`
    : "—";
}

export interface ResourceObservation {
  observed_at: string;
  cpu_percent?: number;
  cpus?: number;
  pressure?: boolean;
  host_pressure?: boolean;
  error?: string;
  guest?: {
    total_bytes: number;
    available_bytes: number;
    oom_kills?: number;
  };
}

export interface EnvironmentResources {
  runtime?: string;
  running?: boolean;
  automatic?: boolean;
  memory_gib?: number;
  cpus?: number;
  min_memory_gib?: number;
  max_memory_gib?: number;
  min_cpus?: number;
  max_cpus?: number;
  recommended_memory_bytes?: number;
  recommended_cpus?: number;
  configured_memory_bytes?: number;
  configured_cpus?: number;
  pids_limit?: number | string;
  resources_verified?: boolean;
  resource_error?: string;
  restart_required?: boolean;
  observation?: ResourceObservation;
}

interface ResourceAllocationDraft {
  automatic: boolean;
  memory_gib: number | "";
  cpus: number | "";
}

export interface ResourceSettingsProps {
  status: {
    vm_running?: boolean;
    job?: { running?: boolean };
  };
  onConfirm: (options: ConfirmDialogOptions) => Promise<ConfirmDialogResult | boolean>;
  onDirtyChange?: (dirty: boolean) => void;
}

function allocationFrom(data: EnvironmentResources): ResourceAllocationDraft {
  return {
    automatic: Boolean(data.automatic),
    memory_gib: data.memory_gib ?? "",
    cpus: data.cpus ?? "",
  };
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Configures guest VM memory/CPU limits and displays live resource utilization. */
export function ResourceSettings({ status, onConfirm, onDirtyChange }: ResourceSettingsProps) {
  const activeQueryClient = useActiveQueryClient();
  const [actionError, setActionError] = useState("");
  const [draft, setDraft] = useState<ResourceAllocationDraft | null>(null);
  const [saved, setSaved] = useState(false);

  const resourcesQuery = useQuery<EnvironmentResources>(
    {
      queryKey: queryKeys.environment.resources(),
      queryFn: ({ signal }) =>
        api<EnvironmentResources>("/environment/resources", undefined, undefined, {}, { signal }),
      refetchInterval: 4000,
    },
    activeQueryClient,
  );

  const prevSync = useRef<{ vm?: boolean; running?: boolean }>({
    vm: status.vm_running,
    running: status.job?.running,
  });

  useEffect(() => {
    if (
      prevSync.current.vm === status.vm_running &&
      prevSync.current.running === status.job?.running
    ) {
      return;
    }
    prevSync.current = { vm: status.vm_running, running: status.job?.running };
    void activeQueryClient.invalidateQueries({ queryKey: queryKeys.environment.resources() });
  }, [status.vm_running, status.job?.running, activeQueryClient]);

  const data = resourcesQuery.data ?? null;
  const ready = Boolean(
    data &&
      data.runtime !== "container" &&
      Number.isFinite(data.recommended_memory_bytes) &&
      Number.isFinite(data.recommended_cpus) &&
      Number.isFinite(data.memory_gib) &&
      Number.isFinite(data.cpus),
  );

  useEffect(() => {
    if (ready && data) {
      setDraft((current) => current || allocationFrom(data));
    }
  }, [data, ready]);

  const saveMutation = useMutation<EnvironmentResources, Error, ResourceAllocationDraft>(
    {
      mutationFn: async (allocation) => {
        await api("/environment/resources", { allocation });
        return api<EnvironmentResources>("/environment/resources");
      },
      onSuccess: (next) => {
        activeQueryClient.setQueryData(queryKeys.environment.resources(), next);
        if (Number.isFinite(next?.memory_gib) && Number.isFinite(next?.cpus)) {
          setDraft(allocationFrom(next));
        }
        setSaved(true);
        setActionError("");
      },
      onError: (failure) => {
        setActionError(getErrorMessage(failure));
      },
    },
    activeQueryClient,
  );

  const applyMutation = useMutation<unknown, Error, void>(
    {
      mutationFn: () => api("/environment/resources", {}),
      onSuccess: () => setActionError(""),
      onError: (failure) => setActionError(getErrorMessage(failure)),
    },
    activeQueryClient,
  );

  const save = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!draft) return;
    setSaved(false);
    saveMutation.mutate(draft);
  };

  const apply = async () => {
    if (
      !(await onConfirm({
        title: "重启并应用已保存的资源配置？",
        body: "正在运行的命令会结束，浏览器和编辑器会重启。请先保存内容；项目文件和登录数据保留。手动暂停的网络仍保持暂停。",
        confirm: "重启并应用",
      }))
    ) {
      return;
    }
    applyMutation.mutate();
  };

  const observation = data?.observation;
  const guest = observation?.guest;
  const macOS = data?.runtime === "vz-macos" || data?.runtime === "qemu-macos";
  const fresh = Boolean(observation && Date.now() - Date.parse(observation.observed_at) < 10000);
  const readError = resourcesQuery.error ? getErrorMessage(resourcesQuery.error) : "";
  const resourceError = actionError || readError || data?.resource_error || "";
  const resourcesVerified = data?.resources_verified === true && !resourceError;
  const starting = saveMutation.isPending || applyMutation.isPending;
  const busy = starting || Boolean(status.job?.running);
  const dirty = Boolean(
    draft &&
      ready &&
      data &&
      (draft.automatic !== Boolean(data.automatic) ||
        (!draft.automatic && (draft.memory_gib !== data.memory_gib || draft.cpus !== data.cpus))),
  );

  useEffect(() => {
    onDirtyChange?.(dirty);
    return () => onDirtyChange?.(false);
  }, [dirty, onDirtyChange]);

  const edit = (key: "memory_gib" | "cpus", value: string) => {
    setDraft((current) =>
      current
        ? { ...current, automatic: false, [key]: value === "" ? "" : Number(value) }
        : current,
    );
    setSaved(false);
  };

  const reset = () => {
    if (!data?.recommended_memory_bytes || !data.recommended_cpus) return;
    setDraft({
      automatic: true,
      memory_gib: data.recommended_memory_bytes / 1073741824,
      cpus: data.recommended_cpus,
    });
    setSaved(false);
    setActionError("");
  };

  if (data?.runtime === "container") {
    return (
      <section className={`environment-versions mt-3 ${CARD_SURFACE}`} aria-label="计算资源">
        <h4 className="mt-0 mb-2 text-md font-semibold text-strong">服务器容器资源上限</h4>
        <div className={SUMMARY_ROW}>
          <span>资源限制核验</span>
          <strong className="font-semibold text-strong">
            {data.running ? (resourcesVerified ? "已核验" : "未通过核验") : "环境未运行"}
          </strong>
        </div>
        <div className={SUMMARY_ROW}>
          <span>容器内存上限</span>
          <strong className="font-semibold text-strong">
            {data.running
              ? resourcesVerified
                ? gib(data.configured_memory_bytes)
                : "未核验"
              : gib(data.recommended_memory_bytes)}
          </strong>
        </div>
        <div className={SUMMARY_ROW}>
          <span>容器 CPU 上限</span>
          <strong className="font-semibold text-strong">
            {data.running
              ? resourcesVerified
                ? `${data.configured_cpus ?? "—"} 个逻辑核心`
                : "未核验"
              : `${data.recommended_cpus ?? "—"} 个逻辑核心`}
          </strong>
        </div>
        <div className={SUMMARY_ROW}>
          <span>进程与线程总数上限</span>
          <strong className="font-semibold text-strong">
            {data.running ? (resourcesVerified ? data.pids_limit : "未核验") : "运行后核验"}
          </strong>
        </div>
        {data.running && !resourcesVerified && (
          <p className={FIELD_HELP}>
            无法确认运行中容器的实际资源限制，请查看下方错误或等待重新核验。
          </p>
        )}
        {resourceError && (
          <p role="alert" className={ERROR_BANNER}>
            <SafetyMessage message={resourceError} />
          </p>
        )}
      </section>
    );
  }

  return (
    <section
      className={`environment-versions resource-settings mt-3 ${CARD_SURFACE}`}
      aria-label="计算资源"
    >
      <h4 className="mt-0 mb-2 text-md font-semibold text-strong">计算资源</h4>
      {ready && draft && data ? (
        <form className="resource-allocation m-0" onSubmit={save}>
          <fieldset
            disabled={busy}
            className="resource-fields grid grid-cols-1 sm:grid-cols-2 gap-3 border-0 p-0 mt-2 min-w-0"
          >
            <legend className="sr-only">资源配置</legend>
            <label className="flex flex-col gap-[5px] m-0 min-w-0 text-sm font-semibold text-strong">
              <span>内存{macOS ? "容量" : "上限"}</span>
              <span className="resource-input relative flex items-center gap-1.5">
                <input
                  aria-label="内存上限（GiB）"
                  aria-describedby="resource-memory-help"
                  className={`${INPUT_BASE} pr-[68px] text-base tabular-nums`}
                  type="number"
                  min={data.min_memory_gib || 2}
                  max={data.max_memory_gib}
                  step="1"
                  required
                  value={draft.memory_gib}
                  onChange={(e) => edit("memory_gib", e.target.value)}
                />
                <span
                  aria-hidden="true"
                  className="absolute right-[26px] text-muted text-xs pointer-events-none font-normal"
                >
                  GiB
                </span>
              </span>
              <small
                id="resource-memory-help"
                className="text-muted text-xs font-normal leading-[1.45]"
              >
                默认 {gib(data.recommended_memory_bytes)}
                {Number.isFinite(data.max_memory_gib)
                  ? ` · 可调 ${data.min_memory_gib || 2}–${data.max_memory_gib} GiB`
                  : ""}
              </small>
            </label>
            <label className="flex flex-col gap-[5px] m-0 min-w-0 text-sm font-semibold text-strong">
              <span>CPU 上限</span>
              <span className="resource-input relative flex items-center gap-1.5">
                <input
                  aria-label="CPU 逻辑核心数"
                  aria-describedby="resource-cpu-help"
                  className={`${INPUT_BASE} pr-[68px] text-base tabular-nums`}
                  type="number"
                  min={data.min_cpus || 1}
                  max={data.max_cpus}
                  step="1"
                  required
                  value={draft.cpus}
                  onChange={(e) => edit("cpus", e.target.value)}
                />
                <span
                  aria-hidden="true"
                  className="absolute right-[26px] text-muted text-xs pointer-events-none font-normal"
                >
                  逻辑核心
                </span>
              </span>
              <small
                id="resource-cpu-help"
                className="text-muted text-xs font-normal leading-[1.45]"
              >
                默认 {data.recommended_cpus} 个
                {Number.isFinite(data.max_cpus)
                  ? ` · 可调 ${data.min_cpus || 1}–${data.max_cpus} 个`
                  : ""}
              </small>
            </label>
          </fieldset>
          <div className="resource-actions flex items-center flex-wrap gap-x-3 gap-y-2 mt-3">
            <span className="resource-mode mr-auto text-muted text-xs">
              {draft.automatic ? "默认配置" : "自定义配置"}
              {dirty ? " · 未保存" : ""}
            </span>
            <button
              className={`${BTN_TEXT} m-0 text-sm`}
              type="button"
              disabled={busy || draft.automatic}
              onClick={reset}
            >
              恢复默认
            </button>
            <button className={BTN_PRIMARY} type="submit" disabled={busy || !dirty}>
              {starting ? "正在保存…" : "保存资源配置"}
            </button>
          </div>
          {(saved || dirty) && (
            <p
              role={saved ? "status" : undefined}
              className={`${FIELD_HELP} resource-save-note mt-1.5 mb-0`}
            >
              {saved ? "已保存，" : "保存后，"}
              {data.running ? "重启环境后生效。" : "下次启动环境时生效。"}
            </p>
          )}
        </form>
      ) : (
        !resourceError && (
          <p role="status" className={FIELD_HELP}>
            正在读取资源配置…
          </p>
        )
      )}
      {data?.running && (
        <div className="resource-runtime mt-4 pt-3 border-t border-line">
          <div className="resource-runtime-heading flex items-center justify-between flex-wrap gap-1.5 mb-1.5">
            <h5 className="text-sm font-semibold text-strong m-0">当前运行</h5>
            {data.restart_required && (
              <button type="button" className={BTN_TEXT} disabled={busy} onClick={apply}>
                重启并应用已保存配置
              </button>
            )}
          </div>
          <div className={`${SUMMARY_ROW} py-1.5`}>
            <span>本次启动的内存上限</span>
            <strong className="font-medium text-strong tabular-nums">
              {gib(data.configured_memory_bytes)}
            </strong>
          </div>
          <div className={`${SUMMARY_ROW} py-1.5`}>
            <span>本次启动的 CPU 上限</span>
            <strong className="font-medium text-strong tabular-nums">
              {Number.isFinite(data.configured_cpus) ? `${data.configured_cpus} 个逻辑核心` : "—"}
            </strong>
          </div>
          <div className={`${SUMMARY_ROW} py-1.5`}>
            <span>{macOS ? "环境内存用量（估算）" : "环境内存用量"}</span>
            <strong className="font-medium text-strong tabular-nums">
              {fresh && guest && Number.isFinite(guest.total_bytes - guest.available_bytes)
                ? gib(guest.total_bytes - guest.available_bytes)
                : "等待采样"}
            </strong>
          </div>
          <div className={`${SUMMARY_ROW} py-1.5`}>
            <span>{macOS ? "客机物理内存容量" : "环境当前可用内存总量"}</span>
            <strong className="font-medium text-strong tabular-nums">
              {fresh && guest ? gib(guest.total_bytes) : "—"}
            </strong>
          </div>
          <div className={`${SUMMARY_ROW} py-1.5`}>
            <span>CPU 使用率</span>
            <strong className="font-medium text-strong tabular-nums">
              {fresh &&
              observation &&
              typeof observation.cpu_percent === "number" &&
              Number.isFinite(observation.cpu_percent)
                ? `${observation.cpu_percent.toFixed(0)}% / ${observation.cpus} 个核心`
                : "等待采样"}
            </strong>
          </div>
          {fresh && (guest?.oom_kills ?? 0) > 0 && (
            <p className={`${FIELD_HELP} mt-2 mb-0`} role="status">
              启动后因内存不足终止过 {guest?.oom_kills} 个进程，请减少并行重任务或上调内存上限。
            </p>
          )}
          {(observation?.pressure || observation?.host_pressure) && (
            <p className={`${FIELD_HELP} mt-2 mb-0`} role="status">
              {macOS
                ? "客机内存压力较高，请减少并行任务或上调内存上限并重启。"
                : observation.host_pressure
                  ? "主机内存紧张，暂缓扩大分配。"
                  : "环境内存紧张，正在上限内扩容。"}
            </p>
          )}
        </div>
      )}
      {(resourceError || observation?.error) && (
        <p role="alert" className={ERROR_BANNER}>
          <SafetyMessage message={resourceError || observation?.error} />
        </p>
      )}
    </section>
  );
}
