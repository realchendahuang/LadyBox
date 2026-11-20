import { useQuery } from "@tanstack/react-query";
import { Check, Pencil, Plus, RefreshCw, TerminalSquare, Timer } from "lucide-react";
import {
  type CSSProperties,
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { api } from "./api";
import { queryKeys } from "./api/query-client";
import crabIcon from "./claude-account-crab.svg";
import { InlineSelect } from "./inline-select";
import { AnimatePresence, MOTION_EASE, m } from "./motion";
import {
  BTN_BASE,
  BTN_ICON,
  BTN_PRIMARY,
  BTN_QUIET,
  BTN_TEXT,
  CARD_SURFACE,
  ERROR_BANNER,
  FIELD_HELP,
  INPUT_BASE,
  useActiveQueryClient,
} from "./panel-helpers";
import type { ConfirmDialogOptions, ConfirmDialogResult } from "./stores";

export interface ClaudeQuotaSnapshot {
  used_percentage?: number;
  resets_at?: number;
  observed_at?: number;
}

export interface ClaudeAccountQuota {
  five_hour?: ClaudeQuotaSnapshot;
  seven_day?: ClaudeQuotaSnapshot;
}

export interface ClaudeAccountProfile {
  id: string;
  identity?: string;
  email: string;
  label?: string;
  plan?: string;
  organization?: string;
  source?: string;
  status: string;
  enabled: boolean;
  quota?: ClaudeAccountQuota;
  usage_status?: string;
  usage_checked_at?: number;
  usage_checking?: boolean;
  handoff_group?: string;
  bound_exit_node?: string;
}

export interface ClaudeSchedulingConfig {
  mode: "balanced" | "sequential" | (string & {});
  switch_policy: "ask" | "allow" | "wait" | (string & {});
}

export interface ClaudeExitNode {
  id: string;
  name: string;
}

export interface ClaudeAccountsRegistry {
  accounts: ClaudeAccountProfile[];
  detected?: ClaudeAccountProfile | null;
  detection_status?: string;
  detection_error?: string;
  usage_panel_running?: boolean;
  usage_unavailable_reason?: string;
  scheduling?: ClaudeSchedulingConfig;
  login_notice?: string;
  shared_exit_warning?: string;
  exit_nodes?: ClaudeExitNode[];
  active_exit_node?: string;
}

export interface UseClaudeAccountsResult {
  accounts: ClaudeAccountProfile[] | null;
  detected: ClaudeAccountProfile | null | undefined;
  detectionStatus: string | undefined;
  detectionError: string | undefined;
  usageRunning: boolean | undefined;
  usageUnavailable: string | undefined;
  scheduling: ClaudeSchedulingConfig;
  loginNotice: string | undefined;
  sharedExitWarning: string;
  exitNodes: ClaudeExitNode[];
  activeExitNode: string;
  error: string;
  load: (
    change?: Record<string, unknown>,
    visiblePanel?: boolean,
  ) => Promise<ClaudeAccountProfile[] | undefined>;
}

const DEFAULT_SCHEDULING: ClaudeSchedulingConfig = { mode: "balanced", switch_policy: "ask" };

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Subscribes to `/claude-accounts` (and Control WS `claude.accounts` pushes) and exposes mutation helpers. */
export function useClaudeAccounts(): UseClaudeAccountsResult {
  const activeQueryClient = useActiveQueryClient();
  const [error, setError] = useState("");
  const generation = useRef(0);
  const pendingMutation = useRef(0);
  const polling = useRef(false);

  const registryQuery = useQuery<ClaudeAccountsRegistry>(
    {
      queryKey: queryKeys.claudeAccounts.all(),
      queryFn: async ({ signal }) => {
        const value = await api<ClaudeAccountsRegistry>(
          "/claude-accounts",
          undefined,
          undefined,
          {},
          { signal },
        );
        if (!Array.isArray(value?.accounts)) throw new Error("无法读取 Claude 账号列表");
        return value;
      },
    },
    activeQueryClient,
  );

  const load = useCallback(
    async (
      change?: Record<string, unknown>,
      visiblePanel = false,
    ): Promise<ClaudeAccountProfile[] | undefined> => {
      if (!change && (pendingMutation.current || (visiblePanel && polling.current))) {
        return undefined;
      }
      const request = ++generation.current;
      if (change) pendingMutation.current++;
      else if (visiblePanel) polling.current = true;
      try {
        const value = await api<ClaudeAccountsRegistry>(
          visiblePanel ? "/claude-accounts?panel=visible" : "/claude-accounts",
          change,
        );
        if (!Array.isArray(value?.accounts)) throw new Error("无法读取 Claude 账号列表");
        if (generation.current === request) {
          activeQueryClient.setQueryData(queryKeys.claudeAccounts.all(), value);
          setError("");
        }
        return value.accounts;
      } catch (e) {
        if (generation.current === request) setError(getErrorMessage(e));
        if (change) throw e;
        return undefined;
      } finally {
        if (change) pendingMutation.current--;
        else if (visiblePanel) polling.current = false;
      }
    },
    [activeQueryClient],
  );

  const registry = registryQuery.data;
  const queryError = registryQuery.error ? getErrorMessage(registryQuery.error) : "";

  return {
    accounts: Array.isArray(registry?.accounts) ? registry.accounts : null,
    detected: registry?.detected,
    detectionStatus: registry?.detection_status,
    detectionError: registry?.detection_error,
    usageRunning: registry?.usage_panel_running,
    usageUnavailable: registry?.usage_unavailable_reason,
    scheduling: registry?.scheduling || DEFAULT_SCHEDULING,
    loginNotice: registry?.login_notice,
    sharedExitWarning: registry?.shared_exit_warning || "",
    exitNodes: registry?.exit_nodes || [],
    activeExitNode: registry?.active_exit_node || "",
    error: error || queryError,
    load,
  };
}

const STATUS_LABELS: Record<string, string> = {
  pending: "等待登录",
  ready: "已登录",
  signed_out: "需要登录",
  duplicate: "账号已在列表中",
  changed: "登录身份已改变",
};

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

// All rows share a clock. Only quota readings subscribe; a tick doesn't render
// the account forms or fetch data. Sleep until the next visible unit changes.
function QuotaClock({
  accounts,
  children,
}: {
  accounts: ClaudeAccountProfile[] | null | undefined;
  children: ReactNode;
}) {
  const [now, setNow] = useState<number>(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const update = () => {
      if (timer !== undefined) clearTimeout(timer);
      if (document.hidden) return;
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
    document.addEventListener("visibilitychange", update);
    return () => {
      if (timer !== undefined) clearTimeout(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, [accounts]);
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

function useUsageCheck(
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
  return (
    <fieldset
      className="claude-quota-row grid col-span-full grid-cols-subgrid items-center border-0 p-0 m-0 min-w-0"
      aria-label={`${label} 额度`}
      style={{ "--fill": fillVar } as CSSProperties}
    >
      <span className="claude-quota-period text-ink font-mono font-semibold text-xs leading-[1.35]">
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
            className="claude-quota-stale text-muted text-2xs"
            title={lastSeen ? `历史读数 · ${timeLabel(lastSeen)}` : "历史读数"}
          >
            历史读数
          </span>
        )}
        {known && (
          <strong
            className="font-semibold text-strong"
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
            <Timer size={11} className="hidden @[301px]:inline" aria-hidden="true" />
          )}
          {countdown}
        </span>
      </div>
      {hasReading && (expired || ((stale || state === "partial") && Boolean(lastSeen))) && (
        <small className="claude-quota-history col-start-2 col-end-[-1] min-w-0 text-muted text-2xs break-words">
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

function ProfileUsage({ quota, state }: { quota?: ClaudeAccountQuota; state: string }) {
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

function UsageNote({ profile, state }: { profile: ClaudeAccountProfile; state: string }) {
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

interface DetectedProfileProps {
  profile: ClaudeAccountProfile;
  usageEnvironment: string;
  busy: boolean;
  join: () => void;
  perform: (operation: () => Promise<unknown>) => Promise<void>;
  change: UseClaudeAccountsResult["load"];
}

function DetectedProfile({
  profile,
  usageEnvironment,
  busy,
  join,
  perform,
  change,
}: DetectedProfileProps) {
  const usage = useUsageCheck(profile, usageEnvironment, perform, change);
  return (
    <m.article
      className={`claude-profile claude-detected ${CARD_SURFACE} px-[9px] pt-2 pb-1.5 @[391px]:px-4 @[391px]:pt-3.5 @[391px]:pb-3 mb-2.5 border-dashed shadow-xs`}
      aria-label={profile.email}
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.18, ease: MOTION_EASE }}
    >
      <div className="claude-profile-heading grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-1.5 @[391px]:gap-x-2.5">
        <span
          className="claude-profile-avatar grid place-items-center w-[26px] h-[26px] @[391px]:w-[30px] @[391px]:h-[30px] border border-ds-card-border rounded-sm bg-ds-brand-soft"
          aria-hidden="true"
        >
          <img src={crabIcon} alt="" className="w-5 h-auto" />
        </span>
        <div className="claude-profile-identity min-w-0">
          <div className="claude-profile-name flex items-center gap-[5px] min-w-0">
            <h4
              className="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap m-0 text-base font-semibold text-strong tracking-normal"
              title={profile.email}
            >
              {profile.email}
            </h4>
            {profile.plan && (
              <span className="claude-profile-plan max-w-[7em] overflow-hidden text-ellipsis whitespace-nowrap border border-ds-card-border rounded-pill px-[7px] py-px bg-paper text-ink text-2xs font-medium">
                {profile.plan}
              </span>
            )}
          </div>
          <div className="claude-profile-meta flex items-center gap-1.5 mt-px min-w-0 text-muted text-xs">
            <span className="claude-profile-status inline-flex items-center gap-1 flex-none before:content-[''] before:w-[5px] before:h-[5px] before:rounded-full before:bg-muted">
              普通终端 · 已发现，未加入
            </span>
            {profile.organization && (
              <span
                className="claude-profile-email whitespace-nowrap overflow-hidden text-ellipsis"
                title={profile.organization}
              >
                {profile.organization}
              </span>
            )}
          </div>
        </div>
      </div>
      <ProfileUsage quota={profile.quota} state={usage.state} />
      <div className="claude-profile-actions flex items-center flex-wrap gap-y-1 gap-x-2.5 border-t border-ds-hairline pt-2 mt-1 min-w-0">
        <button
          type="button"
          className={`${BTN_QUIET} border-0 bg-transparent rounded-xs px-1.5 py-0.5 min-h-[22px] text-xs text-ink gap-1`}
          disabled={busy}
          onClick={join}
        >
          <Plus size={13} />
          加入调度
        </button>
        <button
          type="button"
          className={`${BTN_QUIET} border-0 bg-transparent rounded-xs px-1.5 py-0.5 min-h-[22px] text-xs text-ink gap-1`}
          disabled={busy || Boolean(usageEnvironment) || usage.state === "checking"}
          onClick={usage.check}
        >
          <RefreshCw size={13} />
          检查状态
        </button>
        <UsageNote profile={profile} state={usage.state} />
      </div>
    </m.article>
  );
}

interface ProfileCardProps {
  profile: ClaudeAccountProfile;
  environment: string;
  usageEnvironment: string;
  busy: boolean;
  active: number;
  defaultActive: number;
  exitNodes?: ClaudeExitNode[];
  activeExitNode?: string;
  perform: (operation: () => Promise<unknown>) => Promise<void>;
  change: UseClaudeAccountsResult["load"];
  login: (id?: string) => Promise<unknown>;
  cancelDraft: (profile: ClaudeAccountProfile) => Promise<void>;
}

function ProfileCard({
  profile,
  environment,
  usageEnvironment,
  busy,
  active,
  defaultActive,
  exitNodes = [],
  activeExitNode = "",
  perform,
  change,
  login,
  cancelDraft,
}: ProfileCardProps) {
  const [renaming, setRenaming] = useState(false);
  const [label, setLabel] = useState("");
  const [group, setGroup] = useState(profile.handoff_group || "");
  const renameInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (renaming) renameInputRef.current?.focus();
  }, [renaming]);

  const displayName = profile.label || profile.email;
  const fromTerminal = profile.source === "default";
  const savedLabel = label.trim() || profile.email;
  const usage = useUsageCheck(profile, usageEnvironment, perform, change);
  const groupDirty = group !== (profile.handoff_group || "");
  const boundRaw = profile.bound_exit_node || "";
  const matchedNode = exitNodes.find((n) => n.id === boundRaw || n.name === boundRaw);
  const boundValue = matchedNode ? matchedNode.id : boundRaw;
  const boundMissing = Boolean(boundRaw && !matchedNode);
  const activeNode = exitNodes.find((n) => n.id === activeExitNode);
  const boundMismatch = Boolean(
    boundRaw && (boundMissing || (activeExitNode && boundValue !== activeExitNode)),
  );

  return (
    <m.article
      className={`claude-profile ${CARD_SURFACE} px-[9px] pt-2 pb-1.5 @[391px]:px-4 @[391px]:pt-3.5 @[391px]:pb-3 mb-2.5 shadow-xs`}
      aria-label={displayName}
      data-enabled={profile.enabled}
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.18, ease: MOTION_EASE }}
    >
      <div className="claude-profile-heading grid grid-cols-[24px_minmax(0,1fr)_auto] @[301px]:grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-1.5 @[391px]:gap-x-2.5 gap-y-0.5 @[301px]:gap-y-0">
        <span
          className={`claude-profile-avatar ${
            renaming ? "hidden @[391px]:grid" : "grid"
          } place-items-center w-[26px] h-[26px] @[391px]:w-[30px] @[391px]:h-[30px] border border-ds-card-border rounded-sm ${
            profile.enabled ? "bg-ds-brand-soft" : "bg-chrome"
          }`}
          aria-hidden="true"
        >
          <img
            src={crabIcon}
            alt=""
            className={`w-5 h-auto transition-transform duration-150 ${
              profile.enabled ? "" : "saturate-[0.45]"
            }`}
          />
        </span>
        <div className="claude-profile-identity contents @[301px]:block min-w-0">
          <AnimatePresence mode="wait" initial={false}>
            {renaming ? (
              <m.form
                key="rename"
                initial={{ opacity: 0, y: -3 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: 3 }}
                transition={{ duration: 0.14, ease: MOTION_EASE }}
                className="claude-profile-rename col-span-full @[301px]:col-span-1 flex items-center gap-1.5 min-w-0"
                onSubmit={(e) => {
                  e.preventDefault();
                  void perform(async () => {
                    await change({ action: "update", id: profile.id, label: savedLabel });
                    setRenaming(false);
                  });
                }}
              >
                <input
                  ref={renameInputRef}
                  aria-label="账号备注"
                  className={`${INPUT_BASE} min-w-0 flex-1 h-6 min-h-6 text-xs`}
                  maxLength={64}
                  placeholder={profile.email || "账号名称"}
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                />
                <button
                  type="submit"
                  className={`${BTN_BASE} min-h-6 px-2 py-0.5 text-xs`}
                  disabled={busy || !savedLabel}
                  aria-label="保存备注"
                >
                  <Check size={14} />
                </button>
                <button
                  type="button"
                  className={`${BTN_BASE} min-h-6 px-2 py-0.5 text-xs`}
                  disabled={busy}
                  onClick={() => setRenaming(false)}
                >
                  取消
                </button>
              </m.form>
            ) : (
              <m.div
                key="name"
                initial={{ opacity: 0, y: 3 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -3 }}
                transition={{ duration: 0.14, ease: MOTION_EASE }}
                className="claude-profile-name col-[2/-1] row-start-1 @[301px]:col-auto @[301px]:row-auto flex items-center gap-1 @[301px]:gap-[5px] min-w-0"
              >
                <h4
                  className="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap m-0 text-base font-semibold text-strong tracking-normal"
                  title={displayName}
                >
                  {displayName}
                </h4>
                {profile.plan && (
                  <span className="claude-profile-plan max-w-[7em] overflow-hidden text-ellipsis whitespace-nowrap border border-ds-card-border rounded-pill px-[7px] py-px bg-paper text-ink text-2xs font-medium">
                    {profile.plan}
                  </span>
                )}
                <button
                  type="button"
                  className={`${BTN_ICON} w-5 h-5 min-h-5 p-0 flex-none text-muted`}
                  disabled={busy}
                  aria-label={`修改 ${displayName} 的备注`}
                  onClick={() => {
                    setLabel(profile.label === profile.email ? "" : profile.label || "");
                    setRenaming(true);
                  }}
                >
                  <Pencil size={13} />
                </button>
              </m.div>
            )}
          </AnimatePresence>
          <div className="claude-profile-meta contents @[301px]:flex items-center gap-1.5 mt-px min-w-0 text-muted text-xs">
            <span
              className={`claude-profile-status col-[1/3] row-start-2 @[301px]:col-auto @[301px]:row-auto inline-flex items-center gap-1 flex-none before:content-[''] before:w-[5px] before:h-[5px] before:rounded-full ${
                profile.status === "ready" ? "before:bg-success" : "before:bg-muted"
              }`}
              data-ready={profile.status === "ready"}
            >
              {STATUS_LABELS[profile.status] || "状态未知"}
            </span>
            {profile.email && (
              <span
                className="claude-profile-email col-span-full row-start-3 @[301px]:col-auto @[301px]:row-auto whitespace-nowrap overflow-hidden text-ellipsis"
                title={[profile.email, profile.organization].filter(Boolean).join(" · ")}
              >
                {[profile.email !== displayName && profile.email, profile.organization]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            )}
            {active > 0 && (
              <span className="claude-profile-active text-xs text-muted whitespace-nowrap">
                {active} 个终端运行中
              </span>
            )}
          </div>
        </div>
        <label className="check-line claude-participation col-start-3 row-start-2 @[301px]:col-auto @[301px]:row-auto relative inline-flex items-center gap-[5px] m-0 min-h-6 text-muted text-xs cursor-pointer has-[:disabled]:opacity-60 has-[:disabled]:cursor-default">
          <input
            type="checkbox"
            aria-label="参与自动分配"
            className="peer absolute inset-0 m-0 opacity-0 w-full h-full cursor-inherit"
            checked={profile.enabled}
            disabled={busy}
            onChange={(e) => {
              const enabled = e.target.checked;
              void perform(() => change({ action: "update", id: profile.id, enabled }));
            }}
          />
          <span
            className="claude-switch-track w-[26px] h-[15px] rounded-[9px] bg-muted p-0.5 peer-checked:bg-[var(--quota-seven)] peer-focus-visible:outline-2 peer-focus-visible:outline-focus peer-focus-visible:outline-offset-2 before:content-[''] before:block before:w-[11px] before:h-[11px] before:rounded-full before:bg-paper before:transition-transform before:duration-150 peer-checked:before:translate-x-[11px]"
            aria-hidden="true"
          />
          <span>{profile.enabled ? "参与分配" : "已暂停"}</span>
        </label>
      </div>
      <ProfileUsage quota={profile.quota} state={usage.state} />
      {active > 0 && !fromTerminal && (
        <p className="claude-profile-note my-[5px] mb-0 text-xs text-muted">
          {active} 个终端仍在运行，关闭后可重新登录
        </p>
      )}
      {!fromTerminal && defaultActive > 0 && (
        <p className={`${FIELD_HELP} my-[5px]`}>
          其中 {defaultActive}{" "}
          个工作终端仍使用普通终端的登录。若普通终端已换号，请重新打开这些会话确认身份。
        </p>
      )}
      {fromTerminal && ["changed", "signed_out"].includes(profile.status) && (
        <p className={`${FIELD_HELP} my-[5px]`}>
          {profile.status === "changed"
            ? "普通终端已换号，此账号暂不参与分配。新身份需单独加入。"
            : "普通终端已退出。要继续使用此账号，请先重新登录原身份。"}
          {active > 0 && " 原工作终端仍保留首次分配的标签。请重新打开工作会话确认身份。"}
        </p>
      )}
      {!fromTerminal && profile.status === "changed" && (
        <p className={`${FIELD_HELP} my-[5px]`}>
          请用原账号重新登录。若要使用新的身份，请点击「登录新账号」。
        </p>
      )}
      {profile.status === "duplicate" && (
        <p className={`${FIELD_HELP} my-[5px]`}>
          同一订阅只参与一次分配。请在此位置登录另一个账号。
        </p>
      )}
      {boundMismatch && (
        <p
          className="field-help claude-exit-mismatch my-1.5 mb-0.5 px-2.5 py-1.5 rounded-xs border border-[color-mix(in_srgb,var(--warning)_35%,var(--line))] bg-[color-mix(in_srgb,var(--warning)_8%,var(--paper))] text-strong text-xs leading-[1.45]"
          role="status"
        >
          {boundMissing
            ? `绑定的出口节点「${boundRaw}」在当前订阅中未找到，已阻止该账号在未知出口运行，请重新绑定。`
            : `此账号已绑定「${matchedNode?.name || boundRaw}」，与当前活动节点「${
                activeNode?.name || activeExitNode
              }」不一致；请先切换节点。`}
        </p>
      )}
      <div className="claude-profile-actions flex items-center flex-wrap gap-y-1 gap-x-2.5 border-t border-ds-hairline pt-2 mt-1 min-w-0">
        {fromTerminal ? (
          <span className="claude-profile-source text-xs text-muted">普通终端账号</span>
        ) : (
          <button
            type="button"
            className={`${BTN_QUIET} border-0 bg-transparent rounded-xs px-1.5 py-0.5 min-h-[22px] text-xs text-ink gap-1`}
            disabled={busy || Boolean(environment) || active > 0}
            onClick={() => perform(() => login(profile.id))}
          >
            <TerminalSquare size={13} />
            {profile.status === "ready" ? "重新登录" : "打开登录终端"}
          </button>
        )}
        <button
          type="button"
          className={`${BTN_QUIET} border-0 bg-transparent rounded-xs px-1.5 py-0.5 min-h-[22px] text-xs text-ink gap-1`}
          disabled={busy || Boolean(usageEnvironment) || usage.state === "checking"}
          onClick={usage.check}
        >
          <RefreshCw size={13} />
          检查状态
        </button>
        {!fromTerminal &&
          !profile.email &&
          !active &&
          ["pending", "signed_out", "duplicate"].includes(profile.status) && (
            <button
              type="button"
              className={BTN_TEXT}
              disabled={busy}
              onClick={() => perform(() => cancelDraft(profile))}
            >
              撤销添加
            </button>
          )}
        <div className="claude-exit-binding inline-flex items-center gap-1 h-[22px] pr-1 pl-2 border border-ds-card-border rounded-xs bg-paper min-w-0 max-w-full [&_.inline-select-trigger]:w-auto [&_.inline-select-trigger]:min-w-[6.5em] [&_.inline-select-trigger]:max-w-[14em] [&_.inline-select-trigger]:h-5 [&_.inline-select-trigger]:min-h-5 [&_.inline-select-trigger]:border-0 [&_.inline-select-trigger]:rounded-[4px] [&_.inline-select-trigger]:px-1 [&_.inline-select-trigger]:py-0 [&_.inline-select-trigger]:bg-transparent [&_.inline-select-trigger]:text-xs [&_.inline-select-trigger]:text-strong">
          <span
            className="claude-handoff-tag text-2xs text-muted whitespace-nowrap"
            aria-hidden="true"
          >
            出口
          </span>
          <InlineSelect
            aria-label={`${displayName} 的绑定出口节点`}
            value={boundValue}
            disabled={busy}
            onValueChange={(bound_exit_node) =>
              void perform(() => change({ action: "update", id: profile.id, bound_exit_node }))
            }
          >
            <option value="">未绑定（跟随当前出口）</option>
            {exitNodes.map((node) => (
              <option key={node.id} value={node.id}>
                {node.name}
              </option>
            ))}
            {boundMissing && <option value={boundRaw}>{boundRaw}（未找到）</option>}
          </InlineSelect>
        </div>
        <form
          className="claude-handoff-group flex-1 @[391px]:flex-none inline-flex items-center gap-1 h-[22px] pr-1 pl-2 border border-ds-card-border rounded-xs bg-paper min-w-0 max-w-full focus-within:border-focus focus-within:bg-paper"
          data-dirty={groupDirty || undefined}
          onSubmit={(event) => {
            event.preventDefault();
            void perform(() => change({ action: "update", id: profile.id, handoff_group: group }));
          }}
        >
          <span
            className="claude-handoff-tag text-2xs text-muted whitespace-nowrap"
            aria-hidden="true"
          >
            分组
          </span>
          <input
            aria-label={`${displayName} 的接续分组`}
            className="flex-1 @[391px]:flex-none w-auto @[391px]:w-[5.5em] min-w-[3.5em] h-[18px] min-h-[18px] border-0 px-[3px] py-0 bg-transparent text-xs text-strong focus:outline-none"
            value={group}
            maxLength={32}
            placeholder="未分组"
            onChange={(event) => setGroup(event.target.value)}
          />
          {groupDirty && (
            <button
              type="submit"
              className="min-h-4 h-4 px-1.5 border-0 rounded-[4px] bg-focus text-2xs text-accent-ink flex-none cursor-[var(--control-cursor,default)]"
              disabled={busy}
            >
              保存分组
            </button>
          )}
        </form>
        <UsageNote profile={profile} state={usage.state} />
      </div>
    </m.article>
  );
}

export interface ClaudeAccountsTabLike {
  claude_account_id?: string;
  claude_account_source?: string;
  closed?: boolean;
}

export interface ClaudeAccountsPanelProps {
  store: UseClaudeAccountsResult;
  running: boolean;
  environmentBusy: boolean;
  tabs: ClaudeAccountsTabLike[];
  login: (id?: string) => Promise<unknown>;
  onConfirm: (options: ConfirmDialogOptions) => Promise<ConfirmDialogResult | boolean>;
}

/** Multi-account Claude scheduling, quota telemetry, exit-node binding, and login management panel. */
export function ClaudeAccountsPanel({
  store,
  running,
  environmentBusy,
  tabs,
  login,
  onConfirm,
}: ClaudeAccountsPanelProps) {
  const {
    accounts,
    detected,
    detectionStatus,
    detectionError,
    loginNotice,
    usageRunning,
    usageUnavailable,
    sharedExitWarning,
    exitNodes,
    activeExitNode,
    load,
    error,
  } = store;
  const [busy, setBusy] = useState(false);
  const [requestingUsage, setRequestingUsage] = useState(false);
  const [actionError, setActionError] = useState("");

  const visibleProfiles = useMemo(
    () => (detected ? [detected, ...(accounts || [])] : accounts),
    [accounts, detected],
  );
  const environment =
    !running || detectionStatus === "offline"
      ? "offline"
      : detectionStatus === "update_required"
        ? "update_required"
        : "";
  const usageEnvironment = environment || (usageUnavailable ? "blocked" : "");
  const checking = Boolean(
    !usageEnvironment &&
      (usageRunning || visibleProfiles?.some((profile) => profile.usage_checking)),
  );

  const activeCounts = useMemo(() => {
    const counts = new Map<string, { all: number; fromDefault: number }>();
    for (const tab of tabs) {
      if (!tab.claude_account_id || tab.closed) continue;
      const count = counts.get(tab.claude_account_id) || { all: 0, fromDefault: 0 };
      count.all++;
      if (tab.claude_account_source === "default") count.fromDefault++;
      counts.set(tab.claude_account_id, count);
    }
    return counts;
  }, [tabs]);

  useEffect(() => {
    let requested = false;
    let mounted = true;
    const openPanel = () => {
      if (requested || document.hidden) return;
      requested = true;
      setRequestingUsage(running);
      if (running) {
        void load({ action: "usage_panel" })
          .catch(() => {})
          .finally(() => {
            if (mounted) setRequestingUsage(false);
          });
      } else {
        void load();
      }
    };
    openPanel();
    document.addEventListener("visibilitychange", openPanel);
    return () => {
      mounted = false;
      document.removeEventListener("visibilitychange", openPanel);
    };
  }, [load, running]);

  useEffect(() => {
    const timer = setInterval(
      () => {
        if (!document.hidden) void load(undefined, true);
      },
      checking ? 2000 : 12000,
    );
    return () => clearInterval(timer);
  }, [load, checking]);

  const perform = async (operation: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    setActionError("");
    try {
      await operation();
    } catch (e) {
      setActionError(getErrorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const cancelDraft = async (profile: ClaudeAccountProfile) => {
    const last = (accounts?.length ?? 0) === 1;
    if (
      await onConfirm({
        title: `撤销添加「${profile.label || profile.email}」？`,
        body: last
          ? "这是列表中的最后一个账号。撤销后，新建 Claude 终端会沿用环境原有的登录。虚拟机中的资料会保留。"
          : "此账号会从列表中移除，虚拟机中的资料会保留。",
        confirm: "撤销添加",
      })
    ) {
      await load({ action: "cancel", id: profile.id });
    }
  };

  const joinDetected = async () => {
    if (!detected) return;
    try {
      await load({ action: "join", identity: detected.identity });
    } catch (e) {
      await load();
      throw e;
    }
  };

  return (
    <section
      className="claude-profiles @container [--quota-five:var(--focus,#3964fe)] [--quota-seven:color-mix(in_srgb,var(--success,#168a44)_76%,var(--focus,#3964fe))] w-full max-w-[720px] min-w-0 min-h-0 flex-1 flex flex-col mx-auto text-base"
      aria-label="Claude 账号管理"
    >
      <div className="claude-toolbar grid gap-2 flex-none">
        <details className="claude-scheduling border border-ds-card-border rounded-lg bg-ds-card px-3.5 py-0.5 open:max-h-[42vh] open:overflow-y-auto open:pb-3">
          <summary className="cursor-pointer py-2 text-sm font-medium text-strong select-none">
            调度设置 · {store.scheduling.mode === "sequential" ? "顺序优先" : "均衡分配"}
          </summary>
          <div className="claude-scheduling-fields grid grid-cols-1 @[461px]:grid-cols-2 gap-x-2.5 gap-y-2 mt-1">
            <div className="grid gap-1 text-xs text-muted">
              <span>新会话分配</span>
              <InlineSelect
                aria-label="新会话分配"
                value={store.scheduling.mode}
                disabled={busy}
                onValueChange={(mode) =>
                  void perform(() =>
                    load({ action: "scheduling", scheduling: { ...store.scheduling, mode } }),
                  )
                }
              >
                <option value="balanced">均衡分配</option>
                <option value="sequential">按列表顺序优先</option>
              </InlineSelect>
            </div>
            <div className="grid gap-1 text-xs text-muted">
              <span>新会话切换授权</span>
              <InlineSelect
                aria-label="新会话切换授权"
                value={store.scheduling.switch_policy}
                disabled={busy}
                onValueChange={(switch_policy) =>
                  void perform(() =>
                    load({
                      action: "scheduling",
                      scheduling: { ...store.scheduling, switch_policy },
                    }),
                  )
                }
              >
                <option value="ask">每次询问</option>
                <option value="allow">额度耗尽后自动接续</option>
                <option value="wait">始终等待原账号</option>
              </InlineSelect>
            </div>
          </div>
          {store.scheduling.mode === "sequential" && accounts && accounts.length > 1 && (
            <section
              className="claude-account-order max-h-24 overflow-auto mt-1.5 pt-1.5 border-t border-line"
              aria-label="账号优先顺序"
            >
              {accounts.map((profile, index) => (
                <div key={profile.id} className="flex gap-2 items-center min-h-6 text-sm">
                  <span className="flex-1 break-words">
                    {index + 1}. {profile.label || profile.email}
                  </span>
                  <button
                    type="button"
                    className={`${BTN_BASE} min-h-[22px] px-2 py-px text-xs`}
                    disabled={busy || index === 0}
                    aria-label={`提高 ${profile.label || profile.email} 的优先级`}
                    onClick={() => {
                      const order = accounts.map((a) => a.id);
                      const prev = order[index - 1];
                      const curr = order[index];
                      if (prev !== undefined && curr !== undefined) {
                        order[index - 1] = curr;
                        order[index] = prev;
                      }
                      void perform(() =>
                        load({ action: "scheduling", scheduling: store.scheduling, order }),
                      );
                    }}
                  >
                    上移
                  </button>
                </div>
              ))}
            </section>
          )}
        </details>
      </div>
      {(actionError || error) && (
        <p className={`account-error ${ERROR_BANNER} mt-[5px] mb-0 flex-none`} role="alert">
          {actionError || error}
        </p>
      )}
      {sharedExitWarning && (
        <p
          className="claude-exit-warning mt-1.5 mb-0 px-2.5 py-1.5 rounded-xs border border-[color-mix(in_srgb,var(--warning)_35%,var(--line))] bg-[color-mix(in_srgb,var(--warning)_8%,var(--paper))] text-strong text-xs leading-[1.45] flex-none"
          role="alert"
        >
          {sharedExitWarning}
        </p>
      )}
      {loginNotice && (
        <p className="claude-profile-note mt-[5px] mb-0 text-xs text-muted flex-none" role="status">
          {loginNotice}
        </p>
      )}
      {detectionError && (
        <p className={`account-error ${ERROR_BANNER} mt-[5px] mb-0 flex-none`} role="alert">
          {detectionError}
        </p>
      )}
      {usageUnavailable && !environment && (
        <p className="claude-profile-note mt-[5px] mb-0 text-xs text-muted flex-none" role="status">
          {usageUnavailable}
        </p>
      )}
      {running && detectionStatus === "signed_out" && (
        <p className="claude-profile-note mt-[5px] mb-0 text-xs text-muted flex-none">
          普通终端尚未登录 Claude 订阅。可在其中运行 <code>claude auth login</code>
          ，登录后会在这里出现。
        </p>
      )}
      <div className="claude-list-heading flex items-center justify-between flex-wrap gap-2 my-2.5 mb-2 flex-none">
        <div className="claude-list-title flex items-center flex-wrap gap-2 min-w-0">
          <h4 className="flex items-center gap-1.5 m-0 text-base font-semibold text-strong">
            账号列表{" "}
            <span className="px-2 py-px rounded-pill bg-ds-control-bg text-muted font-sans text-xs font-medium leading-normal">
              {visibleProfiles?.length ?? "—"}
            </span>
          </h4>
          {requestingUsage || checking ? (
            <small className="text-muted text-xs" role="status">
              {requestingUsage ? "正在请求账号用量…" : "正在查询账号用量…"}
            </small>
          ) : (
            accounts &&
            accounts.length > 0 && (
              <small className="text-muted text-xs">
                {accounts.filter((a) => a.enabled).length} 个启用调度
              </small>
            )
          )}
        </div>
        <div className="claude-add-profile flex items-center gap-1.5 min-w-0">
          <button
            type="button"
            className={`${BTN_PRIMARY} px-2 @[391px]:px-3.5 flex-none`}
            disabled={busy || environmentBusy || Boolean(environment)}
            onClick={() => perform(() => login())}
          >
            <Plus size={14} />
            登录新账号
          </button>
        </div>
      </div>
      <section
        className="claude-profile-list flex-1 min-h-24 overflow-y-auto overscroll-y-contain [scrollbar-width:thin] [scrollbar-color:var(--focus)_transparent] [scrollbar-gutter:stable] p-[1px_3px_4px_1px] focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-1"
        aria-label="账号列表"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: Scrollable region requires keyboard focusability for scrolling
        tabIndex={0}
      >
        {accounts === null && !error && <p role="status">正在读取账号…</p>}
        {accounts?.length === 0 && !detected && (
          <div className="claude-profile-empty text-center border border-dashed border-ds-card-border rounded-lg px-3 py-6">
            <img src={crabIcon} alt="" className="w-8 mx-auto" />
            <p className="my-1 text-base font-medium">尚无已加入调度的账号</p>
          </div>
        )}
        <QuotaClock accounts={visibleProfiles}>
          {detected && (
            <DetectedProfile
              key={detected.identity || detected.email}
              profile={detected}
              usageEnvironment={usageEnvironment}
              busy={busy || environmentBusy || Boolean(environment)}
              perform={perform}
              change={load}
              join={() => perform(joinDetected)}
            />
          )}
          {accounts?.map((profile) => (
            <ProfileCard
              key={profile.id}
              profile={profile}
              environment={environment}
              usageEnvironment={usageEnvironment}
              busy={busy || environmentBusy}
              perform={perform}
              change={load}
              login={login}
              cancelDraft={cancelDraft}
              exitNodes={exitNodes}
              activeExitNode={activeExitNode}
              active={activeCounts.get(profile.id)?.all || 0}
              defaultActive={activeCounts.get(profile.id)?.fromDefault || 0}
            />
          ))}
        </QuotaClock>
      </section>
    </section>
  );
}
