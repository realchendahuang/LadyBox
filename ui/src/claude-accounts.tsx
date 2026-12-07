import { Globe2, LoaderCircle, Plug, Plus, Power } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import crabIcon from "./claude-account-crab.svg";
import { DetectedProfile, ProfileCard } from "./features/accounts/ProfileCards";
import { QuotaClock } from "./features/accounts/QuotaDisplay";
import {
  type ClaudeAccountProfile,
  type ClaudeAccountsPanelProps,
  getErrorMessage,
} from "./features/accounts/types";
import { useSettingsSearchTarget } from "./features/settings/SettingsPrimitives";
import { InlineSelect } from "./inline-select";
import { BTN_BASE, BTN_PRIMARY, BTN_QUIET, ERROR_BANNER } from "./panel-helpers";
import { useWorkbenchStore } from "./stores";
import { useWindowVisibility } from "./window-visibility";

export type {
  ClaudeAccountProfile,
  ClaudeAccountQuota,
  ClaudeAccountsPanelProps,
  ClaudeAccountsRegistry,
  ClaudeAccountsTabLike,
  ClaudeExitNode,
  ClaudeQuotaSnapshot,
  ClaudeSchedulingConfig,
  UseClaudeAccountsResult,
} from "./features/accounts/types";
export { useClaudeAccounts } from "./features/accounts/useClaudeAccounts";

