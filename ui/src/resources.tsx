import { useMutation, useQuery } from "@tanstack/react-query";
import { Activity, Power } from "lucide-react";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { apiClient, unwrapApi } from "./api";
import { useControlWSConnected } from "./api/control-ws";
import { queryKeys } from "./api/query-client";
import { ResourceEquipmentBay } from "./features/resources/ResourceEquipmentBay";
import { SettingsGroup } from "./features/settings/SettingsPrimitives";
import { m, SPRING_SNAPPY } from "./motion";
import { ERROR_BANNER, isImeComposing, useActiveQueryClient } from "./panel-helpers";
import { SafetyMessage } from "./safety-message";
import { type ConfirmDialogOptions, type ConfirmDialogResult, useWorkbenchStore } from "./stores";

function formatGb(bytes?: number): string {
  return typeof bytes === "number" && Number.isFinite(bytes)
    ? `${(bytes / 1073741824).toFixed(1)} GB`
    : "";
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
  onStopEnvironment?: () => void | Promise<void>;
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

/** Configures guest VM memory/CPU limits via interactive equipment cards and displays live telemetry. */
export function ResourceSettings({
  status,
  onConfirm,
  onStopEnvironment,
  onDirtyChange,
}: ResourceSettingsProps) {
  const activeQueryClient = useActiveQueryClient();
  const [actionError, setActionError] = useState("");
  const [draft, setDraft] = useState<ResourceAllocationDraft | null>(null);
  const [saved, setSaved] = useState(false);
  const lastValidObservationRef = useRef<ResourceObservation | null>(null);

  const wsConnected = useControlWSConnected();
  const windowVisible = useWorkbenchStore((state) => state.windowVisible);

  const resourcesQuery = useQuery<EnvironmentResources>(
    {
      queryKey: queryKeys.environment.resources(),
      queryFn: async ({ signal }) =>
        (await unwrapApi(
          apiClient.GET("/api/environment/resources", { signal }),
          "/environment/resources",
          "GET",
        )) as EnvironmentResources,
      refetchInterval: status.vm_running && windowVisible ? (wsConnected ? 7_500 : 5_000) : false,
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

  const applyMutation = useMutation<unknown, Error, ResourceAllocationDraft | undefined>(
    {
      mutationFn: (allocation) =>
        unwrapApi(
          apiClient.POST("/api/environment/resources", {
            body: allocation
              ? {
                  allocation: {
                    automatic: allocation.automatic,
                    memory_gib: allocation.memory_gib === "" ? undefined : allocation.memory_gib,
                    cpus: allocation.cpus === "" ? undefined : allocation.cpus,
                  },
                  restart: true,
                }
              : {},
          }),
          "/environment/resources",
          "POST",
        ),
      onSuccess: () => {
        setActionError("");
        setSaved(true);
        void activeQueryClient.invalidateQueries({ queryKey: queryKeys.environment.resources() });
      },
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
        body: "运行中的命令将中断，项目文件与登录数据保留。",
        confirm: "重启并应用",
      }))
    ) {
      return;
    }
    applyMutation.mutate(undefined);
  };

  const saveAndRestart = async () => {
    if (!draft) return;
    if (
      !(await onConfirm({
        title: "保存算力配额并立即重启环境？",
        body: "运行中的命令将中断，新配额会在环境重启后立即生效，项目文件与登录数据保留。",
        confirm: "保存并重启",
      }))
    ) {
      return;
    }
    setSaved(false);
    applyMutation.mutate(draft);
  };

  const rawObservation = data?.observation;
  const hasValidGuest = Boolean(
    rawObservation?.guest &&
      Number.isFinite(rawObservation.guest.total_bytes - rawObservation.guest.available_bytes) &&
      rawObservation.guest.total_bytes > 0,
  );
  const hasValidCpu = Boolean(
    rawObservation &&
      typeof rawObservation.cpu_percent === "number" &&
      Number.isFinite(rawObservation.cpu_percent),
  );
  if (!status.vm_running || !data?.running) {
    lastValidObservationRef.current = null;
  } else if (rawObservation && (hasValidGuest || hasValidCpu)) {
    const prev = lastValidObservationRef.current;
    lastValidObservationRef.current = {
      ...prev,
      ...rawObservation,
      guest: hasValidGuest ? rawObservation.guest : prev?.guest,
      cpu_percent: hasValidCpu ? rawObservation.cpu_percent : prev?.cpu_percent,
      cpus: rawObservation.cpus ?? prev?.cpus,
    };
  }
  const observation = data?.running
    ? (lastValidObservationRef.current ?? rawObservation)
    : rawObservation;
  const guest = observation?.guest;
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
    setDraft((current) => {
      if (!current) return current;
      const nextValue = value === "" ? "" : Number(value);
      const next = { ...current, [key]: nextValue };
      const recMem = data?.recommended_memory_bytes
        ? Math.round(data.recommended_memory_bytes / 1073741824)
        : null;
      const matchesDefault =
        recMem !== null &&
        typeof data?.recommended_cpus === "number" &&
        next.memory_gib === recMem &&
        next.cpus === data.recommended_cpus;
      return { ...next, automatic: matchesDefault };
    });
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

  const usedMemBytes =
    guest && guest.total_bytes > 0 && Number.isFinite(guest.total_bytes - guest.available_bytes)
      ? Math.max(0, guest.total_bytes - guest.available_bytes)
      : null;
  const configuredMemBytes =
    typeof data?.configured_memory_bytes === "number" && data.configured_memory_bytes > 0
      ? data.configured_memory_bytes
      : null;
  const ballooned = Boolean(
    usedMemBytes !== null &&
      guest &&
      configuredMemBytes !== null &&
      guest.total_bytes > 0 &&
      configuredMemBytes - guest.total_bytes >= 256 * 1024 * 1024,
  );
  const memCapBytes =
    configuredMemBytes && guest && configuredMemBytes > guest.total_bytes
      ? configuredMemBytes
      : (guest?.total_bytes ?? 0);
  const memPct =
    usedMemBytes !== null && memCapBytes > 0
      ? Math.min(100, Math.max(0, Math.round((usedMemBytes / memCapBytes) * 100)))
      : null;
  const cpuPct =
    observation &&
    typeof observation.cpu_percent === "number" &&
    Number.isFinite(observation.cpu_percent)
      ? Math.min(100, Math.max(0, Math.round(observation.cpu_percent)))
      : null;

  return (
    <div className="resource-settings tn-prose-cjk space-y-7">
      <section className="settings-group" aria-label="计算资源">
        <div className="flex items-center justify-between gap-2 px-1 mb-3 min-h-[22px]">
          <h3 className="m-0 text-[13px] leading-[1.35] font-medium text-[var(--tone-ink-muted,var(--dh-ink-muted))]">
            算力配置
          </h3>
          {data?.runtime && (
            <span className="text-2xs font-mono uppercase tracking-[0.04em] text-[var(--tone-ink-faint,var(--dh-ink-faint))]">
              {data.runtime}
            </span>
          )}
        </div>

        {ready && draft && data ? (
          <form
            className="resource-allocation m-0"
            onSubmit={save}
            onKeyDown={(event) => {
              if (
                event.key === "Enter" &&
                (event.nativeEvent.isComposing || isImeComposing(event))
              ) {
                event.preventDefault();
              }
            }}
          >
            <ResourceEquipmentBay
              data={data}
              draft={draft}
              busy={busy}
              starting={starting}
              dirty={dirty}
              saved={saved}
              onEdit={edit}
              onReset={reset}
              onApplyRestart={() => void apply()}
              onSaveAndRestart={() => void saveAndRestart()}
            />
          </form>
        ) : (
          <div
            className="tone-card dh-card border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-5 py-6 text-xs text-[var(--tone-ink-muted,var(--dh-ink-muted))]"
            role="status"
          >
            {resourceError ? "读取失败" : "读取算力配置中…"}
          </div>
        )}
      </section>

      {data?.running && (
        <SettingsGroup
          title="实时负载"
          ariaLabel="运行状态"
          action={
            <div className="inline-flex items-center gap-2.5">
              <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--tone-success-ink,var(--dh-success-ink))]">
                <span
                  className="w-1.5 h-1.5 rounded-full bg-[var(--tone-success,var(--dh-success))] shrink-0"
                  aria-hidden="true"
                />
                <Activity size={12} strokeWidth={1.5} aria-hidden="true" />
                运行中
              </span>
              {onStopEnvironment && (
                <button
                  type="button"
                  className="tone-press dh-press inline-flex items-center gap-1 h-7 px-3 rounded-full border border-[var(--tone-border-control)] bg-[var(--tone-bg-surface)] hover:enabled:bg-[var(--tone-danger-soft)] hover:enabled:border-[var(--tone-danger-border)] hover:enabled:text-[var(--tone-danger-ink)] text-xs font-medium text-[var(--tone-ink,var(--dh-ink))] transition-colors cursor-[var(--control-cursor,default)] disabled:opacity-45 disabled:cursor-default"
                  disabled={Boolean(status.job?.running)}
                  title="手动停止虚拟机，释放内存与 CPU"
                  onClick={() => void onStopEnvironment()}
                >
                  <Power size={12} strokeWidth={1.5} aria-hidden="true" />
                  <span>停止虚拟机</span>
                </button>
              )}
            </div>
          }
        >
          <div className="grid grid-cols-3 max-[640px]:grid-cols-1 divide-x max-[640px]:divide-x-0 max-[640px]:divide-y divide-[var(--tone-border-subtle,var(--dh-border-subtle))]">
            <div className="px-5 py-4 min-w-0 space-y-2">
              <div className="flex items-center justify-between gap-2 text-xs text-[var(--tone-ink-muted,var(--dh-ink-muted))]">
                <span>内存用量</span>
                {memPct !== null && (
                  <span className="font-sans tone-tabular dh-tabular tabular-nums text-[var(--tone-ink-faint,var(--dh-ink-faint))]">
                    {memPct}%
                  </span>
                )}
              </div>
              <div className="font-sans text-[19px] leading-tight font-semibold tracking-[-0.02em] text-[var(--tone-ink,var(--dh-ink))] tone-tabular dh-tabular tabular-nums truncate">
                {usedMemBytes !== null && guest
                  ? ballooned
                    ? `已用 ${formatGb(usedMemBytes)}`
                    : `${formatGb(usedMemBytes)} / ${formatGb(guest.total_bytes)}`
                  : "采样中…"}
              </div>
              <div className="h-1.5 w-full rounded-full bg-[var(--tone-bg-muted,var(--dh-bg-muted))] overflow-hidden">
                <m.div
                  className="h-full rounded-full bg-[var(--tone-primary,var(--dh-primary))]"
                  animate={{ width: `${memPct ?? 0}%` }}
                  transition={SPRING_SNAPPY}
                />
              </div>
              {ballooned && guest && configuredMemBytes && (
                <div
                  className="text-xs text-[var(--tone-ink-faint,var(--dh-ink-faint))] font-sans tone-tabular dh-tabular tabular-nums leading-[1.45]"
                  title={`已用 ${formatGb(usedMemBytes ?? undefined)} / 当前弹性池 ${formatGb(guest.total_bytes)}（上限 ${formatGb(configuredMemBytes)}）`}
                >
                  当前弹性池 {formatGb(guest.total_bytes)}（上限 {formatGb(configuredMemBytes)}）
                </div>
              )}
            </div>

            <div className="px-5 py-4 min-w-0 space-y-2">
              <div className="flex items-center justify-between gap-2 text-xs text-[var(--tone-ink-muted,var(--dh-ink-muted))]">
                <span>CPU 负载</span>
                {observation?.cpus && (
                  <span className="font-sans tone-tabular dh-tabular tabular-nums text-[var(--tone-ink-faint,var(--dh-ink-faint))]">
                    {observation.cpus} 核
                  </span>
                )}
              </div>
              <div className="font-sans text-[19px] leading-tight font-semibold tracking-[-0.02em] text-[var(--tone-ink,var(--dh-ink))] tone-tabular dh-tabular tabular-nums truncate">
                {cpuPct !== null ? `${cpuPct}%` : "采样中…"}
              </div>
              <div className="h-1.5 w-full rounded-full bg-[var(--tone-bg-muted,var(--dh-bg-muted))] overflow-hidden">
                <m.div
                  className="h-full rounded-full bg-[var(--tone-accent,var(--dh-accent))]"
                  animate={{ width: `${cpuPct ?? 0}%` }}
                  transition={SPRING_SNAPPY}
                />
              </div>
            </div>

            <div className="px-5 py-4 min-w-0 space-y-2">
              <div className="text-xs text-[var(--tone-ink-muted,var(--dh-ink-muted))]">
                当前生效配额
              </div>
              <div className="font-sans text-[19px] leading-tight font-semibold tracking-[-0.02em] text-[var(--tone-ink,var(--dh-ink))] tone-tabular dh-tabular tabular-nums truncate">
                {[
                  formatGb(data.configured_memory_bytes),
                  Number.isFinite(data.configured_cpus) ? `${data.configured_cpus} 核` : "",
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </div>
              {data.restart_required && (
                <div className="text-xs text-[var(--tone-ink-faint,var(--dh-ink-faint))]">
                  待重启生效
                </div>
              )}
            </div>
          </div>

          {(guest?.oom_kills ?? 0) > 0 && (
            <p
              className="m-0 px-5 py-2.5 text-xs text-[var(--tone-warning-ink,var(--dh-warning-ink))] font-sans tone-tabular dh-tabular tabular-nums"
              role="status"
            >
              累计因内存不足被中止 {guest?.oom_kills} 次
            </p>
          )}
          {(observation?.pressure || observation?.host_pressure) && (
            <p
              className="m-0 px-5 py-2.5 text-xs text-[var(--tone-ink-muted,var(--dh-ink-muted))]"
              role="status"
            >
              {observation.host_pressure ? "宿主机内存紧张" : "隔离环境内存紧张"}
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
