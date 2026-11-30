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
  checking: "正在查询额度…",
  reported: "已获取额度",
  partial: "本次只返回了部分额度",
  cached: "本次只有缓存读数",
  unavailable: "本次未返回额度",
  error: "额度查询失败",
  not_applicable: "当前登录不提供订阅额度",
  identity_changed: "登录身份已改变，本次读数已丢弃",
  offline: "环境离线，无法查询",
  update_required: "需同步环境组件后才能查询",
  blocked: "暂时无法查询额度",
  signed_out: "登录后可查询额度",
  local: "已有会话读数",
  unknown: "尚未查询额度",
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
      <span className="claude-quota-period text-ink font-mono font-medium text-xs leading-[1.35]">
        {label}
      </span>
      {known ? (
        <progress
          aria-label={`${label} 已用额度`}
          className="block w-full min-w-0 h-1.5 border-0 rounded-pill overflow-hidden appearance-none bg-chrome-dark [&::-webkit-progress-bar]:bg-chrome-dark [&::-webkit-progress-bar]:rounded-pill [&::-webkit-progress-value]:bg-[var(--fill)] [&::-webkit-progress-value]:rounded-pill [&::-moz-progress-bar]:bg-[var(--fill)] [&::-moz-progress-bar]:rounded-pill"
          value={usedPercentage}
          max={100}
        />
      ) : (
        <span
          className="claude-quota-unknown block w-full min-w-0 h-1.5 rounded-pill bg-[repeating-linear-gradient(90deg,var(--line)_0_4px,transparent_4px_7px)]"
          aria-hidden="true"
        />
      )}
      <div className="claude-quota-reading flex items-baseline justify-end gap-1 @[391px]:gap-1.5 flex-wrap @[391px]:flex-nowrap max-w-[8.5em] @[391px]:max-w-none whitespace-nowrap">
        {stale && (
          <span
            className="claude-quota-stale text-muted text-xs"
            title={lastSeen ? `历史读数 · ${timeLabel(lastSeen)}` : "历史读数"}
          >
            历史读数
          </span>
        )}
        {known && (
          <strong
            className="font-mono font-medium text-strong tabular-nums"
            title={lastSeen ? `已用额度 · 读取于 ${timeLabel(lastSeen)}` : "已用额度"}
          >
            {usedPercentage}%
          </strong>
        )}
        <span
          className="claude-quota-reset inline-flex items-center gap-[3px] text-muted"
          title={reset ? `${timeLabel(reset)} 重置` : "尚无重置时间"}
        >
          {remaining !== null && remaining > 0 && (
            <Timer
              size={11}
              strokeWidth={1.65}
              className="hidden @[301px]:inline"
              aria-hidden="true"
            />
          )}
          {countdown}
        </span>
      </div>
      {burnHint && (
        <small className="col-start-2 col-end-[-1] min-w-0 text-warning text-xs">{burnHint}</small>
      )}
      {hasReading && (expired || ((stale || state === "partial") && Boolean(lastSeen))) && (
        <small className="claude-quota-history col-start-2 col-end-[-1] min-w-0 text-muted text-xs break-words">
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
    <div className="claude-quota-grid grid grid-cols-[auto_minmax(2rem,1fr)_auto] items-center gap-y-0.5 gap-x-1.5 @[391px]:gap-x-2.5 my-[5px] mb-1 text-xs tabular-nums">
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
    <small className="claude-quota-age ml-0 @[391px]:ml-auto w-full @[391px]:w-auto flex flex-wrap gap-x-1.5 gap-y-0.5 tabular-nums text-muted text-xs">
      <span>{USAGE_LABELS[state] || "暂无额度信息"}</span>
      {updated > 0 && (
        <span>
          最近更新{" "}
          <time dateTime={new Date(updated * 1000).toISOString()} title={timeLabel(updated)}>
            {relativeTimeLabel(updated, now)}
          </time>
        </span>
      )}
    </small>
  );
}