/** Multi-account Claude scheduling, quota telemetry, exit-node binding, and login management panel. */
export function ClaudeAccountsPanel({
  store,
  running,
  environmentBusy,
  setupProxy = false,
  visible = true,
  onConfigureProxy,
  onStartEnvironment,
  activeProviderName = "",
  onOpenProviders,
  tabs,
  login,
  onConfirm,
}: ClaudeAccountsPanelProps & { visible?: boolean }) {
  const storeWindowVisible = useWorkbenchStore((state) => state.windowVisible);
  const nativeWindowVisible = useWindowVisibility();
  const effectiveVisible = visible && storeWindowVisible && nativeWindowVisible;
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
    activeBrowserAccount,
    exitAlerts = [],
    load,
    error,
  } = store;
  const [busy, setBusy] = useState(false);
  const [requestingUsage, setRequestingUsage] = useState(false);
  const [actionError, setActionError] = useState("");
  const [actionNotice, setActionNotice] = useState("");
  const schedulingSearch = useSettingsSearchTarget<HTMLDetailsElement>("accounts.scheduling");

  const visibleProfiles = useMemo(
    () => (detected ? [detected, ...(accounts || [])] : accounts),
    [accounts, detected],
  );
  const accountStateLoading =
    running && (accounts === null || (requestingUsage && detectionStatus === "offline"));
  const environment = accountStateLoading
    ? "loading"
    : !running || detectionStatus === "offline"
      ? "offline"
      : detectionStatus === "update_required"
        ? "update_required"
        : "";
  const usageEnvironment = environment || (usageUnavailable ? "blocked" : "");
  const checking = Boolean(
    !usageEnvironment &&
      (usageRunning || visibleProfiles?.some((profile) => profile.usage_checking)),
  );
  const isEmptyList = accounts?.length === 0 && !detected;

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
    if (!effectiveVisible) {
      setRequestingUsage(false);
      return;
    }
    let mounted = true;
    const shouldAutoQueryUsage = running && !activeProviderName;
    setRequestingUsage(shouldAutoQueryUsage);
    if (shouldAutoQueryUsage) {
      void load({ action: "usage_panel" })
        .catch(() => {})
        .finally(() => {
          if (mounted) setRequestingUsage(false);
        });
    } else {
      void load();
    }
    return () => {
      mounted = false;
    };
  }, [load, running, effectiveVisible, activeProviderName]);

  useEffect(() => {
    if (!effectiveVisible || !running) return;
    const timer = setInterval(
      () => {
        if (
          useWorkbenchStore.getState().windowVisible &&
          document.visibilityState !== "hidden" &&
          window.cageWindowVisible !== false
        ) {
          void load(undefined, true);
        }
      },
      checking ? 2000 : 12000,
    );
    return () => clearInterval(timer);
  }, [load, checking, effectiveVisible, running]);

  const perform = async (operation: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    setActionError("");
    setActionNotice("");
    try {
      await operation();
    } catch (e) {
      setActionError(getErrorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const cancelDraft = async (profile: ClaudeAccountProfile) => {
    if (
      await onConfirm({
        title: `撤销添加「${profile.label || profile.email}」？`,
        body: "将从列表移除，环境内资料保留。",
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
      className="claude-profiles tn-prose-cjk @container [--quota-five:var(--tone-accent)] [--quota-seven:var(--tone-success)] w-full min-w-0 min-h-0 flex-1 flex flex-col text-base"
      aria-label="Claude 账号管理"
    >
      {activeProviderName ? (
        <div
          role="note"
          className="tone-card dh-card border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] mb-3 flex flex-wrap items-center justify-between gap-2.5 rounded-[var(--tone-radius-xl)] px-4 py-3 text-xs text-[var(--tone-ink)] flex-none"
        >
          <span className="inline-flex items-center gap-2 min-w-0 flex-1 leading-[1.5]">
            <Plug
              size={14}
              strokeWidth={1.5}
              className="text-[var(--tone-success)] shrink-0"
              aria-hidden="true"
            />
            <span className="tone-wrap-phrase dh-wrap-phrase">使用「{activeProviderName}」</span>
          </span>
          <div className="flex items-center gap-1.5 shrink-0 flex-wrap">
            {setupProxy && onConfigureProxy && (
              <button
                type="button"
                className={`${BTN_QUIET} h-7 px-2.5 text-xs shrink-0`}
                onClick={onConfigureProxy}
              >
                去配置代理
              </button>
            )}
            {onOpenProviders && (
              <button
                type="button"
                className={`${BTN_QUIET} h-7 px-2.5 text-xs shrink-0`}
                onClick={onOpenProviders}
              >
                管理模型供应商
              </button>
            )}
          </div>
        </div>
      ) : setupProxy ? (
        <div
          role="status"
          className="claude-proxy-hint tone-card dh-card border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] mb-3 flex flex-wrap items-center justify-between gap-3 rounded-[var(--tone-radius-xl)] px-4 py-3 text-xs text-[var(--tone-ink)] flex-none"
        >
          <div className="flex items-center gap-2 min-w-0 flex-1">
            <Globe2
              size={15}
              strokeWidth={1.5}
              className="text-[var(--tone-accent)] shrink-0"
              aria-hidden="true"
            />
            <span className="font-medium text-[var(--tone-ink)]">未配置代理</span>
          </div>
          {(onConfigureProxy || onOpenProviders) && (
            <div className="flex items-center gap-1.5 shrink-0 flex-wrap">
              {onConfigureProxy && (
                <button
                  type="button"
                  className={`${BTN_QUIET} h-7 px-2.5 text-xs shrink-0`}
                  onClick={onConfigureProxy}
                >
                  去配置代理
                </button>
              )}
              {onOpenProviders && (
                <button
                  type="button"
                  className={`${BTN_QUIET} h-7 px-2.5 text-xs shrink-0`}
                  onClick={onOpenProviders}
                >
                  前往模型供应商
                </button>
              )}
            </div>
          )}
        </div>
      ) : null}
      <div className="claude-toolbar grid gap-2 flex-none">
        <details
          ref={schedulingSearch.ref}
          data-settings-search-id="accounts.scheduling"
          data-settings-search-highlighted={schedulingSearch.highlighted ? "true" : undefined}
          className={`claude-scheduling tone-card dh-card border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] rounded-[var(--tone-radius-xl)] px-4 py-1 open:max-h-[42vh] open:overflow-y-auto open:pb-3.5 ${
            schedulingSearch.highlighted
              ? "ring-2 ring-inset ring-[var(--tone-accent,var(--dh-accent))]/45"
              : ""
          }`}
        >
          <summary className="cursor-[var(--control-cursor,default)] py-2 text-sm font-medium text-[var(--tone-ink)] select-none">
            调度设置 · {store.scheduling.mode === "sequential" ? "顺序优先" : "均衡分配"}
          </summary>
          <p className="m-0 mt-1 text-xs text-[var(--tone-ink-muted)] leading-[1.45]">
            {store.scheduling.mode === "sequential"
              ? "按列表顺序优先使用可用账号，额度受限时自动顺延。"
              : "按剩余额度与并发数自动分配新对话。"}
          </p>
          <div className="claude-scheduling-fields grid grid-cols-1 @[461px]:grid-cols-2 gap-x-2.5 gap-y-2 mt-2">
            <div className="grid gap-1 text-xs text-[var(--tone-ink-muted)]">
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
          </div>
          {store.scheduling.mode === "sequential" && accounts && accounts.length > 1 && (
            <section
              className="claude-account-order max-h-28 overflow-auto mt-2 pt-2 border-t border-[var(--tone-border-subtle)] space-y-1"
              aria-label="账号优先顺序"
            >
              {accounts.map((profile, index) => (
                <div key={profile.id} className="flex gap-1.5 items-center min-h-6 min-w-0 text-sm">
                  <span className="flex-1 min-w-0 break-words font-sans tone-tabular dh-tabular tabular-nums">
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
                  <button
                    type="button"
                    className={`${BTN_BASE} min-h-[22px] px-2 py-px text-xs`}
                    disabled={busy || index === accounts.length - 1}
                    aria-label={`降低 ${profile.label || profile.email} 的优先级`}
                    onClick={() => {
                      const order = accounts.map((a) => a.id);
                      const next = order[index + 1];
                      const curr = order[index];
                      if (next !== undefined && curr !== undefined) {
                        order[index + 1] = curr;
                        order[index] = next;
                      }
                      void perform(() =>
                        load({ action: "scheduling", scheduling: store.scheduling, order }),
                      );
                    }}
                  >
                    下移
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
      {exitAlerts.length > 0 && (
        <div className="mt-1.5 flex flex-col gap-1.5 flex-none">
          {exitAlerts.map((alert) => (
            <div
              key={`${alert.code}-${alert.account_id || alert.ip || alert.message}`}
              role="alert"
              className={`px-3 py-2 rounded-[var(--tone-radius-lg)] text-xs leading-[1.5] ${
                alert.severity === "high"
                  ? "bg-[var(--tone-danger-soft)] text-[var(--tone-danger-ink)]"
                  : "bg-[var(--tone-warning-soft)] text-[var(--tone-ink)]"
              }`}
            >
              <span className="inline-flex items-center gap-1.5">
                <span
                  className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                    alert.severity === "high"
                      ? "bg-[var(--tone-danger)]"
                      : "bg-[var(--tone-warning)]"
                  }`}
                  aria-hidden="true"
                />
                <strong>{alert.message}</strong>
              </span>
              {alert.detail && (
                <div className="text-[var(--tone-ink-muted)] mt-0.5 pl-3">{alert.detail}</div>
              )}
            </div>
          ))}
        </div>
      )}
      {sharedExitWarning && (
        <p
          className="claude-exit-warning mt-1.5 mb-0 px-3 py-2 rounded-[var(--tone-radius-lg)] border border-[var(--tone-warning-border)] bg-[var(--tone-warning-soft)] text-[var(--tone-ink)] text-xs leading-[1.5] flex-none"
          role="alert"
        >
          {sharedExitWarning}
        </p>
      )}
      {actionNotice && (
        <p
          className="claude-profile-note mt-[5px] mb-0 text-xs text-[var(--tone-success-ink)] flex-none"
          role="status"
        >
          {actionNotice}
        </p>
      )}
      {loginNotice && (
        <p
          className="claude-profile-note mt-[5px] mb-0 text-xs text-[var(--tone-ink-muted)] flex-none"
          role="status"
        >
          {loginNotice}
        </p>
      )}
      {detectionError && (
        <p className={`account-error ${ERROR_BANNER} mt-[5px] mb-0 flex-none`} role="alert">
          {detectionError}
        </p>
      )}
      {usageUnavailable && !environment && !setupProxy && (
        <p
          className="claude-profile-note mt-[5px] mb-0 text-xs text-[var(--tone-ink-muted)] flex-none"
          role="status"
        >
          {usageUnavailable}
        </p>
      )}
      <div className="claude-list-heading flex items-center justify-between flex-wrap gap-2 my-3 mb-2 flex-none">
        <div className="claude-list-title flex items-center flex-wrap gap-2 min-w-0">
          <h4 className="flex items-center gap-1.5 m-0 text-sm font-medium text-[var(--tone-ink)]">
            账号列表{" "}
            <span className="px-2 py-px rounded-full bg-[var(--tone-bg-muted)] text-[var(--tone-ink-muted)] font-sans tone-tabular dh-tabular tabular-nums text-xs font-medium leading-normal">
              {visibleProfiles?.length ?? "—"}
            </span>
          </h4>
          {requestingUsage || checking ? (
            <small className="text-[var(--tone-ink-muted)] text-xs" role="status">
              {requestingUsage ? "正在请求用量…" : "正在查询用量…"}
            </small>
          ) : (
            accounts &&
            accounts.length > 0 && (
              <small className="text-[var(--tone-ink-muted)] text-xs font-sans tone-tabular dh-tabular tabular-nums">
                {accounts.filter((a) => a.enabled).length} 个启用
              </small>
            )
          )}
        </div>
        <div className="claude-add-profile flex items-center gap-1.5 min-w-0">
          <button
            type="button"
            className={`${BTN_PRIMARY} px-2 @[391px]:px-3.5 flex-none`}
            disabled={busy || environmentBusy || Boolean(environment)}
            title={
              environment === "loading"
                ? "正在加载账号状态…"
                : environment === "offline"
                  ? "请先启动隔离环境后再登录新账号"
                  : environment === "update_required"
                    ? "请先完成环境组件更新后再登录新账号"
                    : environmentBusy
                      ? "环境任务执行中，请稍候"
                      : undefined
            }
            onClick={() => perform(() => login())}
          >
            {environment === "loading" ? (
              <LoaderCircle
                size={13}
                strokeWidth={1.5}
                className="spin motion-reduce:animate-none"
                aria-hidden="true"
              />
            ) : (
              <Plus size={14} strokeWidth={1.5} />
            )}
            {environment === "loading" ? "正在加载账号状态…" : "登录新账号"}
          </button>
        </div>
      </div>
      <section
        className="claude-profile-list tone-scrollbar flex-1 min-h-24 overflow-y-auto overscroll-y-contain py-0.5 focus-visible:outline-none focus-visible:shadow-[var(--tone-shadow-focus)]"
        aria-label="账号列表"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: Scrollable region requires keyboard focusability for scrolling
        tabIndex={0}
      >
        {accounts === null && !error && (
          <p
            role="status"
            className="flex items-center justify-center gap-2 py-6 m-0 text-xs text-[var(--tone-ink-muted)]"
          >
            <LoaderCircle
              size={14}
              strokeWidth={1.5}
              className="spin motion-reduce:animate-none"
              aria-hidden="true"
            />
            正在读取账号…
          </p>
        )}
        {isEmptyList && (
          <div className="claude-profile-empty flex flex-wrap items-center justify-between gap-3 border border-dashed border-[var(--tone-border)] rounded-[var(--tone-radius-xl)] bg-[var(--tone-bg-subtle)] px-4 py-3.5">
            <div className="flex items-center gap-2.5 min-w-0">
              <img src={crabIcon} alt="" className="w-6 shrink-0" />
              <p className="m-0 text-sm font-medium text-[var(--tone-ink)]">暂无账号</p>
            </div>
            {(!running && onStartEnvironment) ||
            (!setupProxy && !activeProviderName && onOpenProviders) ? (
              <div className="flex items-center gap-2 flex-wrap">
                {!running && onStartEnvironment && (
                  <button
                    type="button"
                    className={`${BTN_PRIMARY} min-h-control-sm h-8 px-3.5 text-xs`}
                    disabled={busy || environmentBusy}
                    onClick={() => void onStartEnvironment()}
                  >
                    <Power size={13} strokeWidth={1.5} aria-hidden="true" />
                    立即启动环境
                  </button>
                )}
                {!setupProxy && !activeProviderName && onOpenProviders && (
                  <button
                    type="button"
                    className={`${BTN_QUIET} h-8 px-3 text-xs`}
                    onClick={onOpenProviders}
                  >
                    前往模型供应商
                  </button>
                )}
              </div>
            ) : null}
          </div>
        )}
        <QuotaClock accounts={visibleProfiles} active={effectiveVisible && running}>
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
              onConfirm={onConfirm}
              onSwitchDone={setActionNotice}
              exitNodes={exitNodes}
              activeExitNode={activeExitNode}
              activeBrowserAccount={activeBrowserAccount}
              active={activeCounts.get(profile.id)?.all || 0}
              defaultActive={activeCounts.get(profile.id)?.fromDefault || 0}
            />
          ))}
        </QuotaClock>
      </section>
    </section>
  );
}
