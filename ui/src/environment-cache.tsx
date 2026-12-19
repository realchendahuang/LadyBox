import { useMutation } from "@tanstack/react-query";
import { RotateCcw, ShieldCheck, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { apiClient, unwrapApi } from "./api";
import { ToneAlert, ToneBadge, ToneButton, ToneCheckbox } from "./components/tone";
import { useSettingsSearchTarget } from "./features/settings/SettingsPrimitives";
import { useActiveQueryClient } from "./panel-helpers";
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
      className={`environment-cache tone-card flex h-full flex-col overflow-hidden rounded-[var(--tone-radius-xl)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] ${
        highlighted ? "ring-2 ring-[var(--tone-accent)]/45 ring-inset" : ""
      }`}
    >
      <div className="flex flex-1 flex-col p-5">
        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-9 w-9 flex-none items-center justify-center rounded-[var(--tone-radius-lg)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink)]">
              <Trash2 size={16} strokeWidth={1.5} aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <div className="truncate text-[14px] font-medium text-[var(--tone-ink)]">
                环境缓存
              </div>
              <div className="mt-0.5 text-xs leading-[1.4] text-[var(--tone-ink-muted)]">
                仅清理可重建缓存，保留项目与凭据
              </div>
            </div>
          </div>

          <ToneBadge tone={inventory ? "neutral" : status.ready ? "success" : "neutral"}>
            {inventory ? formatCacheSize(totalBytes) : status.ready ? "可扫描" : "需启动环境"}
          </ToneBadge>
        </div>

        <div className="mt-auto flex flex-wrap items-center justify-end gap-1.5 pt-4">
          <ToneButton
            type="button"
            size="sm"
            variant={inventory ? "ghost" : "secondary"}
            loading={scanning}
            disabled={disabled}
            onClick={() => inspectMutation.mutate()}
          >
            {scanning ? "扫描中…" : inventory ? "重新扫描" : "扫描"}
          </ToneButton>
          {inventory && selected.length > 0 && (
            <ToneButton
              type="button"
              size="sm"
              variant="primary"
              loading={cleaning}
              className="tone-tabular tabular-nums"
              disabled={disabled}
              onClick={() => mutate("clean")}
            >
              {cleaning ? "清理中…" : `清理所选（${selected.length}）`}
            </ToneButton>
          )}
        </div>
      </div>

      {inventory && (
        <div className="divide-y divide-[var(--tone-border-subtle)] border-t border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)]">
          {!visibleItems.length && (
            <div className="px-5 py-3.5 text-xs text-[var(--tone-ink-muted)]">无可清理缓存</div>
          )}

          {visibleItems.map((item) => {
            const blocked = item.state !== "ready";
            const checkboxId = `cache-item-${item.id}`;
            const reasonText = item.reason?.trim() || "";
            const showBlockedReason = item.state === "blocked" && Boolean(reasonText);
            return (
              <label
                key={item.id}
                htmlFor={checkboxId}
                className={`check-line cache-item flex items-start justify-between gap-4 px-5 py-3 transition-colors duration-[var(--tone-dur-instant)] ${
                  blocked
                    ? "cursor-default bg-[var(--tone-bg-muted)]/40"
                    : "cursor-[var(--control-cursor,pointer)] hover:bg-[var(--tone-bg-hover)]"
                }`}
              >
                <div className="flex min-w-0 flex-1 items-start gap-2.5">
                  <ToneCheckbox
                    id={checkboxId}
                    size="sm"
                    ariaLabel={item.title}
                    className="mt-0.5"
                    checked={selected.includes(item.id)}
                    disabled={disabled || blocked}
                    onCheckedChange={(checked) =>
                      setSelected((previous) =>
                        checked
                          ? previous.includes(item.id)
                            ? previous
                            : [...previous, item.id]
                          : previous.filter((id) => id !== item.id),
                      )
                    }
                  />
                  <div className="min-w-0">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate text-[13px] font-medium text-[var(--tone-ink)]">
                        {item.title}
                      </span>
                      {item.state === "blocked" && (
                        <ToneBadge tone="warning" className="flex-none">
                          暂不可清理
                        </ToneBadge>
                      )}
                    </div>
                    <div
                      className="truncate font-mono text-xs text-[var(--tone-ink-muted)]"
                      title={item.location}
                    >
                      {item.location}
                    </div>
                    {showBlockedReason && (
                      <p className="tone-wrap-phrase m-0 mt-1 text-[length:var(--tone-text-caption)] leading-[1.5] text-[var(--tone-warning-ink)]">
                        {reasonText}
                      </p>
                    )}
                  </div>
                </div>
                <div className="tone-tabular text-right font-sans text-xs font-medium whitespace-nowrap text-[var(--tone-ink)] tabular-nums">
                  {formatCacheSize(item.bytes)}
                  <span className="block text-xs font-normal text-[var(--tone-ink-muted)]">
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
              <span className="inline-flex items-center gap-1.5 font-medium text-[var(--tone-ink)]">
                <ShieldCheck
                  size={13}
                  strokeWidth={1.5}
                  className="text-[var(--tone-success)]"
                  aria-hidden="true"
                />
                自动保留
              </span>
              <span className="tone-tabular text-right text-[var(--tone-ink-muted)] tabular-nums">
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
                className="group flex flex-wrap items-center justify-between gap-2.5 px-5 py-3 text-xs transition-colors hover:bg-[var(--tone-bg-hover)]/65"
              >
                <div className="min-w-0">
                  <div className="font-medium text-[var(--tone-ink)]">恢复批次</div>
                  <div className="tone-tabular mt-0.5 text-[var(--tone-ink-muted)] tabular-nums">
                    {new Date(batch.created_at * 1000).toLocaleString("zh-CN")} · {batch.count} 项
                    {typeof batch.bytes === "number" && batch.bytes > 0
                      ? ` · ${formatCacheSize(batch.bytes)}`
                      : ""}
                  </div>
                </div>
                <div className="flex flex-none items-center gap-1 opacity-75 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
                  <ToneButton
                    type="button"
                    size="xs"
                    variant="ghost"
                    loading={restoringThis}
                    disabled={disabled}
                    onClick={() => void mutate("restore", batch.id)}
                  >
                    <RotateCcw size={12} strokeWidth={1.5} aria-hidden="true" />
                    {restoringThis ? "恢复中…" : "恢复"}
                  </ToneButton>
                  <ToneButton
                    type="button"
                    size="xs"
                    variant="ghost"
                    loading={purgingThis}
                    className="text-danger hover:enabled:bg-[var(--tone-danger-soft)] hover:enabled:text-danger"
                    disabled={disabled}
                    onClick={() => void mutate("purge", batch.id, batch.bytes)}
                  >
                    <Trash2 size={12} strokeWidth={1.5} aria-hidden="true" />
                    {purgingThis ? "清理中…" : "永久清理释放空间"}
                  </ToneButton>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {result && (
        <div
          role="status"
          className="cache-result tone-tabular space-y-1 border-t border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-5 py-3 text-xs text-[var(--tone-ink)] tabular-nums"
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
            <div key={item.id} className="text-[var(--tone-ink-muted)]">
              {result.titles[item.id] || item.id}：{item.reason}
            </div>
          ))}
        </div>
      )}

      {error && (
        <div className="m-4 mt-0">
          <ToneAlert tone="destructive">{error}</ToneAlert>
        </div>
      )}
    </section>
  );
}
