import { Globe2, LoaderCircle, Plug, Plus, Power } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useControlWSConnected } from "./api/control-ws";
import crabIcon from "./claude-account-crab.svg";
import { ToneAlert, ToneBadge, ToneButton, ToneCollapsible, ToneSelect } from "./components/tone";
import { DetectedProfile, ProfileCard } from "./features/accounts/ProfileCards";
import { QuotaClock } from "./features/accounts/QuotaDisplay";
import {
  type ClaudeAccountProfile,
  type ClaudeAccountsPanelProps,
  getErrorMessage,
} from "./features/accounts/types";
import { useSettingsSearchTarget } from "./features/settings/SettingsPrimitives";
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
  const wsConnected = useControlWSConnected();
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
  const [schedulingOpen, setSchedulingOpen] = useState(false);
  const schedulingSearch = useSettingsSearchTarget<HTMLDivElement>("accounts.scheduling");

  useEffect(() => {
    if (schedulingSearch.highlighted) {
      setSchedulingOpen(true);
    }
  }, [schedulingSearch.highlighted]);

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
    const pollMs = checking ? 2000 : wsConnected ? 30_000 : 12_000;
    const timer = setInterval(() => {
      if (
        useWorkbenchStore.getState().windowVisible &&
        document.visibilityState !== "hidden" &&
        window.cageWindowVisible !== false
      ) {
        void load(undefined, true);
      }
    }, pollMs);
    return () => clearInterval(timer);
  }, [load, checking, effectiveVisible, running, wsConnected]);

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
      className="claude-profiles tn-prose-cjk @container flex min-h-0 w-full min-w-0 flex-1 flex-col text-base [--quota-five:var(--tone-accent)] [--quota-seven:var(--tone-success)]"
      aria-label="Claude 账号管理"
    >
      {activeProviderName ? (
        <div
          role="note"
          className="mb-3 flex flex-none flex-wrap items-center justify-between gap-2.5 rounded-[var(--tone-radius-xl)] bg-[var(--tone-bg-subtle)] px-4 py-3 text-[length:var(--tone-text-sm)] text-[var(--tone-ink)]"
        >
          <span className="inline-flex min-w-0 flex-1 items-center gap-2 leading-[1.5]">
            <Plug
              size={14}
              strokeWidth={1.5}
              className="shrink-0 text-[var(--tone-success)]"
              aria-hidden="true"
            />
            <span className="tone-wrap-phrase">使用「{activeProviderName}」</span>
          </span>
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {setupProxy && onConfigureProxy && (
              <ToneButton variant="secondary" size="xs" onClick={onConfigureProxy}>
                去配置代理
              </ToneButton>
            )}
            {onOpenProviders && (
              <ToneButton variant="ghost" size="xs" onClick={onOpenProviders}>
                管理模型供应商
              </ToneButton>
            )}
          </div>
        </div>
      ) : setupProxy ? (
        <div
          role="status"
          className="claude-proxy-hint mb-3 flex flex-none flex-wrap items-center justify-between gap-3 rounded-[var(--tone-radius-xl)] bg-[var(--tone-bg-subtle)] px-4 py-3 text-[length:var(--tone-text-sm)] text-[var(--tone-ink)]"
        >
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <Globe2
              size={15}
              strokeWidth={1.5}
              className="shrink-0 text-[var(--tone-accent)]"
              aria-hidden="true"
            />
            <span className="font-medium text-[var(--tone-ink)]">未配置代理</span>
          </div>
          {(onConfigureProxy || onOpenProviders) && (
            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
              {onConfigureProxy && (
                <ToneButton variant="secondary" size="xs" onClick={onConfigureProxy}>
                  去配置代理
                </ToneButton>
              )}
              {onOpenProviders && (
                <ToneButton variant="ghost" size="xs" onClick={onOpenProviders}>
                  前往模型供应商
                </ToneButton>
              )}
            </div>
          )}
        </div>
      ) : null}
      <div className="claude-toolbar grid flex-none gap-2">
        <ToneCollapsible
          ref={schedulingSearch.ref}
          variant="flush"
          open={schedulingOpen}
          onOpenChange={setSchedulingOpen}
          data-settings-search-id="accounts.scheduling"
          data-settings-search-highlighted={schedulingSearch.highlighted ? "true" : undefined}
          className={`claude-scheduling tone-card rounded-[var(--tone-radius-xl)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-4 py-1 ${
            schedulingSearch.highlighted ? "ring-2 ring-[var(--tone-accent)]/45 ring-inset" : ""
          }`}
          triggerClassName="py-2 text-sm font-medium text-[var(--tone-ink)]"
          panelClassName="max-h-[42vh] overflow-y-auto pt-0 pb-3.5"
          trigger={`调度设置 · ${store.scheduling.mode === "sequential" ? "顺序优先" : "均衡分配"}`}
        >
          <div className="claude-scheduling-fields mt-2 grid grid-cols-1 gap-x-2.5 gap-y-2 @[461px]:grid-cols-2">
            <div className="grid gap-1 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-secondary)]">
              <span>新会话分配</span>
              <ToneSelect
                size="sm"
                mobileSheet={false}
                ariaLabel="新会话分配"
                value={store.scheduling.mode}
                disabled={busy}
                options={[
                  { value: "balanced", label: "均衡分配" },
                  { value: "sequential", label: "按列表顺序优先" },
                ]}
                onValueChange={(mode) =>
                  void perform(() =>
                    load({ action: "scheduling", scheduling: { ...store.scheduling, mode } }),
                  )
                }
              />
            </div>
          </div>
          {store.scheduling.mode === "sequential" && accounts && accounts.length > 1 && (
            <section
              className="claude-account-order mt-2 max-h-28 space-y-1 overflow-auto border-t border-[var(--tone-border-subtle)] pt-2"
              aria-label="账号优先顺序"
            >
              {accounts.map((profile, index) => (
                <div key={profile.id} className="flex min-h-6 min-w-0 items-center gap-1.5 text-sm">
                  <span className="tone-tabular min-w-0 flex-1 font-sans break-words tabular-nums">
                    {index + 1}. {profile.label || profile.email}
                  </span>
                  <ToneButton
                    variant="ghost"
                    size="xs"
                    className="min-h-[22px] px-2 py-px text-xs"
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
                  </ToneButton>
                  <ToneButton
                    variant="ghost"
                    size="xs"
                    className="min-h-[22px] px-2 py-px text-xs"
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
                  </ToneButton>
                </div>
              ))}
            </section>
          )}
        </ToneCollapsible>
      </div>
      {(actionError || error) && (
        <ToneAlert tone="destructive" className="account-error mt-[5px] flex-none">
          {actionError || error}
        </ToneAlert>
      )}
      {exitAlerts.length > 0 && (
        <div className="mt-1.5 flex flex-none flex-col gap-1.5">
          {exitAlerts.map((alert) => (
            <ToneAlert
              key={`${alert.code}-${alert.account_id || alert.ip || alert.message}`}
              tone={alert.severity === "high" ? "destructive" : "warning"}
              role="alert"
              title={alert.message}
              className="py-2 text-xs"
              action={
                onConfigureProxy ? (
                  <ToneButton
                    variant="ghost"
                    size="xs"
                    className="h-6 shrink-0 px-2 text-xs"
                    onClick={onConfigureProxy}
                  >
                    调整出口
                  </ToneButton>
                ) : undefined
              }
            >
              {alert.detail}
            </ToneAlert>
          ))}
        </div>
      )}
      {sharedExitWarning && (
        <ToneAlert
          tone="warning"
          role="alert"
          className="claude-exit-warning mt-1.5 flex-none text-xs"
        >
          {sharedExitWarning}
        </ToneAlert>
      )}
      {actionNotice && (
        <p
          className="claude-profile-note mt-[5px] mb-0 flex-none text-[length:var(--tone-text-caption)] text-[var(--tone-success-ink)]"
          role="status"
        >
          {actionNotice}
        </p>
      )}
      {loginNotice && (
        <p
          className="claude-profile-note mt-[5px] mb-0 flex-none text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]"
          role="status"
        >
          {loginNotice}
        </p>
      )}
      {detectionError && (
        <ToneAlert tone="destructive" className="account-error mt-[5px] flex-none">
          {detectionError}
        </ToneAlert>
      )}
      {usageUnavailable && !environment && !setupProxy && (
        <p
          className="claude-profile-note mt-[5px] mb-0 flex-none text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]"
          role="status"
        >
          {usageUnavailable}
        </p>
      )}
      <div className="claude-list-heading my-3 mb-2 flex flex-none flex-wrap items-center justify-between gap-2">
        <div className="claude-list-title flex min-w-0 flex-wrap items-center gap-2">
          <h4 className="m-0 flex items-center gap-1.5 text-sm font-medium text-[var(--tone-ink)]">
            账号列表
            {visibleProfiles !== null && (
              <ToneBadge tone="neutral">{visibleProfiles.length}</ToneBadge>
            )}
          </h4>
          {requestingUsage || checking ? (
            <small className="text-xs text-[var(--tone-ink-muted)]" role="status">
              {requestingUsage ? "正在请求用量…" : "正在查询用量…"}
            </small>
          ) : (
            accounts &&
            accounts.length > 0 && (
              <small className="tone-tabular font-sans text-xs text-[var(--tone-ink-muted)] tabular-nums">
                {accounts.filter((a) => a.enabled).length} 个启用
              </small>
            )
          )}
        </div>
        <div className="claude-add-profile flex min-w-0 items-center gap-1.5">
          <ToneButton
            variant="primary"
            size="sm"
            className="flex-none px-2 @[391px]:px-3.5"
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
            onClick={() =>
              void perform(async () => {
                const highAlerts = exitAlerts.filter((a) => a.severity === "high");
                if (highAlerts.length > 0 || sharedExitWarning) {
                  const detail =
                    highAlerts[0]?.message ||
                    sharedExitWarning ||
                    "当前代理出口存在账号关联风险，建议先绑定独立纯净节点。";
                  const confirmed = await onConfirm({
                    title: "当前出口存在关联风险，仍要登录新账号？",
                    body: detail,
                    confirm: "继续登录",
                    danger: highAlerts.length > 0,
                  });
                  if (confirmed !== true) return;
                }
                await login();
              })
            }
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
          </ToneButton>
        </div>
      </div>
      <section
        className="claude-profile-list tone-scrollbar min-h-24 flex-1 overflow-y-auto overscroll-y-contain py-0.5 focus-visible:shadow-[var(--tone-shadow-focus)] focus-visible:outline-none"
        aria-label="账号列表"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: Scrollable region requires keyboard focusability for scrolling
        tabIndex={0}
      >
        {accounts === null && !error && (
          <p
            role="status"
            className="m-0 flex items-center justify-center gap-2 py-6 text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]"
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
          <div className="claude-profile-empty flex flex-wrap items-center justify-between gap-3 rounded-[var(--tone-radius-xl)] bg-[var(--tone-bg-subtle)]/75 px-4 py-3.5">
            <div className="flex min-w-0 items-center gap-2.5">
              <img src={crabIcon} alt="" className="w-6 shrink-0" />
              <p className="m-0 text-sm font-medium text-[var(--tone-ink)]">暂无账号</p>
            </div>
            {(!running && onStartEnvironment) ||
            (!setupProxy && !activeProviderName && onOpenProviders) ? (
              <div className="flex flex-wrap items-center gap-2">
                {!running && onStartEnvironment && (
                  <ToneButton
                    variant="primary"
                    size="sm"
                    disabled={busy || environmentBusy}
                    onClick={() => void onStartEnvironment()}
                  >
                    <Power size={13} strokeWidth={1.5} aria-hidden="true" />
                    立即启动环境
                  </ToneButton>
                )}
                {!setupProxy && !activeProviderName && onOpenProviders && (
                  <ToneButton
                    variant={!running && onStartEnvironment ? "ghost" : "secondary"}
                    size="sm"
                    onClick={onOpenProviders}
                  >
                    前往模型供应商
                  </ToneButton>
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
              highRiskAlerts={exitAlerts.filter(
                (alert) =>
                  alert.severity === "high" &&
                  (!alert.account_id || alert.account_id === profile.id),
              )}
              active={activeCounts.get(profile.id)?.all || 0}
              defaultActive={activeCounts.get(profile.id)?.fromDefault || 0}
            />
          ))}
        </QuotaClock>
      </section>
    </section>
  );
}
