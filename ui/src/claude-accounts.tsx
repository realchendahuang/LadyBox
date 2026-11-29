import { Plus } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import crabIcon from "./claude-account-crab.svg";
import { DetectedProfile, ProfileCard } from "./features/accounts/ProfileCards";
import { QuotaClock } from "./features/accounts/QuotaDisplay";
import {
  type ClaudeAccountProfile,
  type ClaudeAccountsPanelProps,
  getErrorMessage,
} from "./features/accounts/types";
import { InlineSelect } from "./inline-select";
import { BTN_BASE, BTN_PRIMARY, ERROR_BANNER } from "./panel-helpers";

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
    activeBrowserAccount,
    exitAlerts = [],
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
      className="claude-profiles tn-prose-cjk @container [--quota-five:var(--accent,#c6613f)] [--quota-seven:var(--success,#457a68)] w-full max-w-[720px] min-w-0 min-h-0 flex-1 flex flex-col mx-auto text-base"
      aria-label="Claude 账号管理"
    >
      <div className="claude-toolbar grid gap-2 flex-none">
        <details className="claude-scheduling border border-ds-card-border rounded-[12px] bg-ds-card px-4 py-1 open:max-h-[42vh] open:overflow-y-auto open:pb-3.5">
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
      {exitAlerts.length > 0 && (
        <div className="mt-1.5 flex flex-col gap-1.5 flex-none">
          {exitAlerts.map((alert) => (
            <div
              key={`${alert.code}-${alert.account_id || alert.ip || alert.message}`}
              role="alert"
              className={`px-2.5 py-1.5 rounded-xs border text-xs leading-[1.45] ${
                alert.severity === "high"
                  ? "border-danger/40 bg-danger/8 text-danger"
                  : "border-warning/40 bg-warning/8 text-strong"
              }`}
            >
              <strong>{alert.message}</strong>
              {alert.detail && <div className="text-muted mt-0.5">{alert.detail}</div>}
            </div>
          ))}
        </div>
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
          <h4 className="flex items-center gap-1.5 m-0 text-base font-medium text-strong">
            账号列表{" "}
            <span className="px-2 py-px rounded-pill bg-ds-control-bg text-muted font-mono tabular-nums text-xs font-medium leading-normal">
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
              <small className="text-muted text-xs tabular-nums">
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
            <Plus size={14} strokeWidth={1.65} />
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
