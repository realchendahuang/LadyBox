import { useMutation, useQuery } from "@tanstack/react-query";
import { FolderOpen } from "lucide-react";
import { useEffect, useState } from "react";
import { apiClient, native, nativeAvailable, unwrapApi } from "./api";
import { queryKeys } from "./api/query-client";
import { SettingsGroup, SettingsRow } from "./features/settings/SettingsPrimitives";
import { BTN_QUIET, ERROR_BANNER, INPUT_BASE, useActiveQueryClient } from "./panel-helpers";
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
      queryFn: async ({ signal }) =>
        (await unwrapApi(
          apiClient.GET("/api/environment/storage", { signal }),
          "/environment/storage",
          "GET",
        )) as EnvironmentStorageLocation,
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

  return (
    <div className="environment-storage space-y-3">
      <SettingsGroup title="环境存储" ariaLabel="本机环境存储" searchId="resources.storage">
        {recovery?.required ? (
          <div className="p-4 space-y-2.5">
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
            <SettingsRow label="当前目录">
              <code className="font-mono text-xs text-ink break-all">
                {location?.directory || "读取中…"}
              </code>
            </SettingsRow>

            <SettingsRow label="迁移位置" htmlFor="storage-target-input">
              <div className="flex items-center gap-1.5 w-[360px] max-w-full">
                <input
                  id="storage-target-input"
                  aria-label="新存储位置"
                  className={`${INPUT_BASE} flex-1 min-w-0 h-[30px] px-2.5 text-xs`}
                  value={directory}
                  onChange={(e) => {
                    setDirectory(e.target.value);
                    setActionError("");
                  }}
                  spellCheck={false}
                  disabled={busy || !location?.directory}
                  placeholder="输入空目录路径"
                />
                {nativeAvailable() && (
                  <button
                    type="button"
                    className={BTN_QUIET}
                    disabled={busy || !location?.directory}
                    onClick={choose}
                  >
                    <FolderOpen size={13} />
                    选择
                  </button>
                )}
                <button
                  type="button"
                  className={BTN_QUIET}
                  disabled={
                    busy ||
                    !location?.directory ||
                    !directory.trim() ||
                    directory.trim() === location.directory
                  }
                  onClick={apply}
                >
                  {location?.has_environment ? "迁移" : "应用"}
                </button>
              </div>
            </SettingsRow>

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
