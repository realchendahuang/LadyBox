import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { apiClient, unwrapApi } from "./api";
import { SettingsGroup, SettingsRow } from "./features/settings/SettingsPrimitives";
import { BTN_QUIET, ERROR_BANNER, useActiveQueryClient } from "./panel-helpers";
import type { ConfirmDialogOptions, ConfirmDialogResult } from "./stores";

function formatCacheSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

export interface CacheInventoryItem {
  id: string;
  title: string;
  location: string;
  reason: string;
  bytes: number;
  files: number;
  state: string;
}

export interface ProtectedCacheItem {
  title: string;
  present: number;
  unknown?: number;
}

export interface CacheRecoveryBatch {
  id: string;
  created_at: number;
  count: number;
}

export interface CacheInventory {
  plan_id: string;
  notice?: string;
  items: CacheInventoryItem[];
  protected: ProtectedCacheItem[];
  batches: CacheRecoveryBatch[];
}

interface CacheMutationOutcome {
  status?: string;
  outcomes: Array<{ id: string; reason: string }>;
}

interface CacheActionResult extends CacheMutationOutcome {
  action: "clean" | "restore";
  titles: Record<string, string>;
}

export interface EnvironmentCacheProps {
  status: {
    ready?: boolean;
    job?: { running?: boolean };
  };
  onConfirm: (options: ConfirmDialogOptions) => Promise<ConfirmDialogResult | boolean>;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Scans allowlisted guest caches, moves selected caches into recovery batches, and restores batches. */
export function EnvironmentCache({ status, onConfirm }: EnvironmentCacheProps) {
  const activeQueryClient = useActiveQueryClient();
  const [inventory, setInventory] = useState<CacheInventory | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [result, setResult] = useState<CacheActionResult | null>(null);

  const inspectMutation = useMutation<CacheInventory, Error, void>(
    {
      mutationFn: async () =>
        (await unwrapApi(
          apiClient.POST("/api/environment/cache/inventory", { body: {} }),
          "/environment/cache/inventory",
          "POST",
        )) as CacheInventory,
      onMutate: () => {
        setError("");
        setResult(null);
      },
      onSuccess: (next) => {
        setInventory(next);
        setSelected([]);
      },
      onError: (failure) => {
        setInventory(null);
        setSelected([]);
        setError(getErrorMessage(failure));
      },
    },
    activeQueryClient,
  );

  const actionMutation = useMutation<
    {
      outcome: CacheMutationOutcome;
      action: "clean" | "restore";
      titles: Record<string, string>;
      nextInventory: CacheInventory;
    },
    Error,
    { action: "clean" | "restore"; batch?: string; snapshot: CacheInventory; selectedIds: string[] }
  >(
    {
      mutationFn: async ({ action, batch, snapshot, selectedIds }) => {
        const cleaning = action === "clean";
        const outcome = (await unwrapApi(
          cleaning
            ? apiClient.POST("/api/environment/cache/clean", {
                body: { plan_id: snapshot.plan_id, items: selectedIds },
              })
            : apiClient.POST("/api/environment/cache/restore", { body: { batch } }),
          `/environment/cache/${action}`,
          "POST",
        )) as CacheMutationOutcome;
        const nextInventory = (await unwrapApi(
          apiClient.POST("/api/environment/cache/inventory", { body: {} }),
          "/environment/cache/inventory",
          "POST",
        )) as CacheInventory;
        return {
          outcome,
          action,
          titles: Object.fromEntries(snapshot.items.map((item) => [item.id, item.title])),
          nextInventory,
        };
      },
      onMutate: () => setError(""),
      onSuccess: ({ outcome, action, titles, nextInventory }) => {
        setResult({ ...outcome, action, titles });
        setInventory(nextInventory);
        setSelected([]);
      },
      onError: (failure) => {
        setInventory(null);
        setSelected([]);
        setError(getErrorMessage(failure));
      },
    },
    activeQueryClient,
  );

  const working = inspectMutation.isPending || actionMutation.isPending;
  const disabled = working || !status.ready || Boolean(status.job?.running);

  const mutate = async (action: "clean" | "restore", batch?: string) => {
    if (!inventory) return;
    const cleaning = action === "clean";
    const choices = inventory.items.filter((item) => selected.includes(item.id));
    const confirmed = await onConfirm({
      title: cleaning ? "清理所选缓存？" : "恢复这批缓存？",
      body: cleaning
        ? `将移动 ${choices.length} 项缓存（${formatCacheSize(
            choices.reduce((total, item) => total + item.bytes, 0),
          )}）到恢复批次，账户与项目文件保留。`
        : "仅恢复此批缓存，现有数据不会被覆盖。",
      confirm: cleaning ? "清理缓存" : "恢复缓存",
    });
    if (!confirmed) return;
    actionMutation.mutate({ action, batch, snapshot: inventory, selectedIds: selected });
  };

  const visibleItems = inventory?.items.filter((item) => item.state !== "absent") ?? [];

  return (
    <div className="environment-cache space-y-3" aria-busy={working}>
      <SettingsGroup title="缓存清理" ariaLabel="环境清理" searchId="maintenance.cache">
        <SettingsRow label="环境缓存" meta={inventory?.notice}>
          <div className="flex items-center gap-2">
            <button
              type="button"
              className={BTN_QUIET}
              disabled={disabled}
              onClick={() => inspectMutation.mutate()}
            >
              {working ? "处理中" : inventory ? "重新扫描" : "扫描"}
            </button>
            {inventory && (
              <button
                type="button"
                className={BTN_QUIET}
                disabled={disabled || !selected.length}
                onClick={() => mutate("clean")}
              >
                清理所选{selected.length ? `（${selected.length}）` : ""}
              </button>
            )}
          </div>
        </SettingsRow>

        {inventory && !visibleItems.length && (
          <div className="px-4 py-2.5 text-xs text-muted">无可清理缓存</div>
        )}

        {visibleItems.map((item) => (
          <label
            key={item.id}
            className="check-line cache-item flex items-center justify-between gap-3 px-4 py-2.5 cursor-pointer hover:bg-hover/40"
          >
            <div className="flex items-start gap-2.5 min-w-0 flex-1">
              <input
                type="checkbox"
                aria-label={item.title}
                className="flex-none w-3.5 h-3.5 mt-0.5 accent-accent"
                checked={selected.includes(item.id)}
                disabled={disabled || item.state !== "ready"}
                onChange={(event) =>
                  setSelected((previous) =>
                    event.target.checked
                      ? [...previous, item.id]
                      : previous.filter((id) => id !== item.id),
                  )
                }
              />
              <div className="min-w-0">
                <div className="text-sm font-medium text-strong truncate">{item.title}</div>
                <div className="text-xs text-muted truncate" title={item.location}>
                  {item.location}
                </div>
              </div>
            </div>
            <div className="text-right whitespace-nowrap text-xs font-mono tabular-nums text-strong">
              {formatCacheSize(item.bytes)}
              <span className="block text-2xs text-muted font-normal">{item.files} 项</span>
            </div>
          </label>
        ))}

        {inventory && inventory.protected.length > 0 && (
          <SettingsRow label="自动保留" aria-label="受保护资料">
            <span className="text-xs text-muted text-right">
              {inventory.protected.map((item) => `${item.title} ${item.present}`).join(" · ")}
            </span>
          </SettingsRow>
        )}

        {inventory?.batches.map((batch) => (
          <SettingsRow
            key={batch.id}
            label="恢复批次"
            meta={`${new Date(batch.created_at * 1000).toLocaleString()} · ${batch.count} 项`}
          >
            <button
              type="button"
              className={BTN_QUIET}
              disabled={disabled}
              onClick={() => mutate("restore", batch.id)}
            >
              恢复
            </button>
          </SettingsRow>
        ))}
      </SettingsGroup>

      {result && (
        <div
          role="status"
          className="cache-result px-4 py-2.5 border border-ds-card-border rounded-xl bg-ds-card text-xs text-strong space-y-1"
        >
          <div className="font-medium">
            {result.status === "partial"
              ? "部分项目未完成"
              : result.action === "clean"
                ? "清理完成"
                : "恢复完成"}
          </div>
          {result.outcomes.map((item) => (
            <div key={item.id} className="text-muted">
              {result.titles[item.id] || item.id}：{item.reason}
            </div>
          ))}
        </div>
      )}

      {error && (
        <p role="alert" className={ERROR_BANNER}>
          {error}
        </p>
      )}
    </div>
  );
}
