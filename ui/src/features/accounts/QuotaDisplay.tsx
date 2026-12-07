import { Timer } from "lucide-react";
import {
  type CSSProperties,
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useState,
} from "react";
import { useWorkbenchStore } from "../../stores";
import { useWindowVisibility } from "../../window-visibility";
import type {
  ClaudeAccountProfile,
  ClaudeAccountQuota,
  ClaudeQuotaSnapshot,
  UseClaudeAccountsResult,
} from "./types";

const localTimestamp = new Intl.DateTimeFormat(undefined, {
  month: "numeric",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

const timeLabel = (seconds: number): string => localTimestamp.format(seconds * 1000);

const usageUpdatedAt = (profile: ClaudeAccountProfile): number =>
  Math.max(
    profile.quota?.five_hour?.observed_at || 0,
    profile.quota?.seven_day?.observed_at || 0,
  ) ||
  profile.usage_checked_at ||
  0;

const ageUnit = (elapsed: number): number => (elapsed < 3600 ? 60 : elapsed < 86400 ? 3600 : 86400);

function relativeTimeLabel(seconds: number, now: number): string {
  const elapsed = Math.max(0, now - seconds);
  if (elapsed < 60) return "刚刚";
  if (elapsed < 3600) return `${Math.floor(elapsed / 60)}分钟前`;
  if (elapsed < 86400) return `${Math.floor(elapsed / 3600)}小时前`;
  return `${Math.floor(elapsed / 86400)}天前`;
}

const QuotaTime = createContext<number>(0);

/** Shared tick clock so quota countdowns and relative timestamps update together cleanly. */
export function QuotaClock({
  accounts,
  active = true,
  children,
}: {
  accounts: ClaudeAccountProfile[] | null | undefined;
  active?: boolean;
  children: ReactNode;
}) {
  const nativeWindowVisible = useWindowVisibility();
  const storeWindowVisible = useWorkbenchStore((state) => state.windowVisible);
  const clockActive = active && nativeWindowVisible && storeWindowVisible;
  const [now, setNow] = useState<number>(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    if (!clockActive) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const update = () => {
      if (timer !== undefined) clearTimeout(timer);
      const millis = Date.now();
      const seconds = Math.floor(millis / 1000);
      setNow(seconds);
      let delay = Number.POSITIVE_INFINITY;
      for (const account of accounts || []) {
        const updated = usageUpdatedAt(account);
        if (updated > 0) {
          const elapsed = Math.max(0, seconds - updated);
          const unit = ageUnit(elapsed);
          delay = Math.min(delay, unit - (elapsed % unit));
        }
        for (const win of [account.quota?.five_hour, account.quota?.seven_day]) {
          if (win?.resets_at !== undefined) {
            const left = win.resets_at - seconds;
            if (left > 0) delay = Math.min(delay, left <= 60 ? 1 : ((left - 1) % 60) + 1);
          }
          const seen = win?.observed_at;
          if (win && seen && seen + 901 > seconds) delay = Math.min(delay, seen + 901 - seconds);
        }
      }
      if (Number.isFinite(delay)) {
        timer = setTimeout(update, delay * 1000 - (millis % 1000));
      }
    };
    update();
    return () => {
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [accounts, clockActive]);
  return <QuotaTime.Provider value={now}>{children}</QuotaTime.Provider>;
}

function resetCountdown(seconds: number): string {
  if (seconds < 60) return `${seconds}秒后`;
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return `${minutes}分后`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}时 ${minutes % 60}分后`;
  return `${Math.floor(hours / 24)}天 ${hours % 24}时后`;
}

const USAGE_LABELS: Record<string, string> = {
  checking: "查询中…",
  reported: "已同步",
  partial: "部分额度",
  cached: "缓存读数",
  unavailable: "未返回额度",
  error: "查询失败",
  not_applicable: "无订阅额度",
  identity_changed: "身份已变更",
  offline: "环境离线",
  update_required: "需同步组件",
  blocked: "暂不可查",
  signed_out: "未登录",
  local: "会话读数",
  unknown: "未查询",
};

interface ManualUsageState {
  state: "checking" | "error";
  previousCheck?: number;
  previousStatus?: string;
}

/** Resolves effective usage check state and manual refresh action for a Claude profile. */
export function useUsageCheck(
  profile: ClaudeAccountProfile,
  environment: string,
  perform: (operation: () => Promise<unknown>) => Promise<void>,
  change: UseClaudeAccountsResult["load"],
) {
  const [manual, setManual] = useState<ManualUsageState | null>(null);
  const check = () =>
    perform(async () => {
      setManual({ state: "checking" });
      try {
        await change(
          profile.id
            ? { action: "refresh", id: profile.id }
            : { action: "refresh_default", identity: profile.identity },
        );
        setManual(null);
      } catch (e) {
        setManual({
          state: "error",
          previousCheck: profile.usage_checked_at,
          previousStatus: profile.usage_status,
        });
        await change();
        throw e;
      }
    });

  let state = profile.usage_status || (profile.quota ? "local" : "unknown");
  if (profile.status === "changed" || profile.status === "duplicate") state = "identity_changed";
  if (profile.status === "signed_out" || profile.status === "pending") state = "signed_out";
  if (
    manual?.state === "error" &&
    manual.previousCheck === profile.usage_checked_at &&
    manual.previousStatus === profile.usage_status
  ) {
    state = "error";
  }
  if (profile.usage_checking || manual?.state === "checking") state = "checking";
  if (environment) state = environment;
  return { state, check };
}

function burnDepletionHint(
  label: string,
  usedPct: number | undefined,
  remainingSec: number | null,
): string {
  if (typeof usedPct !== "number" || !Number.isFinite(usedPct) || usedPct < 20 || usedPct >= 100) {
    return "";
  }
  if (remainingSec === null || remainingSec <= 120) return "";
  const windowSec = label === "5h" ? 5 * 3600 : label === "7d" ? 7 * 86400 : 0;
  if (windowSec <= 0 || remainingSec >= windowSec) return "";
  const elapsedSec = windowSec - remainingSec;
  if (elapsedSec < 600) return "";
  const ratePerSec = usedPct / elapsedSec;
  if (ratePerSec <= 0) return "";
  const etaSec = Math.round((100 - usedPct) / ratePerSec);
  if (etaSec >= remainingSec) return "";
  if (etaSec < 3600) {
    return `按当前速率约 ${Math.max(1, Math.round(etaSec / 60))} 分钟耗尽`;
  }
  return `按当前速率约 ${(etaSec / 3600).toFixed(1)} 小时耗尽`;
}

function QuotaWindow({
  label,
  snapshot,
  state,
  fillVar,
}: {
  label: string;
  snapshot?: ClaudeQuotaSnapshot;
  state: string;
  fillVar: string;
}) {
  const now = useContext(QuotaTime);
  const reset = snapshot?.resets_at;
  const remaining = reset ? reset - now : null;
  const expired = remaining !== null && remaining <= 0;
  const usedPercentage = snapshot?.used_percentage;
  const hasReading = typeof usedPercentage === "number" && Number.isFinite(usedPercentage);
  const known = !expired && hasReading;
  const lastSeen = snapshot?.observed_at;
  const stale =
    known && (!lastSeen || now - lastSeen > 15 * 60 || !["reported", "partial"].includes(state));
  const countdown = expired
    ? "等待更新"
    : remaining !== null
      ? resetCountdown(remaining)
      : known
        ? "重置时间未知"
        : state === "checking"
          ? "查询中"
          : "暂无读数";
  const burnHint = known ? burnDepletionHint(label, usedPercentage, remaining) : "";
  return (
    <fieldset
      className="claude-quota-row grid col-span-full grid-cols-subgrid items-center border-0 p-0 m-0 min-w-0"
      aria-label={`${label} 额度`}
      style={{ "--fill": fillVar } as CSSProperties}
    >
      <span className="claude-quota-period text-[var(--tone-ink)] font-sans font-medium tone-tabular dh-tabular tabular-nums text-xs leading-[1.35]">
        {label}
      </span>
      {known ? (
        <progress
          aria-label={`${label} 已用额度`}
          className="block w-full min-w-0 h-1.5 border-0 rounded-full overflow-hidden appearance-none bg-[var(--tone-bg-muted)] [&::-webkit-progress-bar]:bg-[var(--tone-bg-muted)] [&::-webkit-progress-bar]:rounded-full [&::-webkit-progress-value]:bg-[var(--fill)] [&::-webkit-progress-value]:rounded-full [&::-moz-progress-bar]:bg-[var(--fill)] [&::-moz-progress-bar]:rounded-full"
          value={usedPercentage}
          max={100}
        />
      ) : (
        <span
          className="claude-quota-unknown block w-full min-w-0 h-1.5 rounded-full bg-[repeating-linear-gradient(90deg,var(--tone-border-strong)_0_4px,transparent_4px_7px)]"
          aria-hidden="true"
        />
      )}
      <div className="claude-quota-reading flex items-baseline justify-end gap-1 @[391px]:gap-1.5 flex-wrap @[391px]:flex-nowrap max-w-[8.5em] @[391px]:max-w-none whitespace-nowrap font-sans tone-tabular dh-tabular tabular-nums">
        {stale && (
          <span
            className="claude-quota-stale text-[var(--tone-ink-muted)] text-xs"
            title={lastSeen ? `历史读数 · ${timeLabel(lastSeen)}` : "历史读数"}
          >
            历史读数
          </span>
        )}
        {known && (
          <strong
            className="font-sans font-semibold text-[var(--tone-ink)] tone-tabular dh-tabular tabular-nums"
            title={lastSeen ? `已用额度 · 读取于 ${timeLabel(lastSeen)}` : "已用额度"}
          >
            {usedPercentage}%
          </strong>
        )}
        <span
          className="claude-quota-reset inline-flex items-center gap-[3px] text-[var(--tone-ink-muted)] tone-tabular dh-tabular tabular-nums"
          title={reset ? `${timeLabel(reset)} 重置` : "尚无重置时间"}
        >
          {remaining !== null && remaining > 0 && (
            <Timer
              size={11}
              strokeWidth={1.5}
              className="hidden @[301px]:inline"
              aria-hidden="true"
            />
          )}
          {countdown}
        </span>
      </div>
      {burnHint && (
        <small className="col-start-2 col-end-[-1] min-w-0 text-[var(--tone-warning-ink)] text-xs font-sans tone-tabular dh-tabular tabular-nums">
          {burnHint}
        </small>
      )}
      {hasReading && (expired || ((stale || state === "partial") && Boolean(lastSeen))) && (
        <small className="claude-quota-history col-start-2 col-end-[-1] min-w-0 text-[var(--tone-ink-muted)] text-xs font-sans tone-tabular dh-tabular tabular-nums break-words">
          {expired && `上次 ${usedPercentage}% · `}
          {lastSeen && lastSeen > 0 ? (
            <>
              {!expired && "读取于 "}
              <time dateTime={new Date(lastSeen * 1000).toISOString()}>{timeLabel(lastSeen)}</time>
            </>
          ) : (
            "读数时间未知"
          )}
        </small>
      )}
    </fieldset>
  );
}

/** Renders 5-hour and 7-day quota rows for a Claude profile. */
export function ProfileUsage({ quota, state }: { quota?: ClaudeAccountQuota; state: string }) {
  return (
    <div className="claude-quota-grid grid grid-cols-[auto_minmax(2rem,1fr)_auto] items-center gap-y-0.5 gap-x-1.5 @[391px]:gap-x-2.5 my-[5px] mb-1 text-xs font-sans tone-tabular dh-tabular tabular-nums">
      <QuotaWindow
        label="5h"
        snapshot={quota?.five_hour}
        state={state}
        fillVar="var(--quota-five)"
      />
      <QuotaWindow
        label="7d"
        snapshot={quota?.seven_day}
        state={state}
        fillVar="var(--quota-seven)"
      />
    </div>
  );
}

/** Displays localized status text and relative last-updated timestamp for usage telemetry. */
export function UsageNote({ profile, state }: { profile: ClaudeAccountProfile; state: string }) {
  const now = useContext(QuotaTime);
  const updated = usageUpdatedAt(profile);
  return (
    <small className="claude-quota-age ml-0 @[391px]:ml-auto w-full @[391px]:w-auto flex flex-wrap gap-x-1.5 gap-y-0.5 font-sans tone-tabular dh-tabular tabular-nums text-[var(--tone-ink-muted)] text-xs">
      <span>{USAGE_LABELS[state] || "暂无额度"}</span>
      {updated > 0 && (
        <span>
          <time dateTime={new Date(updated * 1000).toISOString()} title={timeLabel(updated)}>
            {relativeTimeLabel(updated, now)}
          </time>
        </span>
      )}
    </small>
  );
}
