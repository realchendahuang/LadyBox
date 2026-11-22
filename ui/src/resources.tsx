import { useMutation, useQuery } from "@tanstack/react-query";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { apiClient, unwrapApi } from "./api";
import { useControlWSConnected } from "./api/control-ws";
import { queryKeys } from "./api/query-client";
import {
  SettingsGroup,
  SettingsMetricGrid,
  SettingsRow,
} from "./features/settings/SettingsPrimitives";
import {
  BTN_PRIMARY,
  BTN_QUIET,
  BTN_TEXT,
  ERROR_BANNER,
  INPUT_BASE,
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

  const wsConnected = useControlWSConnected();

  const resourcesQuery = useQuery<EnvironmentResources>(
    {
      queryKey: queryKeys.environment.resources(),
      queryFn: async ({ signal }) =>
        (await unwrapApi(
          apiClient.GET("/api/environment/resources", { signal }),
          "/environment/resources",
          "GET",
        )) as EnvironmentResources,
      refetchInterval: status.vm_running ? (wsConnected ? 10_000 : 5000) : false,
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
        await unwrapApi(
          apiClient.POST("/api/environment/resources", {
            body: {
              allocation: {
                automatic: allocation.automatic,
                memory_gib: allocation.memory_gib === "" ? undefined : allocation.memory_gib,
                cpus: allocation.cpus === "" ? undefined : allocation.cpus,
              },
            },
          }),
          "/environment/resources",
          "POST",
        );
        return (await unwrapApi(
          apiClient.GET("/api/environment/resources"),
          "/environment/resources",
          "GET",
        )) as EnvironmentResources;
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
      mutationFn: () =>
        unwrapApi(
          apiClient.POST("/api/environment/resources", { body: {} }),
          "/environment/resources",
          "POST",
        ),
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
        body: "正在运行的命令会结束，浏览器会重启。请先保存内容；项目文件和登录数据保留。手动暂停的网络仍保持暂停。",
        confirm: "重启并应用",
      }))
    ) {
      return;
    }
    applyMutation.mutate();
  };

  const observation = data?.observation;
  const guest = observation?.guest;
  const fresh = Boolean(observation && Date.now() - Date.parse(observation.observed_at) < 10000);
  const readError = resourcesQuery.error ? getErrorMessage(resourcesQuery.error) : "";
  const resourceError = actionError || readError || data?.resource_error || "";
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

  return (
    <div className="resource-settings space-y-5">
      <SettingsGroup
        title="计算资源"
        ariaLabel="计算资源"
        action={
          data?.running && data.restart_required ? (
            <button type="button" className={BTN_TEXT} disabled={busy} onClick={apply}>
              重启生效
            </button>
          ) : null
        }
      >
        {ready && draft && data ? (
          <form className="resource-allocation m-0 divide-y divide-ds-hairline" onSubmit={save}>
            <SettingsRow
              label="内存上限"
              htmlFor="resource-memory-input"
              searchId="resources.memory"
              meta={`${data.min_memory_gib || 2}–${data.max_memory_gib ?? "—"} GiB · 默认 ${gib(data.recommended_memory_bytes)}`}
            >
              <div className="flex items-center gap-1.5">
                <input
                  id="resource-memory-input"
                  aria-label="内存上限（GiB）"
                  className={`${INPUT_BASE} w-20 h-[30px] px-2 text-right text-sm tabular-nums`}
                  type="number"
                  min={data.min_memory_gib || 2}
                  max={data.max_memory_gib}
                  step="1"
                  required
                  disabled={busy}
                  value={draft.memory_gib}
                  onChange={(e) => edit("memory_gib", e.target.value)}
                />
                <span className="text-xs text-muted w-7">GiB</span>
              </div>
            </SettingsRow>

            <SettingsRow
              label="CPU 核心"
              htmlFor="resource-cpu-input"
              searchId="resources.cpus"
              meta={`${data.min_cpus || 1}–${data.max_cpus ?? "—"} 核 · 默认 ${data.recommended_cpus} 核`}
            >
              <div className="flex items-center gap-1.5">
                <input
                  id="resource-cpu-input"
                  aria-label="CPU 逻辑核心数"
                  className={`${INPUT_BASE} w-20 h-[30px] px-2 text-right text-sm tabular-nums`}
                  type="number"
                  min={data.min_cpus || 1}
                  max={data.max_cpus}
                  step="1"
                  required
                  disabled={busy}
                  value={draft.cpus}
                  onChange={(e) => edit("cpus", e.target.value)}
                />
                <span className="text-xs text-muted w-7">核</span>
              </div>
            </SettingsRow>

            <div className="flex items-center justify-between gap-2 px-4 py-2.5 bg-chrome-dark/45 text-xs">
              <span className="text-muted" role={saved ? "status" : undefined}>
                {saved
                  ? data.running
                    ? "已保存 · 重启生效"
                    : "已保存 · 下次启动生效"
                  : `${draft.automatic ? "默认" : "自定义"}${dirty ? " · 未保存" : ""}`}
              </span>
              <div className="flex items-center gap-2">
                <button
                  className={BTN_QUIET}
                  type="button"
                  disabled={busy || draft.automatic}
                  onClick={reset}
                >
                  恢复默认
                </button>
                <button
                  className={`${BTN_PRIMARY} min-h-control-sm h-7 px-3 py-1 text-xs`}
                  type="submit"
                  disabled={busy || !dirty}
                >
                  {starting ? "保存中" : "保存"}
                </button>
              </div>
            </div>
          </form>
        ) : (
          <div className="px-4 py-3 text-xs text-muted" role="status">
            {resourceError ? "读取失败" : "读取中…"}
          </div>
        )}
      </SettingsGroup>

      {data?.running && (
        <SettingsGroup title="运行状态" ariaLabel="运行状态">
          <SettingsMetricGrid
            items={[
              {
                label: "内存用量",
                value:
                  fresh && guest && Number.isFinite(guest.total_bytes - guest.available_bytes)
                    ? `${gib(guest.total_bytes - guest.available_bytes)} / ${gib(guest.total_bytes)}`
                    : "采样中…",
              },
              {
                label: "CPU",
                value:
                  fresh &&
                  observation &&
                  typeof observation.cpu_percent === "number" &&
                  Number.isFinite(observation.cpu_percent)
                    ? `${observation.cpu_percent.toFixed(0)}%`
                    : "采样中…",
                meta: observation?.cpus ? `${observation.cpus} 核` : undefined,
              },
              {
                label: "当前配额",
                value: `${gib(data.configured_memory_bytes)} · ${Number.isFinite(data.configured_cpus) ? `${data.configured_cpus} 核` : "—"}`,
              },
            ]}
          />
          {fresh && (guest?.oom_kills ?? 0) > 0 && (
            <p className="m-0 px-4 py-2 text-xs text-warning" role="status">
              累计 OOM 终止 {guest?.oom_kills} 次
            </p>
          )}
          {(observation?.pressure || observation?.host_pressure) && (
            <p className="m-0 px-4 py-2 text-xs text-muted" role="status">
              {observation.host_pressure ? "宿主机内存紧张" : "客机内存紧张"}
            </p>
          )}
        </SettingsGroup>
      )}

      {(resourceError || observation?.error) && (
        <p role="alert" className={ERROR_BANNER}>
          <SafetyMessage message={resourceError || observation?.error} />
        </p>
      )}
    </div>
  );
}
