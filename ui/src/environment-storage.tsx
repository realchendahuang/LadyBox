import { useMutation, useQuery } from "@tanstack/react-query";
import {
  FolderOpen,
  HardDrive,
  LoaderCircle,
  Power,
  RotateCcw,
  ShieldAlert,
  Trash2,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { apiClient, native, nativeAvailable, unwrapApi } from "./api";
import { queryKeys } from "./api/query-client";
import type { components } from "./api/schema";
import { useAppearance } from "./appearance";
import { selectEquipmentImage } from "./features/resources/equipmentAssets";
import { SettingsGroup, SettingsRow } from "./features/settings/SettingsPrimitives";
import { m, reducedMotionMode, SPRING_SNAPPY, useReducedMotionActive } from "./motion";
import {
  BTN_PRIMARY,
  BTN_QUIET,
  BTN_QUIET_DANGER,
  ERROR_BANNER,
  INPUT_BASE,
  isImeComposing,
  STATUS_BADGE,
  useActiveQueryClient,
} from "./panel-helpers";
import { SafetyMessage } from "./safety-message";
import { type ConfirmDialogOptions, type ConfirmDialogResult, useWorkbenchStore } from "./stores";
import { useWindowVisibility } from "./window-visibility";

export interface StorageRecoveryInfo {
  required?: boolean;
  error?: string;
}

export interface EnvironmentStorageLocation {
  directory?: string;
  custom?: boolean;
  suggested_directory?: string;
  has_environment?: boolean;
  backup?: string;
  recovery?: StorageRecoveryInfo;
  used_bytes?: number;
  total_bytes?: number;
  available_bytes?: number;
  free_bytes?: number;
  disk_used_bytes?: number;
  disk_total_bytes?: number;
  disk_available_bytes?: number;
  system_disk_gib?: number;
  userdata_disk_gib?: number;
}

export interface EnvironmentStorageStatus {
  vm_running?: boolean;
  environment_identity_directory?: string;
  environment_directory?: string;
  storage_recovery?: StorageRecoveryInfo;
  job?: {
    id?: string;
    running?: boolean;
    kind?: string;
    message?: string;
    error?: string;
  };
}

export interface EnvironmentStorageProps {
  status: EnvironmentStorageStatus;
  setupProxy?: boolean;
  onConfigureProxy?: () => void;
  onStartEnvironment?: () => void | Promise<void>;
  onConfirm: (options: ConfirmDialogOptions) => Promise<ConfirmDialogResult | boolean>;
}

interface PendingStorageOp {
  id: string;
  previousJob?: string;
  path?: string;
  kind?: "storage" | "snapshot-restore";
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Returns whether a snapshot method uses copy-on-write cloning rather than a full copy. */
export function isCowSnapshotMethod(method?: string): boolean {
  const normalized = (method || "").trim().toLowerCase();
  return normalized === "apfs-clonefile" || normalized === "apfs-clone";
}

/** Maps backend snapshot cloning methods into natural Chinese labels without raw identifiers. */
export function formatSnapshotMethod(method?: string): string {
  const normalized = (method || "").trim().toLowerCase();
  if (isCowSnapshotMethod(normalized)) return "秒级写时复制";
  if (normalized === "sparse-copy" || normalized === "copy") return "完整副本";
  return "环境快照";
}

const DEFAULT_SYSTEM_DISK_GIB = 24;
const DEFAULT_USERDATA_DISK_GIB = 32;

/** Formats raw byte counts adaptively in KB, MB, or GB for storage telemetry. */
export function formatStorageBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  const gib = 1024 ** 3;
  const mib = 1024 ** 2;
  const kib = 1024;
  if (bytes >= gib) return `${(bytes / gib).toFixed(1)} GB`;
  if (bytes >= mib) return `${(bytes / mib).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / kib))} KB`;
}

/** Formats snapshot disk usage adaptively in KB/MB/GB while clarifying CoW shared-block semantics. */
export function formatSnapshotSize(bytes: number, method?: string): string {
  const cow = isCowSnapshotMethod(method);
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return cow ? "写时复制 · 几乎不占额外空间" : "0 MB";
  }
  const formatted = formatStorageBytes(bytes);
  return cow ? `写时复制 · 数据盘 ${formatted}（共享块，增量极小）` : `实占 ${formatted}`;
}

