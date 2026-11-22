import { useQuery } from "@tanstack/react-query";
import { FolderOpen } from "lucide-react";
import { useEffect, useState } from "react";
import { apiClient, native, nativeAvailable, unwrapApi } from "./api";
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
      queryFn: async ({ signal }) =>
        (await unwrapApi(
          apiClient.GET("/api/environment/storage", { signal }),
          "/environment/storage",
          "GET",
        )) as EnvironmentStorageLocation,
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
    <section className="initialization-storage grid gap-2" aria-label="环境存储目录">
      <label htmlFor="initialization-directory" className="text-sm font-medium text-strong">
        存储目录
      </label>
      <div className="initialization-directory-control flex flex-wrap min-[501px]:flex-nowrap gap-2">
        <input
          id="initialization-directory"
          className={`${INPUT_BASE} basis-full min-[501px]:basis-auto flex-1 min-w-0 h-control-lg px-3 text-sm`}
          value={value?.directory || ""}
          disabled={locked}
          spellCheck={false}
          placeholder={value ? "请输入目录路径" : "正在读取…"}
          onChange={(event) => value && onChange({ ...value, directory: event.target.value })}
        />
        {nativeAvailable() && (
          <button
            type="button"
            className={`${BTN_BASE} flex-none h-control-lg px-3 text-sm`}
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
          已有环境，将沿用此目录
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
