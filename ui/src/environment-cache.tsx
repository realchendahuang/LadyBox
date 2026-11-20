import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "./api";
import {
  BTN_BASE,
  CARD_SURFACE,
  ERROR_BANNER,
  FIELD_HELP,
  SUMMARY_ROW,
  useActiveQueryClient,
} from "./panel-helpers";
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
      mutationFn: () => api<CacheInventory>("/environment/cache/inventory", {}),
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
        const outcome = await api<CacheMutationOutcome>(
          `/environment/cache/${action}`,
          cleaning ? { plan_id: snapshot.plan_id, items: selectedIds } : { batch },
        );
        const nextInventory = await api<CacheInventory>("/environment/cache/inventory", {});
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
          )}）到恢复批次。\n${choices
            .map((item) => item.title)
            .join(
              "、",
            )}。\n账户、登录、会话、项目和持久磁盘保留。恢复副本仍占用空间，客户端下次使用时可能重新生成缓存。`
        : "只恢复这批缓存。正在使用的缓存和原位置新生成的数据都会保留，恢复不会覆盖它们。",
      confirm: cleaning ? "清理缓存" : "恢复缓存",
    });
    if (!confirmed) return;
    actionMutation.mutate({ action, batch, snapshot: inventory, selectedIds: selected });
  };

  return (
    <section
      className={`environment-cache mt-3 ${CARD_SURFACE}`}
      aria-label="环境清理"
      aria-busy={working}
    >
      <h4 className="mt-0 mb-2 text-md font-semibold text-strong">环境清理</h4>
      <div className="environment-version-actions flex flex-wrap items-center gap-2 my-2">
        <button
          type="button"
          className={BTN_BASE}
          disabled={disabled}
          onClick={() => inspectMutation.mutate()}
        >
          {working ? "正在处理…" : inventory ? "重新盘点" : "只读盘点"}
        </button>
        {inventory && (
          <button
            type="button"
            className={BTN_BASE}
            disabled={disabled || !selected.length}
            onClick={() => mutate("clean")}
          >
            清理所选缓存{selected.length ? `（${selected.length}）` : ""}
          </button>
        )}
      </div>
      {error && (
        <p role="alert" className={ERROR_BANNER}>
          {error}
        </p>
      )}
      {result && (
        <div
          role="status"
          className="cache-result px-3 py-2.5 border border-ds-card-border rounded-md mt-2 bg-paper text-sm"
        >
          <strong className="text-strong font-semibold">
            {result.status === "partial"
              ? "部分项目未完成，请查看原因"
              : result.action === "clean"
                ? "缓存清理完成，恢复副本已保留"
                : "缓存恢复完成"}
          </strong>
          {result.outcomes.map((item) => (
            <p key={item.id} className="mt-1 mb-0 text-xs text-muted">
              {result.titles[item.id] || item.id}：{item.reason}
            </p>
          ))}
        </div>
      )}
      {inventory && (
        <>
          {inventory.notice && <p className={FIELD_HELP}>{inventory.notice}</p>}
          <div className="cache-items grid gap-2 my-3">
            {inventory.items
              .filter((item) => item.state !== "absent")
              .map((item) => (
                <label
                  className="check-line cache-item flex flex-row flex-wrap sm:flex-nowrap items-start gap-2.5 px-3.5 py-3 border border-ds-card-border rounded-md bg-paper text-sm text-ink"
                  key={item.id}
                >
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
                  <span className="flex-1 min-w-0">
                    <strong className="text-base font-medium text-strong">{item.title}</strong>
                    <small className="block text-muted text-xs mt-0.5 break-words">
                      {item.location}
                    </small>
                    <small className="block text-muted text-xs mt-0.5 break-words">
                      {item.reason}
                    </small>
                  </span>
                  <span className="cache-size w-full sm:w-auto text-left sm:text-right pl-[22px] sm:pl-0 whitespace-nowrap text-sm tabular-nums text-strong">
                    {formatCacheSize(item.bytes)}
                    <small className="block text-muted text-xs font-normal">
                      {item.files} 个文件
                    </small>
                  </span>
                </label>
              ))}
          </div>
          {!inventory.items.some((item) => item.state !== "absent") && (
            <p className={FIELD_HELP}>未发现允许清单中的缓存。</p>
          )}
          <section
            className="cache-protected px-3 py-2.5 border border-ds-card-border rounded-md mt-2 bg-paper text-sm"
            aria-label="受保护资料"
          >
            <strong className="text-strong font-semibold">受保护资料（自动保留）</strong>
            {inventory.protected.map((item) => (
              <p key={item.title} className="mt-1 mb-0 text-xs text-muted">
                {item.title}：发现 {item.present} 处
                {item.unknown ? `，${item.unknown} 处无法确认` : ""}
              </p>
            ))}
          </section>
          <section className="cache-recovery mt-3" aria-label="缓存恢复批次">
            <h4 className="m-0 mb-2 text-md font-semibold text-strong">缓存恢复批次</h4>
            {!inventory.batches.length && <p className={FIELD_HELP}>暂无可恢复批次。</p>}
            {inventory.batches.map((batch) => (
              <div className={SUMMARY_ROW} key={batch.id}>
                <span>
                  {new Date(batch.created_at * 1000).toLocaleString()} · {batch.count} 项缓存
                </span>
                <button
                  type="button"
                  className={BTN_BASE}
                  disabled={disabled}
                  onClick={() => mutate("restore", batch.id)}
                >
                  恢复此批缓存
                </button>
              </div>
            ))}
          </section>
        </>
      )}
    </section>
  );
}
