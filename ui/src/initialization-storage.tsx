import { useQuery } from "@tanstack/react-query";
import { FolderOpen } from "lucide-react";
import { useEffect, useState } from "react";
import { api, native, nativeAvailable } from "./api";
import { queryKeys } from "./api/query-client";
import type { EnvironmentStorageLocation } from "./environment-storage";
import { BTN_BASE, INPUT_BASE, useActiveQueryClient } from "./panel-helpers";

export interface InitializationStorageValue {
  location: EnvironmentStorageLocation;
  directory: string;
}

export interface InitializationStorageProps {
  value: InitializationStorageValue | null;
  onChange: (next: InitializationStorageValue) => void;
  disabled?: boolean;
}

const initStorageQueryKey = [...queryKeys.environment.all(), "storage", "init"] as const;

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Selects the initial VM storage directory during onboarding. */
export function InitializationStorage({
  value,
  onChange,
  disabled = false,
}: InitializationStorageProps) {
  const activeQueryClient = useActiveQueryClient();
  const [actionError, setActionError] = useState("");

  const storageQuery = useQuery<EnvironmentStorageLocation>(
    {
      queryKey: initStorageQueryKey,
      enabled: !value,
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

  useEffect(() => {
    if (value || !storageQuery.data) return;
    const location = storageQuery.data;
    onChange({
      location,
      directory: location.suggested_directory || location.directory || "",
    });
  }, [value, storageQuery.data, onChange]);

  const error =
    actionError || (!value && storageQuery.error ? getErrorMessage(storageQuery.error) : "");
  const locked = disabled || !value || Boolean(value.location.has_environment);

  async function choose() {
    if (!value) return;
    try {
      const directory = await native<string | undefined>("chooseFolder", {
        purpose: "environmentStorage",
      });
      if (directory) {
        onChange({ ...value, directory });
        setActionError("");
      }
    } catch (failure) {
      setActionError(getErrorMessage(failure));
    }
  }

  return (
    <section
      className="initialization-storage pt-3 border-t border-line grid gap-1.5"
      aria-label="环境存储目录"
    >
      <div className="initialization-storage-head flex items-baseline justify-between gap-2">
        <label htmlFor="initialization-directory" className="text-base font-semibold text-strong">
          存储目录
        </label>
        <span className="text-muted text-xs leading-[1.45]">保存系统镜像与持久虚拟磁盘</span>
      </div>
      <div className="initialization-directory-control flex flex-wrap min-[501px]:flex-nowrap gap-1.5">
        <input
          id="initialization-directory"
          className={`${INPUT_BASE} basis-full min-[501px]:basis-auto flex-1 min-w-0 text-sm`}
          value={value?.directory || ""}
          disabled={locked}
          spellCheck={false}
          placeholder={value ? "请输入存储目录的完整路径" : "正在读取默认目录…"}
          onChange={(event) => value && onChange({ ...value, directory: event.target.value })}
        />
        {nativeAvailable() && (
          <button
            type="button"
            className={`${BTN_BASE} flex-none min-h-control-md px-2.5 text-sm`}
            disabled={locked}
            onClick={choose}
          >
            <FolderOpen size={14} />
            选择文件夹
          </button>
        )}
      </div>
      {value?.location.has_environment && (
        <small className="initialization-storage-note text-muted text-xs leading-[1.45]">
          已有虚拟磁盘，将继续使用原目录
        </small>
      )}
      {error && (
        <p
          role="alert"
          className="initialization-inline-error mt-1 mb-0 flex items-center gap-2 text-danger text-xs"
        >
          {error}
          <button
            type="button"
            className={BTN_BASE}
            onClick={() => {
              setActionError("");
              void storageQuery.refetch();
            }}
          >
            重新读取
          </button>
        </p>
      )}
    </section>
  );
}
