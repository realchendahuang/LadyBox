import { useMutation } from "@tanstack/react-query";
import { LoaderCircle, RotateCcw, ShieldCheck, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { apiClient, unwrapApi } from "./api";
import { useSettingsSearchTarget } from "./features/settings/SettingsPrimitives";
import { BTN_PRIMARY, BTN_QUIET, ERROR_BANNER, useActiveQueryClient } from "./panel-helpers";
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
  onExpandedChange?: (expanded: boolean) => void;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Scans allowlisted guest caches, moves selected caches into recovery batches, and restores batches. */
export function EnvironmentCache({ status, onConfirm, onExpandedChange }: EnvironmentCacheProps) {
  const activeQueryClient = useActiveQueryClient();
  const { ref, highlighted } = useSettingsSearchTarget<HTMLElement>("maintenance.cache");
  const [inventory, setInventory] = useState<CacheInventory | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [result, setResult] = useState<CacheActionResult | null>(null);

  useEffect(() => {
    onExpandedChange?.(Boolean(inventory || result));
    return () => onExpandedChange?.(false);
  }, [inventory, result, onExpandedChange]);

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
  const totalBytes = visibleItems.reduce((sum, item) => sum + item.bytes, 0);

  return (
    <section
      ref={ref}
      data-settings-search-id="maintenance.cache"
      data-settings-search-highlighted={highlighted ? "true" : undefined}
      aria-label="环境清理"
      aria-busy={working}
      className={`environment-cache h-full flex flex-col rounded-[16px] border border-ds-card-border bg-[var(--claude-bg-elevated)] shadow-xs overflow-hidden ${
        highlighted ? "ring-2 ring-inset ring-focus/45" : ""
      }`}
    >
      <div className="p-5 flex-1 flex flex-col">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="flex-none w-9 h-9 rounded-[10px] border border-ds-hairline/80 bg-chrome/65 dark:bg-chrome-dark/65 flex items-center justify-center text-accent">
              <Trash2 size={16} strokeWidth={1.55} aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <div className="text-[14px] font-medium text-strong truncate">环境缓存</div>
              <div className="text-2xs text-subtle mt-0.5">白名单可恢复清理</div>
            </div>
          </div>

          <span
            className={`flex-none px-2 py-0.5 rounded-pill text-[11px] font-medium border ${
              inventory
                ? "text-[var(--claude-clay-ink)] bg-[color-mix(in_srgb,var(--claude-clay)_12%,transparent)] border-[color-mix(in_srgb,var(--claude-clay)_24%,transparent)] font-mono tabular-nums"
                : status.ready
                  ? "text-[var(--claude-mineral-deep)] dark:text-[var(--claude-cactus)] bg-[color-mix(in_srgb,var(--claude-mineral)_13%,transparent)] border-[color-mix(in_srgb,var(--claude-mineral)_26%,transparent)]"
                  : "text-muted bg-chrome-dark/70 border-ds-hairline"
            }`}
          >
            {inventory ? formatCacheSize(totalBytes) : status.ready ? "可扫描" : "需启动环境"}
          </span>
        </div>

        <p className="m-0 mt-3 text-xs leading-[1.6] text-muted">
          {inventory?.notice ||
            "安全扫描客机浏览器与包管理临时缓存，清理时自动移入可恢复批次，账户与项目文件始终受保护。"}
        </p>

        <div className="mt-auto pt-4 flex flex-wrap items-center justify-between gap-2">
          <span className="text-2xs text-subtle">
            {!status.ready ? "启动隔离环境后即可扫描" : "支持随时按批次撤回"}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              className={`${BTN_QUIET} h-8 px-3`}
              disabled={disabled}
              onClick={() => inspectMutation.mutate()}
            >
              {working && <LoaderCircle size={12} className="spin motion-reduce:animate-none" />}
              {working ? "处理中" : inventory ? "重新扫描" : "扫描"}
            </button>
            {inventory && (
              <button
                type="button"
                className={
                  selected.length
                    ? `${BTN_PRIMARY} min-h-control-md h-8 px-3.5 py-1 text-xs`
                    : `${BTN_QUIET} h-8 px-3`
                }
                disabled={disabled || !selected.length}
                onClick={() => mutate("clean")}
              >
                清理所选{selected.length ? `（${selected.length}）` : ""}
              </button>
            )}
          </div>
        </div>
      </div>

      {inventory && (
        <div className="border-t border-ds-hairline/80 divide-y divide-ds-hairline/80 bg-paper/45 dark:bg-chrome-dark/30">
          {!visibleItems.length && (
            <div className="px-5 py-3.5 text-xs text-muted">无可清理缓存</div>
          )}

          {visibleItems.map((item) => (
            <label
              key={item.id}
              className="check-line cache-item flex items-center justify-between gap-4 px-5 py-3 cursor-pointer hover:bg-hover/40 transition-colors duration-[60ms]"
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
                  <div className="text-[13px] font-medium text-strong truncate">{item.title}</div>
                  <div className="text-xs font-mono text-muted truncate" title={item.location}>
                    {item.location}
                  </div>
                </div>
              </div>
              <div className="text-right whitespace-nowrap text-xs font-mono tabular-nums text-strong">
                {formatCacheSize(item.bytes)}
                <span className="block text-2xs text-muted font-sans font-normal">
                  {item.files} 项
                </span>
              </div>
            </label>
          ))}

          {inventory.protected.length > 0 && (
            <section
              className="flex items-center justify-between gap-3 px-5 py-3 text-xs"
              aria-label="受保护资料"
            >
              <span className="inline-flex items-center gap-1.5 font-medium text-strong">
                <ShieldCheck
                  size={13}
                  strokeWidth={1.65}
                  className="text-success"
                  aria-hidden="true"
                />
                自动保留
              </span>
              <span className="text-muted text-right">
                {inventory.protected.map((item) => `${item.title} ${item.present}`).join(" · ")}
              </span>
            </section>
          )}

          {inventory.batches.map((batch) => (
            <div
              key={batch.id}
              className="flex items-center justify-between gap-3 px-5 py-3 text-xs"
            >
              <div className="min-w-0">
                <div className="font-medium text-strong">恢复批次</div>
                <div className="text-muted tabular-nums mt-0.5">
                  {new Date(batch.created_at * 1000).toLocaleString()} · {batch.count} 项
                </div>
              </div>
              <button
                type="button"
                className={`${BTN_QUIET} h-7 px-2.5`}
                disabled={disabled}
                onClick={() => mutate("restore", batch.id)}
              >
                <RotateCcw size={12} strokeWidth={1.65} aria-hidden="true" />
                恢复
              </button>
            </div>
          ))}
        </div>
      )}

      {result && (
        <div
          role="status"
          className="cache-result border-t border-ds-hairline/80 px-5 py-3 bg-chrome/45 text-xs text-strong space-y-1"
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
        <p role="alert" className={`${ERROR_BANNER} m-4 mt-0`}>
          {error}
        </p>
      )}
    </section>
  );
}
