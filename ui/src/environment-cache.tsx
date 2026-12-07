import { useMutation } from "@tanstack/react-query";
import { LoaderCircle, RotateCcw, ShieldCheck, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { apiClient, unwrapApi } from "./api";
import { useSettingsSearchTarget } from "./features/settings/SettingsPrimitives";
import {
  BTN_PRIMARY,
  BTN_QUIET,
  BTN_QUIET_DANGER,
  ERROR_BANNER,
  STATUS_BADGE,
  useActiveQueryClient,
} from "./panel-helpers";
import type { ConfirmDialogOptions, ConfirmDialogResult } from "./stores";

function formatCacheSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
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
  bytes?: number;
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
  freed_bytes?: number;
  outcomes: Array<{ id: string; reason: string }>;
}

type CacheAction = "clean" | "restore" | "purge";

interface CacheActionResult extends CacheMutationOutcome {
  action: CacheAction;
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
        setError(getErrorMessage(failure));
      },
    },
    activeQueryClient,
  );

  const actionMutation = useMutation<
    {
      outcome: CacheMutationOutcome;
      action: CacheAction;
      titles: Record<string, string>;
      nextInventory: CacheInventory;
    },
    Error,
    { action: CacheAction; batch?: string; snapshot: CacheInventory; selectedIds: string[] }
  >(
    {
      mutationFn: async ({ action, batch, snapshot, selectedIds }) => {
        const outcome = (await unwrapApi(
          action === "clean"
            ? apiClient.POST("/api/environment/cache/clean", {
                body: { plan_id: snapshot.plan_id, items: selectedIds },
              })
            : action === "purge"
              ? apiClient.POST("/api/environment/cache/purge", { body: { batch } })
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
        setError(getErrorMessage(failure));
      },
    },
    activeQueryClient,
  );

  const scanning = inspectMutation.isPending;
  const cleaning = actionMutation.isPending && actionMutation.variables?.action === "clean";
  const restoringBatch =
    actionMutation.isPending && actionMutation.variables?.action === "restore"
      ? (actionMutation.variables.batch ?? "")
      : "";
  const purgingBatch =
    actionMutation.isPending && actionMutation.variables?.action === "purge"
      ? (actionMutation.variables.batch ?? "")
      : "";
  const working = scanning || actionMutation.isPending;
  const disabled = working || !status.ready || Boolean(status.job?.running);

  const mutate = async (action: CacheAction, batch?: string, batchBytes?: number) => {
    if (!inventory) return;
    const cleaning = action === "clean";
    const purging = action === "purge";
    const choices = inventory.items.filter((item) => selected.includes(item.id));
    const confirmed = await onConfirm({
      title: cleaning
        ? "清理所选缓存？"
        : purging
          ? "永久清理恢复批次并释放空间？"
          : "恢复这批缓存？",
      body: cleaning
        ? `移入恢复批次（${choices.length} 项 · ${formatCacheSize(
            choices.reduce((total, item) => total + item.bytes, 0),
          )}），账号与项目保留。`
        : purging
          ? batchBytes && batchBytes > 0
            ? `预计释放 ${formatCacheSize(batchBytes)}，删除后无法恢复。`
            : "永久删除归档缓存，无法恢复。"
          : "仅恢复此批缓存，不覆盖现有数据。",
      confirm: cleaning ? "清理缓存" : purging ? "永久清理" : "恢复缓存",
      danger: purging,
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
      className={`environment-cache tone-card dh-card border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] h-full flex flex-col overflow-hidden ${
        highlighted ? "ring-2 ring-inset ring-[var(--tone-accent,var(--dh-accent))]/45" : ""
      }`}
    >
      <div className="p-5 flex-1 flex flex-col">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="flex-none w-9 h-9 rounded-[var(--tone-radius-md,8px)] border border-[var(--tone-glass-nested-border)] bg-[var(--tone-glass-nested-bg)] flex items-center justify-center text-[var(--tone-ink,var(--dh-ink))]">
              <Trash2 size={16} strokeWidth={1.5} aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <div className="text-[14px] font-medium text-[var(--tone-ink,var(--dh-ink))] truncate">
                环境缓存
              </div>
              <div className="text-xs text-[var(--tone-ink-muted,var(--dh-ink-muted))] mt-0.5 leading-[1.4]">
                仅清理可重建缓存，项目文件与账号凭据始终保留
              </div>
            </div>
          </div>

          <span
            className={`flex-none ${STATUS_BADGE} px-2 py-0.5 rounded-full font-sans tone-tabular dh-tabular tabular-nums ${
              inventory
                ? "text-[var(--tone-ink,var(--dh-ink))] bg-[var(--tone-bg-muted,var(--dh-bg-muted))]"
                : status.ready
                  ? "text-[var(--tone-success-ink,var(--dh-success-ink))] bg-[var(--tone-success-soft,var(--dh-success-soft))]"
                  : "text-[var(--tone-ink-muted,var(--dh-ink-muted))] bg-[var(--tone-bg-muted,var(--dh-bg-muted))]"
            }`}
          >
            {!inventory && (
              <span
                className={`w-1.5 h-1.5 rounded-full ${
                  status.ready
                    ? "bg-[var(--tone-success,var(--dh-success))]"
                    : "bg-[var(--tone-ink-faint,var(--dh-ink-faint))]"
                }`}
                aria-hidden="true"
              />
            )}
            {inventory ? formatCacheSize(totalBytes) : status.ready ? "可扫描" : "需启动环境"}
          </span>
        </div>

        <div className="mt-auto pt-4 flex flex-wrap items-center justify-end gap-2">
          <div className="flex items-center gap-2">
            <button
              type="button"
              className={`${BTN_QUIET} h-8 px-3`}
              disabled={disabled}
              onClick={() => inspectMutation.mutate()}
            >
              {scanning && (
                <LoaderCircle
                  size={12}
                  strokeWidth={1.5}
                  className="spin motion-reduce:animate-none"
                  aria-hidden="true"
                />
              )}
              {scanning ? "扫描中…" : inventory ? "重新扫描" : "扫描"}
            </button>
            {inventory && (
              <button
                type="button"
                className={`${
                  selected.length
                    ? `${BTN_PRIMARY} min-h-control-md h-8 px-3.5 py-1 text-xs`
                    : `${BTN_QUIET} h-8 px-3`
                } tone-tabular dh-tabular tabular-nums`}
                disabled={disabled || !selected.length}
                onClick={() => mutate("clean")}
              >
                {cleaning && (
                  <LoaderCircle
                    size={12}
                    strokeWidth={1.5}
                    className="spin motion-reduce:animate-none"
                    aria-hidden="true"
                  />
                )}
                {cleaning
                  ? "清理中…"
                  : `清理所选${selected.length ? `（${selected.length}）` : ""}`}
              </button>
            )}
          </div>
        </div>
      </div>

      {inventory && (
        <div className="border-t border-[var(--tone-border-subtle,var(--dh-border-subtle))] divide-y divide-[var(--tone-border-subtle,var(--dh-border-subtle))] bg-[var(--tone-bg-subtle,var(--dh-bg-subtle))]">
          {!visibleItems.length && (
            <div className="px-5 py-3.5 text-xs text-[var(--tone-ink-muted,var(--dh-ink-muted))]">
              无可清理缓存
            </div>
          )}

          {visibleItems.map((item) => {
            const blocked = item.state !== "ready";
            const reasonText = item.reason?.trim() || "";
            const showBlockedReason = item.state === "blocked" && Boolean(reasonText);
            return (
              <label
                key={item.id}
                className={`check-line cache-item flex items-start justify-between gap-4 px-5 py-3 transition-colors duration-[var(--tone-dur-instant,75ms)] ${
                  blocked
                    ? "cursor-default bg-[var(--tone-bg-muted,var(--dh-bg-muted))]/40"
                    : "cursor-[var(--control-cursor,default)] hover:bg-[var(--tone-bg-hover,var(--dh-bg-hover))]"
                }`}
              >
                <div className="flex items-start gap-2.5 min-w-0 flex-1">
                  <input
                    type="checkbox"
                    aria-label={item.title}
                    className="flex-none w-3.5 h-3.5 mt-0.5 accent-[var(--tone-accent,var(--dh-accent))]"
                    checked={selected.includes(item.id)}
                    disabled={disabled || blocked}
                    onChange={(event) =>
                      setSelected((previous) =>
                        event.target.checked
                          ? [...previous, item.id]
                          : previous.filter((id) => id !== item.id),
                      )
                    }
                  />
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="text-[13px] font-medium text-[var(--tone-ink,var(--dh-ink))] truncate">
                        {item.title}
                      </span>
                      {item.state === "blocked" && (
                        <span className="flex-none inline-flex items-center gap-1 px-2 py-px rounded-full text-[11px] font-medium text-[var(--tone-warning-ink,var(--dh-warning-ink))] bg-[var(--tone-warning-soft,var(--dh-warning-soft))]">
                          <span
                            className="w-1.5 h-1.5 rounded-full bg-[var(--tone-warning,var(--dh-warning))]"
                            aria-hidden="true"
                          />
                          暂不可清理
                        </span>
                      )}
                    </div>
                    <div
                      className="text-xs font-mono text-[var(--tone-ink-muted,var(--dh-ink-muted))] truncate"
                      title={item.location}
                    >
                      {item.location}
                    </div>
                    {showBlockedReason && (
                      <p className="m-0 mt-1 text-xs leading-[1.5] text-[var(--tone-warning-ink,var(--dh-warning-ink))] tone-wrap-phrase dh-wrap-phrase">
                        {reasonText}
                      </p>
                    )}
                  </div>
                </div>
                <div className="text-right whitespace-nowrap text-xs font-sans font-medium tone-tabular dh-tabular tabular-nums text-[var(--tone-ink,var(--dh-ink))]">
                  {formatCacheSize(item.bytes)}
                  <span className="block text-xs text-[var(--tone-ink-muted,var(--dh-ink-muted))] font-normal">
                    {item.files} 项
                  </span>
                </div>
              </label>
            );
          })}

          {inventory.protected.length > 0 && (
            <section
              className="flex items-center justify-between gap-3 px-5 py-3 text-xs"
              aria-label="受保护资料"
            >
              <span className="inline-flex items-center gap-1.5 font-medium text-[var(--tone-ink,var(--dh-ink))]">
                <ShieldCheck
                  size={13}
                  strokeWidth={1.5}
                  className="text-[var(--tone-success,var(--dh-success))]"
                  aria-hidden="true"
                />
                自动保留
              </span>
              <span className="text-[var(--tone-ink-muted,var(--dh-ink-muted))] text-right tone-tabular dh-tabular tabular-nums">
                {inventory.protected.map((item) => `${item.title} ${item.present}`).join(" · ")}
              </span>
            </section>
          )}

          {inventory.batches.map((batch) => {
            const restoringThis = restoringBatch === batch.id;
            const purgingThis = purgingBatch === batch.id;
            return (
              <div
                key={batch.id}
                className="flex flex-wrap items-center justify-between gap-2.5 px-5 py-3 text-xs"
              >
                <div className="min-w-0">
                  <div className="font-medium text-[var(--tone-ink,var(--dh-ink))]">恢复批次</div>
                  <div className="text-[var(--tone-ink-muted,var(--dh-ink-muted))] tone-tabular dh-tabular tabular-nums mt-0.5">
                    {new Date(batch.created_at * 1000).toLocaleString("zh-CN")} · {batch.count} 项
                    {typeof batch.bytes === "number" && batch.bytes > 0
                      ? ` · ${formatCacheSize(batch.bytes)}`
                      : ""}
                  </div>
                </div>
                <div className="flex items-center gap-1.5 flex-none">
                  <button
                    type="button"
                    className={`${BTN_QUIET} h-7 px-2.5`}
                    disabled={disabled}
                    onClick={() => void mutate("restore", batch.id)}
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
                    {restoringThis ? "恢复中…" : "恢复"}
                  </button>
                  <button
                    type="button"
                    className={`${BTN_QUIET_DANGER} h-7 px-2.5`}
                    disabled={disabled}
                    onClick={() => void mutate("purge", batch.id, batch.bytes)}
                  >
                    {purgingThis ? (
                      <LoaderCircle
                        size={12}
                        strokeWidth={1.5}
                        className="spin motion-reduce:animate-none"
                        aria-hidden="true"
                      />
                    ) : (
                      <Trash2 size={12} strokeWidth={1.5} aria-hidden="true" />
                    )}
                    {purgingThis ? "清理中…" : "永久清理释放空间"}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {result && (
        <div
          role="status"
          className="cache-result border-t border-[var(--tone-border-subtle,var(--dh-border-subtle))] px-5 py-3 bg-[var(--tone-bg-subtle,var(--dh-bg-subtle))] text-xs text-[var(--tone-ink,var(--dh-ink))] tone-tabular dh-tabular tabular-nums space-y-1"
        >
          <div className="font-medium">
            {result.status === "partial"
              ? "部分项目未完成"
              : result.action === "clean"
                ? "清理完成"
                : result.action === "purge"
                  ? typeof result.freed_bytes === "number" && result.freed_bytes > 0
                    ? `已永久清理并释放 ${formatCacheSize(result.freed_bytes)}`
                    : "已永久清理并释放空间"
                  : "恢复完成"}
          </div>
          {(result.outcomes || []).map((item) => (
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
