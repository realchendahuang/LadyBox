import { useMutation, useQuery } from "@tanstack/react-query";
import { FolderOpen } from "lucide-react";
import { useEffect, useState } from "react";
import { api, native, nativeAvailable } from "./api";
import { queryKeys } from "./api/query-client";
import {
  BTN_BASE,
  CARD_SURFACE,
  ERROR_BANNER,
  FIELD_HELP,
  INPUT_BASE,
  SUMMARY_ROW,
  useActiveQueryClient,
} from "./panel-helpers";
import { SafetyMessage } from "./safety-message";
import type { ConfirmDialogOptions, ConfirmDialogResult } from "./stores";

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
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const storageQueryKey = [...queryKeys.environment.all(), "storage"] as const;

/** Manages local VM storage directory inspection, migration, and recovery. */
export function EnvironmentStorage({ status, onConfirm }: EnvironmentStorageProps) {
  const activeQueryClient = useActiveQueryClient();
  const [pending, setPending] = useState<PendingStorageOp | null>(null);
  const [directory, setDirectory] = useState("");
  const [actionError, setActionError] = useState("");

  const job = status.job;
  const storageJob = job?.kind === "storage" || job?.kind === "storage-recovery";
  const skipRead =
    Boolean(pending && job?.id === pending.previousJob) || Boolean(storageJob && job?.running);

  const storageQuery = useQuery<EnvironmentStorageLocation>(
    {
      queryKey: storageQueryKey,
      enabled: !skipRead,
      queryFn: ({ signal }) =>
        api<EnvironmentStorageLocation>(
          "/environment/storage",
          undefined,
          undefined,
          {},
          { signal },
        ),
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
      setActionError(job.error);
    } else if (
      job?.id === pending.id ||
      (location.directory && location.directory === pending.path)
    ) {
      setDirectory("");
      setActionError("");
    } else {
      setActionError("操作已结束，请核对当前环境目录后重试。");
    }
  }, [skipRead, location, storageQuery.error, pending, job?.id, job?.error]);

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
        api<{ id: string }>("/environment/storage", { directory: path, previous, migrate }),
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
      mutationFn: (repair) => api<{ id: string }>("/environment/storage/recover", { repair }),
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
        body: `请先保存文件。Lady Box 会停止环境和终端，将虚拟磁盘复制到 ${path}，校验后再切换位置。原数据保留为备份，迁移完成后可手动启动环境。`,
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

  return (
    <section
      className={`environment-versions environment-storage mt-3 ${CARD_SURFACE}`}
      aria-label="本机环境存储"
    >
      <h4 className="mt-0 mb-2 text-md font-semibold text-strong">本机环境存储</h4>
      {recovery?.required ? (
        <>
          <p className={FIELD_HELP}>请连接迁移使用的磁盘后重试恢复。</p>
          <p role="alert" className={ERROR_BANNER}>
            <SafetyMessage message={recovery.error} />
          </p>
          <div className="storage-actions flex flex-wrap items-center gap-1.5 my-2">
            <button
              type="button"
              className={BTN_BASE}
              disabled={busy}
              onClick={() => recover(false)}
            >
              重试恢复
            </button>
            {recovery.repair_allowed && (
              <button
                type="button"
                className={BTN_BASE}
                disabled={busy}
                onClick={() => recover(true)}
              >
                修复系统助手并恢复
              </button>
            )}
          </div>
        </>
      ) : (
        <>
          <div className={SUMMARY_ROW}>
            <span>当前环境目录</span>
            <strong className="font-semibold text-strong break-words">
              {location?.directory || "正在读取…"}
            </strong>
          </div>
          {status.environment_identity_directory &&
            status.environment_identity_directory !== status.environment_directory && (
              <p className={FIELD_HELP}>
                原工作目录保留在{" "}
                <code className="break-words font-mono text-xs px-1 py-0.5 rounded-xs bg-paper">
                  {status.environment_identity_directory}
                </code>
                ，可从工作台添加为项目目录。
              </p>
            )}
          {location?.backup && (
            <p className={FIELD_HELP}>
              迁移备份位于{" "}
              <code className="break-words font-mono text-xs px-1 py-0.5 rounded-xs bg-paper">
                {location.backup}
              </code>
              ，确认新环境正常后可自行清理。
            </p>
          )}
          <label className="flex flex-col gap-[5px] text-sm font-semibold text-strong mb-3">
            新存储位置
            <input
              className={INPUT_BASE}
              value={directory}
              onChange={(e) => {
                setDirectory(e.target.value);
                setActionError("");
              }}
              spellCheck={false}
              disabled={busy || !location?.directory}
              placeholder="本地磁盘上专用空文件夹的完整路径"
            />
          </label>
          <div className="storage-actions flex flex-wrap items-center gap-2 my-2">
            {nativeAvailable() && (
              <button
                type="button"
                className={BTN_BASE}
                disabled={busy || !location?.directory}
                onClick={choose}
              >
                <FolderOpen size={14} />
                选择文件夹
              </button>
            )}
            <button
              type="button"
              className={`${BTN_BASE} disabled:opacity-100 disabled:text-muted disabled:bg-chrome`}
              disabled={
                busy ||
                !location?.directory ||
                !directory.trim() ||
                directory.trim() === location.directory
              }
              onClick={apply}
            >
              {location?.has_environment ? "迁移到此位置" : "使用此位置"}
            </button>
          </div>
        </>
      )}
      {storageJob && job?.running && (
        <p role="status" className={`${FIELD_HELP} my-2 mb-3.5 break-words`}>
          {job.message}
        </p>
      )}
      {error && error !== recovery?.error && (
        <p role="alert" className={ERROR_BANNER}>
          <SafetyMessage message={error} />
        </p>
      )}
    </section>
  );
}