const storageQueryKey = [...queryKeys.environment.all(), "storage"] as const;
const snapshotsQueryKey = [...queryKeys.environment.all(), "snapshots"] as const;
type SnapshotListResponse = components["schemas"]["SnapshotListResponse"];
type SnapshotItem = components["schemas"]["SnapshotItem"];

/** Manages local VM storage directory inspection, migration, and recovery inside an illustrated Vault card. */
export function EnvironmentStorage({
  status,
  setupProxy: _setupProxy,
  onConfigureProxy: _onConfigureProxy,
  onStartEnvironment,
  onConfirm,
}: EnvironmentStorageProps) {
  const activeQueryClient = useActiveQueryClient();
  const storeWindowVisible = useWorkbenchStore((state) => state.windowVisible);
  const nativeWindowVisible = useWindowVisibility();
  const windowVisible = storeWindowVisible && nativeWindowVisible;
  const { appearance } = useAppearance();
  const reducedMotion = useReducedMotionActive(reducedMotionMode(appearance));
  const animateSprites = windowVisible && !reducedMotion;

  const [pending, setPending] = useState<PendingStorageOp | null>(null);
  const [directory, setDirectory] = useState("");
  const [snapshotLabel, setSnapshotLabel] = useState("");
  const [snapshotNotice, setSnapshotNotice] = useState("");
  const [actionError, setActionError] = useState("");
  const [bouncing, setBouncing] = useState(false);
  const bounceTimerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (bounceTimerRef.current !== null) {
        window.clearTimeout(bounceTimerRef.current);
        bounceTimerRef.current = null;
      }
    },
    [],
  );

  const job = status.job;
  const storageJob =
    job?.kind === "storage" || job?.kind === "storage-recovery" || job?.kind === "snapshot-restore";
  const skipRead =
    Boolean(pending && job?.id === pending.previousJob) || Boolean(storageJob && job?.running);

  const storageQuery = useQuery<EnvironmentStorageLocation>(
    {
      queryKey: storageQueryKey,
      enabled: !skipRead,
      queryFn: async ({ signal }) =>
        (await unwrapApi(
          apiClient.GET("/api/environment/storage", { signal }),
          "/environment/storage",
          "GET",
        )) as EnvironmentStorageLocation,
    },
    activeQueryClient,
  );

  const snapshotsQuery = useQuery<SnapshotListResponse | null>(
    {
      queryKey: snapshotsQueryKey,
      enabled: !skipRead,
      retry: false,
      queryFn: async ({ signal }) => {
        try {
          return await unwrapApi(
            apiClient.GET("/api/environment/snapshots", { signal }),
            "/environment/snapshots",
            "GET",
          );
        } catch {
          return null;
        }
      },
    },
    activeQueryClient,
  );

  const createSnapshotMutation = useMutation<SnapshotItem, Error, string>(
    {
      mutationFn: (label) =>
        unwrapApi(
          apiClient.POST("/api/environment/snapshots", { body: { label } }),
          "/environment/snapshots",
          "POST",
        ),
      onSuccess: (item) => {
        setSnapshotLabel("");
        setSnapshotNotice(`已创建快照「${item.label}」（${formatSnapshotMethod(item.method)}）`);
        setActionError("");
        void activeQueryClient.invalidateQueries({ queryKey: snapshotsQueryKey });
      },
      onError: (failure) => setActionError(getErrorMessage(failure)),
    },
    activeQueryClient,
  );

  const restoreSnapshotMutation = useMutation<{ id: string }, Error, string>(
    {
      mutationFn: (id) =>
        unwrapApi(
          apiClient.POST("/api/environment/snapshots/{id}/restore", { params: { path: { id } } }),
          `/environment/snapshots/${id}/restore`,
          "POST",
        ),
      onSuccess: (accepted) => {
        setSnapshotNotice("已开始回滚环境快照，请等待任务完成…");
        setActionError("");
        setPending({ id: accepted.id, previousJob: job?.id, kind: "snapshot-restore" });
      },
      onError: (failure) => setActionError(getErrorMessage(failure)),
    },
    activeQueryClient,
  );

  const deleteSnapshotMutation = useMutation<{ deleted: boolean; id: string }, Error, string>(
    {
      mutationFn: (id) =>
        unwrapApi(
          apiClient.DELETE("/api/environment/snapshots/{id}", { params: { path: { id } } }),
          `/environment/snapshots/${id}`,
          "DELETE",
        ),
      onSuccess: () => {
        setSnapshotNotice("已删除快照");
        void activeQueryClient.invalidateQueries({ queryKey: snapshotsQueryKey });
      },
      onError: (failure) => setActionError(getErrorMessage(failure)),
    },
    activeQueryClient,
  );

  const location = storageQuery.data ?? null;
  const recovery = status.storage_recovery?.required ? status.storage_recovery : location?.recovery;

  useEffect(() => {
    if (skipRead) return;
    if (storageQuery.error) {
      setActionError(getErrorMessage(storageQuery.error));
      setPending(null);
      return;
    }
    if (!location || !pending) return;
    setPending(null);
    if (job?.id === pending.id && job.error) {
      if (pending.kind === "snapshot-restore") setSnapshotNotice("");
      setActionError(job.error);
    } else if (
      job?.id === pending.id ||
      (location.directory && location.directory === pending.path)
    ) {
      if (pending.kind === "snapshot-restore") {
        setSnapshotNotice("已完成环境快照回滚");
        void activeQueryClient.invalidateQueries({ queryKey: snapshotsQueryKey });
      } else {
        setDirectory("");
      }
      setActionError("");
    } else {
      if (pending.kind === "snapshot-restore") setSnapshotNotice("");
      setActionError("操作已结束，请核对当前环境目录后重试。");
    }
  }, [skipRead, location, storageQuery.error, pending, job?.id, job?.error, activeQueryClient]);

  useEffect(() => {
    if (!skipRead) {
      void activeQueryClient.invalidateQueries({ queryKey: storageQueryKey });
    }
  }, [skipRead, activeQueryClient]);

  const applyMutation = useMutation<
    { id: string },
    Error,
    { path: string; previous: string; migrate?: boolean }
  >(
    {
      mutationFn: ({ path, previous, migrate }) =>
        unwrapApi(
          apiClient.POST("/api/environment/storage", {
            body: { directory: path, previous, migrate },
          }),
          "/environment/storage",
          "POST",
        ),
      onMutate: () => setActionError(""),
      onSuccess: (accepted, vars) => {
        setPending({ id: accepted.id, previousJob: job?.id, path: vars.path });
      },
      onError: (failure) => setActionError(getErrorMessage(failure)),
    },
    activeQueryClient,
  );

  const recoverMutation = useMutation<{ id: string }, Error, void>(
    {
      mutationFn: () =>
        unwrapApi(
          apiClient.POST("/api/environment/storage/recover", { body: {} }),
          "/environment/storage/recover",
          "POST",
        ),
      onMutate: () => setActionError(""),
      onSuccess: (accepted) => {
        setPending({ id: accepted.id, previousJob: job?.id });
      },
      onError: (failure) => setActionError(getErrorMessage(failure)),
    },
    activeQueryClient,
  );

  const submitting = applyMutation.isPending || recoverMutation.isPending;
  const busy = submitting || Boolean(pending) || Boolean(job?.running);
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const error = actionError;

  const systemDiskGiB =
    typeof location?.system_disk_gib === "number" &&
    Number.isFinite(location.system_disk_gib) &&
    location.system_disk_gib > 0
      ? location.system_disk_gib
      : DEFAULT_SYSTEM_DISK_GIB;
  const userdataDiskGiB =
    typeof location?.userdata_disk_gib === "number" &&
    Number.isFinite(location.userdata_disk_gib) &&
    location.userdata_disk_gib > 0
      ? location.userdata_disk_gib
      : DEFAULT_USERDATA_DISK_GIB;
  const totalQuotaGiB = systemDiskGiB + userdataDiskGiB;
  const rawUsedBytes = location?.disk_used_bytes ?? location?.used_bytes;
  const rawAvailableBytes =
    location?.disk_available_bytes ?? location?.available_bytes ?? location?.free_bytes;
  const rawTotalBytes = location?.disk_total_bytes ?? location?.total_bytes;
  const usedBytes =
    typeof rawUsedBytes === "number" && Number.isFinite(rawUsedBytes) && rawUsedBytes >= 0
      ? rawUsedBytes
      : null;
  const availableBytes =
    typeof rawAvailableBytes === "number" &&
    Number.isFinite(rawAvailableBytes) &&
    rawAvailableBytes >= 0
      ? rawAvailableBytes
      : null;
  const totalBytes =
    typeof rawTotalBytes === "number" && Number.isFinite(rawTotalBytes) && rawTotalBytes > 0
      ? rawTotalBytes
      : usedBytes !== null && availableBytes !== null && usedBytes + availableBytes > 0
        ? usedBytes + availableBytes
        : null;
  const diskUsedPct =
    usedBytes !== null && totalBytes !== null && totalBytes > 0
      ? Math.min(100, Math.max(0, Math.round((usedBytes / totalBytes) * 100)))
      : null;
  const snapshotsList = snapshotsQuery.data?.snapshots ?? [];
  const snapshotCount = snapshotsList.length;
  const cowSnapshots = snapshotsList.filter((item) => isCowSnapshotMethod(item.method));
  const fullCopySnapshots = snapshotsList.filter((item) => !isCowSnapshotMethod(item.method));
  const hasCowSnapshots = cowSnapshots.length > 0;
  const allCowSnapshots = snapshotCount > 0 && fullCopySnapshots.length === 0;
  const fullCopyBytes = fullCopySnapshots.reduce(
    (sum, item) =>
      sum + (Number.isFinite(item.size_bytes) && item.size_bytes > 0 ? item.size_bytes : 0),
    0,
  );
  const maxCowDiskBytes = cowSnapshots.reduce(
    (max, item) =>
      Math.max(max, Number.isFinite(item.size_bytes) && item.size_bytes > 0 ? item.size_bytes : 0),
    0,
  );
  const dataDiskName = snapshotsQuery.data?.disk_name || "";

  const choose = async () => {
    setActionError("");
    try {
      const selected = await native<string>("chooseFolder", { purpose: "environmentStorage" });
      if (selected) setDirectory(selected);
    } catch {
      setActionError("未能选择文件夹，请直接填写绝对路径。");
    }
  };

  const apply = async () => {
    if (!location?.directory || busyRef.current || recovery?.required) return;
    const path = directory.trim();
    if (
      location.has_environment &&
      !(await onConfirm({
        title: "迁移本机环境？",
        body: `将停止环境并迁移虚拟磁盘至 ${path}，原数据保留备份。`,
        confirm: "迁移环境",
      }))
    ) {
      return;
    }
    if (busyRef.current) return;
    applyMutation.mutate({
      path,
      previous: location.directory,
      migrate: location.has_environment,
    });
  };

  const recover = () => {
    if (busy) return;
    recoverMutation.mutate();
  };

  const triggerVaultBounce = () => {
    if (!animateSprites) return;
    if (bounceTimerRef.current !== null) {
      window.clearTimeout(bounceTimerRef.current);
    }
    setBouncing(true);
    bounceTimerRef.current = window.setTimeout(() => {
      bounceTimerRef.current = null;
      setBouncing(false);
    }, 260);
  };

  const vaultImgSrc = selectEquipmentImage("storage_vault", { animated: animateSprites });
  const canApply =
    !busy &&
    Boolean(location?.directory) &&
    Boolean(directory.trim()) &&
    directory.trim() !== location?.directory;

  const statusBadge = recovery?.required ? (
    <span
      className={`${STATUS_BADGE} px-2 py-0.5 rounded-full text-[var(--tone-danger-ink,var(--dh-danger-ink))] bg-[var(--tone-danger-soft,var(--dh-danger-soft))]`}
    >
      <ShieldAlert size={11} strokeWidth={1.5} aria-hidden="true" />
      需要恢复
    </span>
  ) : !location ? (
    <span
      className={`${STATUS_BADGE} px-2 py-0.5 rounded-full text-[var(--tone-ink-muted,var(--dh-ink-muted))] bg-[var(--tone-bg-muted,var(--dh-bg-muted))]`}
    >
      <span
        className="w-1.5 h-1.5 rounded-full bg-[var(--tone-ink-faint,var(--dh-ink-faint))]"
        aria-hidden="true"
      />
      读取中
    </span>
  ) : location.has_environment ? (
    <span
      className={`${STATUS_BADGE} px-2 py-0.5 rounded-full text-[var(--tone-success-ink,var(--dh-success-ink))] bg-[var(--tone-success-soft,var(--dh-success-soft))]`}
    >
      <span
        className="w-1.5 h-1.5 rounded-full bg-[var(--tone-success,var(--dh-success))]"
        aria-hidden="true"
      />
      已有环境数据
    </span>
  ) : (
    <span
      className={`${STATUS_BADGE} px-2 py-0.5 rounded-full text-[var(--tone-ink-muted,var(--dh-ink-muted))] bg-[var(--tone-bg-muted,var(--dh-bg-muted))]`}
    >
      <span
        className="w-1.5 h-1.5 rounded-full bg-[var(--tone-ink-faint,var(--dh-ink-faint))]"
        aria-hidden="true"
      />
      尚未创建
    </span>
  );

  return (
    <div className="environment-storage space-y-3">
      <SettingsGroup
        title="环境存储"
        ariaLabel="本机环境存储"
        searchId="resources.storage"
        action={statusBadge}
      >
        {recovery?.required ? (
          <div className="p-5 space-y-3">
            <p role="alert" className={`${ERROR_BANNER} mt-0`}>
              <SafetyMessage message={recovery.error} />
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" className={BTN_QUIET} disabled={busy} onClick={recover}>
                {recoverMutation.isPending && (
                  <LoaderCircle
                    size={12}
                    strokeWidth={1.5}
                    className="spin motion-reduce:animate-none"
                    aria-hidden="true"
                  />
                )}
                {recoverMutation.isPending ? "正在恢复…" : "重试恢复"}
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="flex items-center gap-6 p-5 max-[640px]:flex-col max-[640px]:items-stretch">
              {/* Illustrated Storage Chamber */}
              <div className="relative flex-none flex items-center justify-center w-[156px] h-[140px] max-[640px]:w-full rounded-[var(--tone-radius-lg,10px)] border border-[var(--tone-border-subtle,var(--dh-border-subtle))] bg-[var(--tone-bg-subtle,var(--dh-bg-subtle))] overflow-hidden select-none">
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute w-[126px] h-[126px] rounded-full blur-2xl opacity-25"
                  style={{
                    background:
                      "radial-gradient(circle, color-mix(in srgb, var(--tone-accent, var(--dh-accent)) 32%, transparent) 0%, color-mix(in srgb, var(--tone-success, var(--dh-success)) 18%, transparent) 55%, transparent 74%)",
                  }}
                />
                <m.button
                  type="button"
                  data-no-press="true"
                  aria-label="查看环境存储动效"
                  onClick={triggerVaultBounce}
                  animate={
                    animateSprites
                      ? { scale: bouncing ? 1.07 : 1, translateY: bouncing ? -3 : 0 }
                      : undefined
                  }
                  transition={SPRING_SNAPPY}
                  className="relative z-10 flex items-center justify-center w-[132px] h-[124px] p-0 border-0 bg-transparent cursor-[var(--control-cursor,default)] focus-visible:rounded-xl"
                >
                  <img
                    src={vaultImgSrc}
                    alt="环境存储"
                    draggable={false}
                    className={`w-[126px] h-[120px] object-contain ${
                      animateSprites ? "equipment-float" : ""
                    }`}
                  />
                </m.button>
              </div>

              {/* Storage path + Migration bar */}
              <div className="flex-1 min-w-0 space-y-4">
                <div className="space-y-1.5">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--tone-ink-muted,var(--dh-ink-muted))]">
                    <HardDrive size={13} strokeWidth={1.5} aria-hidden="true" />
                    <span>当前目录</span>
                  </div>
                  <div className="rounded-[var(--tone-radius-md,8px)] border border-[var(--tone-border,var(--dh-border))] bg-[var(--tone-bg-subtle,var(--dh-bg-subtle))] px-3 py-2">
                    <code className="font-mono text-xs text-[var(--tone-ink,var(--dh-ink))] break-all select-text">
                      {location?.directory || "读取中…"}
                    </code>
                  </div>
                </div>

                <div className="space-y-1.5">
                  <label
                    htmlFor="storage-target-input"
                    className="block text-xs font-medium text-[var(--tone-ink-muted,var(--dh-ink-muted))]"
                  >
                    迁移位置
                  </label>
                  <div className="flex items-center gap-2 max-[520px]:flex-wrap">
                    <input
                      id="storage-target-input"
                      aria-label="新存储位置"
                      className={`${INPUT_BASE} flex-1 min-w-[180px] h-8 px-3 text-xs font-mono`}
                      value={directory}
                      onChange={(event) => {
                        setDirectory(event.target.value);
                        setActionError("");
                      }}
                      onKeyDown={(event) => {
                        if (event.nativeEvent.isComposing || isImeComposing(event)) return;
                        if (event.key === "Enter" && canApply) {
                          event.preventDefault();
                          void apply();
                        }
                      }}
                      spellCheck={false}
                      disabled={busy || !location?.directory}
                      placeholder="输入目标目录路径"
                    />
                    {nativeAvailable() && (
                      <button
                        type="button"
                        className={`${BTN_QUIET} h-8 px-3`}
                        disabled={busy || !location?.directory}
                        onClick={choose}
                      >
                        <FolderOpen size={13} strokeWidth={1.5} />
                        选择
                      </button>
                    )}
                    <button
                      type="button"
                      className={
                        canApply
                          ? `${BTN_PRIMARY} min-h-control-md h-8 px-3.5 py-1 text-xs`
                          : `${BTN_QUIET} h-8 px-3`
                      }
                      disabled={!canApply}
                      onClick={apply}
                    >
                      {applyMutation.isPending && (
                        <LoaderCircle
                          size={12}
                          strokeWidth={1.5}
                          className="spin motion-reduce:animate-none"
                          aria-hidden="true"
                        />
                      )}
                      {applyMutation.isPending
                        ? location?.has_environment
                          ? "迁移中…"
                          : "应用中…"
                        : location?.has_environment
                          ? "迁移"
                          : "应用"}
                    </button>
                  </div>
                </div>
              </div>
            </div>

            {location && (
              <section
                aria-label="磁盘空间统计"
                className="grid grid-cols-3 max-[640px]:grid-cols-1 divide-x max-[640px]:divide-x-0 max-[640px]:divide-y divide-[var(--tone-border-subtle,var(--dh-border-subtle))] border-t border-[var(--tone-border-subtle,var(--dh-border-subtle))]"
              >
                <div className="px-5 py-3.5 min-w-0 space-y-1">
                  <div className="flex items-center justify-between gap-2 text-xs text-[var(--tone-ink-muted,var(--dh-ink-muted))]">
                    <span>磁盘配额上限</span>
                    <span className="font-sans tone-tabular dh-tabular tabular-nums text-[var(--tone-ink-faint,var(--dh-ink-faint))]">
                      {totalQuotaGiB} GB
                    </span>
                  </div>
                  <div className="text-[13.5px] font-medium text-[var(--tone-ink,var(--dh-ink))] tone-tabular dh-tabular tabular-nums truncate">
                    系统 {systemDiskGiB} GB · 数据盘 {userdataDiskGiB} GB
                  </div>
                </div>

                <div className="px-5 py-3.5 min-w-0 space-y-1">
                  <div className="flex items-center justify-between gap-2 text-xs text-[var(--tone-ink-muted,var(--dh-ink-muted))]">
                    <span>{usedBytes !== null ? "磁盘空间占用" : "持久数据卷"}</span>
                    {diskUsedPct !== null && (
                      <span className="font-sans tone-tabular dh-tabular tabular-nums text-[var(--tone-ink-faint,var(--dh-ink-faint))]">
                        {diskUsedPct}%
                      </span>
                    )}
                  </div>
                  {usedBytes !== null ? (
                    <>
                      <div className="text-[13.5px] font-medium text-[var(--tone-ink,var(--dh-ink))] tone-tabular dh-tabular tabular-nums truncate">
                        {totalBytes !== null
                          ? `已用 ${formatStorageBytes(usedBytes)} / ${formatStorageBytes(totalBytes)}`
                          : `已用 ${formatStorageBytes(usedBytes)}`}
                      </div>
                      {diskUsedPct !== null && (
                        <div className="h-1.5 w-full rounded-full bg-[var(--tone-bg-muted,var(--dh-bg-muted))] overflow-hidden">
                          <div
                            className="h-full rounded-full bg-[var(--tone-primary,var(--dh-primary))]"
                            style={{ width: `${diskUsedPct}%` }}
                          />
                        </div>
                      )}
                      {availableBytes !== null && (
                        <div className="text-xs text-[var(--tone-ink-faint,var(--dh-ink-faint))] tone-tabular dh-tabular tabular-nums">
                          可用 {formatStorageBytes(availableBytes)}
                        </div>
                      )}
                    </>
                  ) : (
                    <>
                      <div className="text-[13.5px] font-medium text-[var(--tone-ink,var(--dh-ink))] truncate">
                        {location.has_environment
                          ? dataDiskName
                            ? `数据盘 · ${dataDiskName}`
                            : "独立数据盘"
                          : "未分配"}
                      </div>
                      {availableBytes !== null && (
                        <div className="text-xs text-[var(--tone-ink-faint,var(--dh-ink-faint))] leading-[1.45] tone-tabular dh-tabular tabular-nums">
                          可用 {formatStorageBytes(availableBytes)}
                        </div>
                      )}
                    </>
                  )}
                </div>

                <div className="px-5 py-3.5 min-w-0 space-y-1">
                  <div className="flex items-center justify-between gap-2 text-xs text-[var(--tone-ink-muted,var(--dh-ink-muted))]">
                    <span>快照占用</span>
                    {snapshotsQuery.data?.supported && (
                      <span className="font-sans tone-tabular dh-tabular tabular-nums text-[var(--tone-ink-faint,var(--dh-ink-faint))]">
                        {snapshotCount} 份
                      </span>
                    )}
                  </div>
                  <div className="text-[13.5px] font-medium text-[var(--tone-ink,var(--dh-ink))] tone-tabular dh-tabular tabular-nums truncate">
                    {snapshotsQuery.data?.supported
                      ? snapshotCount > 0
                        ? allCowSnapshots
                          ? maxCowDiskBytes > 0
                            ? "写时复制"
                            : "0 MB"
                          : hasCowSnapshots
                            ? fullCopyBytes > 0
                              ? `${formatStorageBytes(fullCopyBytes)}`
                              : "写时复制"
                            : fullCopyBytes > 0
                              ? `${formatStorageBytes(fullCopyBytes)}`
                              : "0 MB"
                        : "暂无"
                      : "未启用"}
                  </div>
                </div>
              </section>
            )}

            {location && !location.has_environment && !status.vm_running && onStartEnvironment && (
              <div
                role="status"
                className="mx-5 mb-5 flex items-center justify-between gap-3 rounded-[var(--tone-radius-lg,10px)] border border-[var(--tone-border,var(--dh-border))] bg-[var(--tone-bg-subtle,var(--dh-bg-subtle))] px-4 py-3 text-xs"
              >
                <span className="text-[var(--tone-ink-muted,var(--dh-ink-muted))]">
                  未创建隔离环境
                </span>
                <button
                  type="button"
                  className={`${BTN_PRIMARY} min-h-control-sm h-7 px-3 text-xs shrink-0`}
                  disabled={busy}
                  onClick={() => void onStartEnvironment()}
                >
                  <Power size={12} strokeWidth={1.5} aria-hidden="true" />
                  <span>立即启动环境</span>
                </button>
              </div>
            )}

            {status.environment_identity_directory &&
              status.environment_identity_directory !== status.environment_directory && (
                <SettingsRow label="原工作目录">
                  <code className="font-mono text-xs text-muted break-all">
                    {status.environment_identity_directory}
                  </code>
                </SettingsRow>
              )}

            {location?.backup && (
              <SettingsRow label="迁移备份">
                <code className="font-mono text-xs text-muted break-all">{location.backup}</code>
              </SettingsRow>
            )}
          </>
        )}
      </SettingsGroup>

      {/* Environment Snapshots */}
      {snapshotsQuery.data?.supported && (
        <SettingsGroup title="环境快照" ariaLabel="环境快照" searchId="resources.snapshots">
          <div className="px-4 py-3.5 flex flex-col gap-3">
            <p className="m-0 text-xs text-[var(--tone-ink-muted,var(--dh-ink-muted))] leading-[1.5]">
              记录当前隔离环境磁盘状态以便随时回滚，操作不影响宿主机项目源码。
            </p>
            <div className="flex items-center gap-1.5 flex-wrap">
              <input
                type="text"
                aria-label="快照备注名称"
                className={`${INPUT_BASE} flex-1 min-w-[160px] h-8 px-3 text-xs`}
                value={snapshotLabel}
                onChange={(e) => setSnapshotLabel(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || isImeComposing(e)) return;
                  if (e.key === "Enter" && !busy && !createSnapshotMutation.isPending) {
                    e.preventDefault();
                    createSnapshotMutation.mutate(snapshotLabel.trim());
                  }
                }}
                placeholder="快照备注（可选）"
                maxLength={64}
                disabled={busy || createSnapshotMutation.isPending}
              />
              <button
                type="button"
                className={`${BTN_PRIMARY} h-8 px-3 text-xs`}
                disabled={busy || createSnapshotMutation.isPending}
                onClick={() => createSnapshotMutation.mutate(snapshotLabel.trim())}
              >
                {createSnapshotMutation.isPending && (
                  <LoaderCircle
                    size={12}
                    strokeWidth={1.5}
                    className="spin motion-reduce:animate-none"
                    aria-hidden="true"
                  />
                )}
                {createSnapshotMutation.isPending ? "正在快照…" : "创建快照"}
              </button>
            </div>
            {snapshotNotice && (
              <p
                role="status"
                className="text-xs text-[var(--tone-success-ink,var(--dh-success-ink))] m-0"
              >
                {snapshotNotice}
              </p>
            )}
            <div className="flex flex-col divide-y divide-[var(--tone-glass-nested-border)] border border-[var(--tone-glass-nested-border)] rounded-[var(--tone-radius-lg,10px)] bg-[var(--tone-glass-nested-bg)] overflow-hidden">
              {(snapshotsQuery.data.snapshots || []).map((snap) => {
                const restoringThis =
                  restoreSnapshotMutation.isPending &&
                  restoreSnapshotMutation.variables === snap.id;
                const deletingThis =
                  deleteSnapshotMutation.isPending && deleteSnapshotMutation.variables === snap.id;
                return (
                  <div
                    key={snap.id}
                    className="px-3 py-2 flex items-center justify-between gap-2 text-xs"
                  >
                    <div className="min-w-0">
                      <div className="font-medium text-[var(--tone-ink,var(--dh-ink))] truncate">
                        {snap.label}
                      </div>
                      <div className="text-xs text-[var(--tone-ink-muted,var(--dh-ink-muted))] tone-tabular dh-tabular tabular-nums">
                        {new Date(snap.created_at).toLocaleString("zh-CN")} ·{" "}
                        {formatSnapshotSize(snap.size_bytes, snap.method)}
                      </div>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        className={`${BTN_QUIET} h-7 px-2 text-xs`}
                        disabled={
                          busy ||
                          restoreSnapshotMutation.isPending ||
                          deleteSnapshotMutation.isPending
                        }
                        onClick={async () => {
                          if (
                            await onConfirm({
                              title: `回滚至快照「${snap.label}」？`,
                              body: "将停止环境并恢复至该快照时间点，宿主机源码不受影响。",
                              confirm: "确认回滚",
                            })
                          ) {
                            restoreSnapshotMutation.mutate(snap.id);
                          }
                        }}
                      >
                        {restoringThis ? (
                          <LoaderCircle
                            size={12}
                            strokeWidth={1.5}
                            className="spin motion-reduce:animate-none"
                            aria-hidden="true"
                          />
                        ) : (
                          <RotateCcw size={12} strokeWidth={1.5} aria-hidden="true" />
                        )}
                        {restoringThis ? "回滚中…" : "回滚"}
                      </button>
                      <button
                        type="button"
                        className={`${BTN_QUIET_DANGER} h-7 px-2 text-xs`}
                        disabled={
                          busy ||
                          deleteSnapshotMutation.isPending ||
                          restoreSnapshotMutation.isPending
                        }
                        aria-label={`删除快照 ${snap.label}`}
                        onClick={async () => {
                          if (
                            await onConfirm({
                              title: `删除快照「${snap.label}」？`,
                              body: "此操作不可撤销。",
                              confirm: "删除快照",
                              danger: true,
                            })
                          ) {
                            deleteSnapshotMutation.mutate(snap.id);
                          }
                        }}
                      >
                        {deletingThis ? (
                          <LoaderCircle
                            size={12}
                            strokeWidth={1.5}
                            className="spin motion-reduce:animate-none"
                            aria-hidden="true"
                          />
                        ) : (
                          <Trash2 size={12} strokeWidth={1.5} aria-hidden="true" />
                        )}
                      </button>
                    </div>
                  </div>
                );
              })}
              {!snapshotsQuery.data.snapshots?.length && (
                <p className="m-0 py-3 px-3 text-xs text-muted text-center">暂无快照</p>
              )}
            </div>
          </div>
        </SettingsGroup>
      )}

      {storageJob && job?.running && (
        <p role="status" className="text-xs text-muted m-0 break-words">
          {job.message}
        </p>
      )}
      {error && error !== recovery?.error && (
        <p role="alert" className={ERROR_BANNER}>
          <SafetyMessage message={error} />
        </p>
      )}
    </div>
  );
}
