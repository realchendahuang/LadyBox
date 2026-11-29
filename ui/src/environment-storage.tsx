import { useMutation, useQuery } from "@tanstack/react-query";
import { FolderOpen, HardDrive, History, RotateCcw, ShieldAlert, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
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
  ERROR_BANNER,
  INPUT_BASE,
  useActiveQueryClient,
} from "./panel-helpers";
import { SafetyMessage } from "./safety-message";
import { type ConfirmDialogOptions, type ConfirmDialogResult, useWorkbenchStore } from "./stores";

export interface StorageRecoveryInfo {
  required?: boolean;
  error?: string;
  repair_allowed?: boolean;
}

export interface EnvironmentStorageLocation {
  directory?: string;
  suggested_directory?: string;
  has_environment?: boolean;
  backup?: string;
  recovery?: StorageRecoveryInfo;
}

export interface EnvironmentStorageStatus {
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

const storageQueryKey = [...queryKeys.environment.all(), "storage"] as const;
const snapshotsQueryKey = [...queryKeys.environment.all(), "snapshots"] as const;
type SnapshotListResponse = components["schemas"]["SnapshotListResponse"];
type SnapshotItem = components["schemas"]["SnapshotItem"];

/** Manages local VM storage directory inspection, migration, and recovery inside an illustrated Vault card. */
export function EnvironmentStorage({ status, onConfirm }: EnvironmentStorageProps) {
  const activeQueryClient = useActiveQueryClient();
  const windowVisible = useWorkbenchStore((state) => state.windowVisible);
  const { appearance } = useAppearance();
  const reducedMotion = useReducedMotionActive(reducedMotionMode(appearance));
  const animateSprites = windowVisible && !reducedMotion;

  const [pending, setPending] = useState<PendingStorageOp | null>(null);
  const [directory, setDirectory] = useState("");
  const [snapshotLabel, setSnapshotLabel] = useState("");
  const [snapshotNotice, setSnapshotNotice] = useState("");
  const [actionError, setActionError] = useState("");
  const [bouncing, setBouncing] = useState(false);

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
        setSnapshotNotice(`已创建快照「${item.label}」（${item.method}）`);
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
        setSnapshotNotice("已开始回滚时光机快照，请等待任务完成…");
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
        setSnapshotNotice("已完成时光机快照回滚");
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

  const recoverMutation = useMutation<{ id: string }, Error, boolean>(
    {
      mutationFn: (repair) =>
        unwrapApi(
          apiClient.POST("/api/environment/storage/recover", { body: { repair } }),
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
  const error = actionError;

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
    if (!location?.directory || busy || recovery?.required) return;
    const path = directory.trim();
    if (
      location.has_environment &&
      !(await onConfirm({
        title: "迁移本机环境？",
        body: `将停止当前环境并把虚拟磁盘复制到 ${path}，完成后原数据保留为备份。`,
        confirm: "迁移环境",
      }))
    ) {
      return;
    }
    applyMutation.mutate({
      path,
      previous: location.directory,
      migrate: location.has_environment,
    });
  };

  const recover = (repair: boolean) => {
    if (busy) return;
    recoverMutation.mutate(repair);
  };

  const triggerVaultBounce = () => {
    if (!animateSprites) return;
    setBouncing(true);
    window.setTimeout(() => setBouncing(false), 260);
  };

  const vaultImgSrc = selectEquipmentImage("storage_vault", { animated: animateSprites });
  const canApply =
    !busy &&
    Boolean(location?.directory) &&
    Boolean(directory.trim()) &&
    directory.trim() !== location?.directory;

  const statusBadge = recovery?.required ? (
    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-pill text-[11px] font-medium text-danger bg-[color-mix(in_srgb,var(--danger)_12%,transparent)] border border-[color-mix(in_srgb,var(--danger)_26%,transparent)]">
      <ShieldAlert size={11} strokeWidth={1.65} aria-hidden="true" />
      需要恢复
    </span>
  ) : location?.has_environment ? (
    <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-pill text-[11px] font-medium text-[var(--claude-mineral-deep)] dark:text-[var(--claude-cactus)] bg-[color-mix(in_srgb,var(--claude-mineral)_13%,transparent)] border border-[color-mix(in_srgb,var(--claude-mineral)_26%,transparent)]">
      <span className="w-1.5 h-1.5 rounded-full bg-success" aria-hidden="true" />
      已封存磁盘数据
    </span>
  ) : (
    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-pill text-[11px] font-medium text-muted bg-chrome-dark/70 border border-ds-card-border">
      待初始化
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
              <button
                type="button"
                className={BTN_QUIET}
                disabled={busy}
                onClick={() => recover(false)}
              >
                重试恢复
              </button>
              {recovery.repair_allowed && (
                <button
                  type="button"
                  className={BTN_QUIET}
                  disabled={busy}
                  onClick={() => recover(true)}
                >
                  修复并恢复
                </button>
              )}
            </div>
          </div>
        ) : (
          <>
            <div className="flex items-center gap-6 p-5 max-[640px]:flex-col max-[640px]:items-stretch">
              {/* Illustrated Storage Relic Vault Chamber */}
              <div className="relative flex-none flex items-center justify-center w-[156px] h-[140px] max-[640px]:w-full rounded-[12px] border border-ds-hairline/90 bg-[linear-gradient(180deg,color-mix(in_srgb,var(--chrome)_72%,var(--paper))_0%,color-mix(in_srgb,var(--chrome-dark)_52%,var(--paper))_100%)] dark:bg-[linear-gradient(180deg,color-mix(in_srgb,var(--chrome-dark)_72%,var(--paper))_0%,color-mix(in_srgb,var(--chrome)_56%,var(--paper))_100%)] overflow-hidden select-none">
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute w-[126px] h-[126px] rounded-full blur-2xl opacity-25"
                  style={{
                    background:
                      "radial-gradient(circle, color-mix(in srgb, var(--claude-clay) 42%, transparent) 0%, color-mix(in srgb, #f4c27a 26%, transparent) 55%, transparent 74%)",
                  }}
                />
                <m.button
                  type="button"
                  data-no-press="true"
                  aria-label="查看存储宝库动效"
                  onClick={triggerVaultBounce}
                  animate={
                    animateSprites
                      ? { scale: bouncing ? 1.07 : 1, translateY: bouncing ? -3 : 0 }
                      : undefined
                  }
                  transition={SPRING_SNAPPY}
                  className="relative z-10 flex items-center justify-center w-[132px] h-[124px] p-0 border-0 bg-transparent cursor-pointer focus-visible:outline-2 focus-visible:outline-focus focus-visible:rounded-xl"
                >
                  <img
                    src={vaultImgSrc}
                    alt="环境存储宝库"
                    draggable={false}
                    className={`w-[126px] h-[120px] object-contain drop-shadow-[0_10px_16px_rgba(20,20,19,0.12)] dark:drop-shadow-[0_12px_20px_rgba(0,0,0,0.45)] ${
                      animateSprites ? "equipment-float" : ""
                    }`}
                  />
                </m.button>
              </div>

              {/* Vault path + Migration bar */}
              <div className="flex-1 min-w-0 space-y-4">
                <div className="space-y-1.5">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-muted">
                    <HardDrive size={13} strokeWidth={1.65} aria-hidden="true" />
                    <span>当前目录</span>
                  </div>
                  <div className="rounded-[9px] border border-ds-hairline bg-chrome/65 dark:bg-chrome-dark/70 px-3 py-2">
                    <code className="font-mono text-xs text-strong break-all select-text">
                      {location?.directory || "读取中…"}
                    </code>
                  </div>
                </div>

                <div className="space-y-1.5">
                  <label
                    htmlFor="storage-target-input"
                    className="block text-xs font-medium text-muted"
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
                      spellCheck={false}
                      disabled={busy || !location?.directory}
                      placeholder="输入空目录路径以迁移环境数据"
                    />
                    {nativeAvailable() && (
                      <button
                        type="button"
                        className={`${BTN_QUIET} h-8 px-3`}
                        disabled={busy || !location?.directory}
                        onClick={choose}
                      >
                        <FolderOpen size={13} strokeWidth={1.65} />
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
                      {location?.has_environment ? "迁移" : "应用"}
                    </button>
                  </div>
                </div>
              </div>
            </div>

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

      {/* Time Machine CoW Snapshots */}
      {snapshotsQuery.data?.supported && (
        <SettingsGroup ariaLabel="盒内时光机快照">
          <div className="px-4 py-3.5 flex flex-col gap-3">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-2">
                <History size={15} className="text-accent shrink-0" />
                <div>
                  <div className="text-sm font-medium text-strong">盒内时光机快照（CoW）</div>
                  <div className="text-xs text-muted">
                    基于独立 userdata 盘写时复制秒级留档，升级工具或折腾环境前可随时一键回滚
                  </div>
                </div>
              </div>
            </div>
            <div className="flex items-center gap-1.5 flex-wrap">
              <input
                type="text"
                aria-label="快照备注名称"
                className={`${INPUT_BASE} flex-1 min-w-[160px] h-8 px-3 text-xs`}
                value={snapshotLabel}
                onChange={(e) => setSnapshotLabel(e.target.value)}
                placeholder="可选备注（如：升级 Claude CLI 前）"
                maxLength={64}
                disabled={busy || createSnapshotMutation.isPending}
              />
              <button
                type="button"
                className={`${BTN_PRIMARY} h-8 px-3 text-xs`}
                disabled={busy || createSnapshotMutation.isPending}
                onClick={() => createSnapshotMutation.mutate(snapshotLabel.trim())}
              >
                {createSnapshotMutation.isPending ? "正在快照…" : "创建快照"}
              </button>
            </div>
            {snapshotNotice && (
              <p role="status" className="text-xs text-success m-0">
                {snapshotNotice}
              </p>
            )}
            <div className="flex flex-col divide-y divide-ds-hairline border border-ds-card-border rounded-lg bg-paper overflow-hidden">
              {(snapshotsQuery.data.snapshots || []).map((snap) => (
                <div
                  key={snap.id}
                  className="px-3 py-2 flex items-center justify-between gap-2 text-xs"
                >
                  <div className="min-w-0">
                    <div className="font-medium text-strong truncate">{snap.label}</div>
                    <div className="text-[11px] text-muted tabular-nums">
                      {new Date(snap.created_at).toLocaleString("zh-CN")} ·{" "}
                      {(snap.size_bytes / 1024 ** 2).toFixed(1)} MB · {snap.method}
                    </div>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      className={`${BTN_QUIET} h-7 px-2 text-xs`}
                      disabled={busy || restoreSnapshotMutation.isPending}
                      onClick={async () => {
                        if (
                          await onConfirm({
                            title: `回滚至快照「${snap.label}」？`,
                            body: "将停止当前环境并把客机 userdata 数据盘恢复到该快照时间点（宿主机项目源码不受影响）。",
                            confirm: "确认回滚",
                          })
                        ) {
                          restoreSnapshotMutation.mutate(snap.id);
                        }
                      }}
                    >
                      <RotateCcw size={12} />
                      回滚
                    </button>
                    <button
                      type="button"
                      className={`${BTN_QUIET} h-7 px-2 text-xs text-danger`}
                      disabled={busy || deleteSnapshotMutation.isPending}
                      aria-label={`删除快照 ${snap.label}`}
                      onClick={async () => {
                        if (
                          await onConfirm({
                            title: `删除快照「${snap.label}」？`,
                            body: "删除后将无法再回滚至该时光机快照，此操作不可撤销。",
                            confirm: "删除快照",
                          })
                        ) {
                          deleteSnapshotMutation.mutate(snap.id);
                        }
                      }}
                    >
                      <Trash2 size={12} aria-hidden="true" />
                    </button>
                  </div>
                </div>
              ))}
              {!snapshotsQuery.data.snapshots?.length && (
                <p className="m-0 py-3 px-3 text-xs text-muted text-center">
                  暂无时光机快照，点击上方按钮可随时留档。
                </p>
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
