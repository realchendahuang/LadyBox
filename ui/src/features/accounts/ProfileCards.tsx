import {
  Archive,
  ArchiveRestore,
  ArrowRightLeft,
  Ban,
  Check,
  LoaderCircle,
  Pencil,
  Plus,
  RefreshCw,
  TerminalSquare,
  Trash2,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import crabIcon from "../../claude-account-crab.svg";
import { InlineSelect } from "../../inline-select";
import { AnimatePresence, MOTION_EASE, m } from "../../motion";
import {
  BTN_BASE,
  BTN_ICON,
  BTN_QUIET,
  BTN_QUIET_DANGER,
  BTN_TEXT,
  INPUT_BASE,
  isImeComposing,
} from "../../panel-helpers";
import type { ConfirmDialogOptions, ConfirmDialogResult } from "../../stores";
import { ProfileUsage, UsageNote, useUsageCheck } from "./QuotaDisplay";
import {
  type ClaudeAccountProfile,
  type ClaudeExitNode,
  STATUS_LABELS,
  type UseClaudeAccountsResult,
} from "./types";

export interface DetectedProfileProps {
  profile: ClaudeAccountProfile;
  usageEnvironment: string;
  busy: boolean;
  join: () => void;
  perform: (operation: () => Promise<unknown>) => Promise<void>;
  change: UseClaudeAccountsResult["load"];
}

/** Card for an unmanaged default-terminal Claude login detected inside the guest. */
export function DetectedProfile({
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
      className="claude-profile claude-detected tone-card dh-card border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] !border-dashed rounded-[var(--tone-radius-xl)] px-[9px] pt-2 pb-1.5 @[391px]:px-4 @[391px]:pt-3.5 @[391px]:pb-3 mb-2.5"
      aria-label={profile.email}
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.18, ease: MOTION_EASE }}
    >
      <div className="claude-profile-heading grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-1.5 @[391px]:gap-x-2.5">
        <span
          className="claude-profile-avatar grid place-items-center w-[26px] h-[26px] @[391px]:w-[30px] @[391px]:h-[30px] border border-[var(--tone-border)] rounded-[var(--tone-radius-sm)] bg-[var(--tone-accent-soft)]"
          aria-hidden="true"
        >
          <img src={crabIcon} alt="" className="w-5 h-auto" />
        </span>
        <div className="claude-profile-identity min-w-0">
          <div className="claude-profile-name flex items-center gap-[5px] min-w-0">
            <h4
              className="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap m-0 text-sm font-medium text-[var(--tone-ink)] tracking-normal"
              title={profile.email}
            >
              {profile.email}
            </h4>
            {profile.plan && (
              <span className="claude-profile-plan max-w-[7em] overflow-hidden text-ellipsis whitespace-nowrap rounded-full px-2 py-px bg-[var(--tone-bg-muted)] text-[var(--tone-ink-secondary)] text-2xs font-medium">
                {profile.plan}
              </span>
            )}
          </div>
          <div className="claude-profile-meta flex items-center gap-1.5 mt-px min-w-0 text-[var(--tone-ink-muted)] text-xs">
            <span className="claude-profile-status inline-flex items-center gap-1 flex-none before:content-[''] before:w-[5px] before:h-[5px] before:rounded-full before:bg-[var(--tone-ink-faint)]">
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
      <div className="claude-profile-actions flex items-center flex-wrap gap-y-1 gap-x-2.5 border-t border-[var(--tone-border-subtle)] pt-2 mt-1 min-w-0">
        <button
          type="button"
          className={`${BTN_QUIET} border-0 bg-transparent rounded-[var(--tone-radius-xs)] px-1.5 py-0.5 min-h-[22px] text-xs text-[var(--tone-ink)] gap-1`}
          disabled={busy}
          onClick={join}
        >
          <Plus size={13} strokeWidth={1.5} />
          加入调度
        </button>
        <button
          type="button"
          className={`${BTN_QUIET} border-0 bg-transparent rounded-[var(--tone-radius-xs)] px-1.5 py-0.5 min-h-[22px] text-xs text-[var(--tone-ink)] gap-1`}
          disabled={busy || Boolean(usageEnvironment) || usage.state === "checking"}
          onClick={usage.check}
        >
          <RefreshCw size={13} strokeWidth={1.5} />
          检查状态
        </button>
        <UsageNote profile={profile} state={usage.state} />
      </div>
    </m.article>
  );
}

export interface ProfileCardProps {
  profile: ClaudeAccountProfile;
  environment: string;
  usageEnvironment: string;
  busy: boolean;
  active: number;
  defaultActive: number;
  exitNodes?: ClaudeExitNode[];
  activeExitNode?: string;
  activeBrowserAccount?: string;
  perform: (operation: () => Promise<unknown>) => Promise<void>;
  change: UseClaudeAccountsResult["load"];
  login: (id?: string) => Promise<unknown>;
  cancelDraft: (profile: ClaudeAccountProfile) => Promise<void>;
  onConfirm: (options: ConfirmDialogOptions) => Promise<ConfirmDialogResult | boolean>;
  onSwitchDone?: (message: string) => void;
}

/** Card for a managed Claude account profile with rename, toggle, exit binding, atomic switch, lifecycle, and quota display. */
export function ProfileCard({
  profile,
  environment,
  usageEnvironment,
  busy,
  active,
  exitNodes = [],
  activeExitNode = "",
  activeBrowserAccount = "",
  perform,
  change,
  login,
  cancelDraft,
  onConfirm,
  onSwitchDone,
}: ProfileCardProps) {
  const [renaming, setRenaming] = useState(false);
  const [label, setLabel] = useState("");
  const [switching, setSwitching] = useState(false);
  const renameInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (renaming) renameInputRef.current?.focus();
  }, [renaming]);

  const displayName = profile.label || profile.email;
  const fromTerminal = profile.source === "default";
  const browserAccountKey = profile.profile_id || profile.id;
  const savedLabel = label.trim() || profile.email;
  const usage = useUsageCheck(profile, usageEnvironment, perform, change);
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
      className="claude-profile tone-card dh-card border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] tone-hover-card rounded-[var(--tone-radius-xl)] px-[9px] pt-2 pb-1.5 @[391px]:px-4 @[391px]:pt-3.5 @[391px]:pb-3 mb-2.5 transition-[border-color] duration-[var(--tone-dur-micro)]"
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
          } place-items-center w-[26px] h-[26px] @[391px]:w-[30px] @[391px]:h-[30px] border border-[var(--tone-border)] rounded-[var(--tone-radius-sm)] ${
            profile.enabled ? "bg-[var(--tone-accent-soft)]" : "bg-[var(--tone-bg-subtle)]"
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
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && (e.nativeEvent.isComposing || isImeComposing(e))) {
                      e.preventDefault();
                    }
                  }}
                />
                <button
                  type="submit"
                  className={`${BTN_BASE} min-h-6 px-2 py-0.5 text-xs`}
                  disabled={busy || !savedLabel}
                  aria-label="保存备注"
                >
                  <Check size={14} strokeWidth={1.5} />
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
                  className="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap m-0 text-sm font-medium text-[var(--tone-ink)] tracking-normal"
                  title={displayName}
                >
                  {displayName}
                </h4>
                {profile.plan && (
                  <span className="claude-profile-plan max-w-[7em] overflow-hidden text-ellipsis whitespace-nowrap rounded-full px-2 py-px bg-[var(--tone-bg-muted)] text-[var(--tone-ink-secondary)] text-2xs font-medium">
                    {profile.plan}
                  </span>
                )}
                {profile.banned && (
                  <span className="inline-flex items-center gap-1 rounded-full px-2 py-px bg-[var(--tone-danger-soft)] text-[var(--tone-danger-ink)] text-xs font-medium whitespace-nowrap">
                    <span
                      className="w-1.5 h-1.5 rounded-full bg-[var(--tone-danger)]"
                      aria-hidden="true"
                    />
                    已封禁
                  </span>
                )}
                {profile.archived && (
                  <span className="inline-flex items-center gap-1 rounded-full px-2 py-px bg-[var(--tone-bg-muted)] text-[var(--tone-ink-muted)] text-xs font-medium whitespace-nowrap">
                    <span
                      className="w-1.5 h-1.5 rounded-full bg-[var(--tone-ink-faint)]"
                      aria-hidden="true"
                    />
                    已归档
                  </span>
                )}
                {!profile.banned &&
                  !profile.archived &&
                  activeBrowserAccount &&
                  (browserAccountKey === activeBrowserAccount ||
                    (fromTerminal && activeBrowserAccount === "default")) && (
                    <span className="inline-flex items-center gap-1 rounded-full px-2 py-px bg-[var(--tone-success-soft)] text-[var(--tone-success-ink)] text-xs font-medium whitespace-nowrap">
                      <span
                        className="w-1.5 h-1.5 rounded-full bg-[var(--tone-success)]"
                        aria-hidden="true"
                      />
                      当前浏览器
                    </span>
                  )}
                <button
                  type="button"
                  className={`${BTN_ICON} w-5 h-5 min-h-5 p-0 flex-none text-[var(--tone-ink-muted)]`}
                  disabled={busy}
                  aria-label={`修改 ${displayName} 的备注`}
                  onClick={() => {
                    setLabel(profile.label === profile.email ? "" : profile.label || "");
                    setRenaming(true);
                  }}
                >
                  <Pencil size={13} strokeWidth={1.5} />
                </button>
              </m.div>
            )}
          </AnimatePresence>
          <div className="claude-profile-meta contents @[301px]:flex items-center gap-1.5 mt-px min-w-0 text-[var(--tone-ink-muted)] text-xs">
            <span
              className={`claude-profile-status col-[1/3] row-start-2 @[301px]:col-auto @[301px]:row-auto inline-flex items-center gap-1 flex-none before:content-[''] before:w-[5px] before:h-[5px] before:rounded-full ${
                profile.status === "ready"
                  ? "before:bg-[var(--tone-success)]"
                  : "before:bg-[var(--tone-ink-faint)]"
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
              <span className="claude-profile-active text-xs text-[var(--tone-ink-muted)] font-sans tone-tabular dh-tabular tabular-nums whitespace-nowrap">
                {active} 个终端运行中
              </span>
            )}
          </div>
        </div>
        <label className="check-line claude-participation col-start-3 row-start-2 @[301px]:col-auto @[301px]:row-auto relative inline-flex items-center gap-[5px] m-0 min-h-6 text-[var(--tone-ink-muted)] text-xs cursor-[var(--control-cursor,pointer)] has-[:disabled]:opacity-60 has-[:disabled]:cursor-default">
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
            className="dh-switch-track w-[28px] h-[16px] rounded-full bg-[var(--tone-bg-muted)] border border-[var(--tone-border)] p-0.5 peer-checked:bg-[var(--tone-primary)] peer-checked:border-[var(--tone-primary)] peer-focus-visible:shadow-[var(--tone-shadow-focus)] before:content-[''] before:block before:w-2.5 before:h-2.5 before:rounded-full before:bg-[var(--tone-bg-card)] peer-checked:before:bg-[var(--tone-ink-on-primary)] before:shadow-[var(--tone-shadow-xs)] before:transition-transform before:duration-[var(--tone-dur-control)] before:ease-[var(--tone-ease-spring-snappy)] peer-checked:before:translate-x-3"
            aria-hidden="true"
          />
          <span>{profile.enabled ? "参与分配" : "已暂停"}</span>
        </label>
      </div>
      <ProfileUsage quota={profile.quota} state={usage.state} />
      {boundMismatch && (
        <p
          className="claude-exit-mismatch my-1.5 mb-0.5 px-2.5 py-1.5 rounded-[var(--tone-radius-md)] border border-[var(--tone-warning-border)] bg-[var(--tone-warning-soft)] text-[var(--tone-ink)] text-xs leading-[1.45]"
          role="status"
        >
          {boundMissing
            ? `未找到绑定节点「${boundRaw}」`
            : `绑定节点「${matchedNode?.name || boundRaw}」与当前「${activeNode?.name || activeExitNode}」不一致`}
        </p>
      )}
      <div className="claude-profile-actions flex items-center flex-wrap gap-y-1 gap-x-2 border-t border-[var(--tone-border-subtle)] pt-2 mt-1 min-w-0">
        {!profile.banned && !profile.archived && profile.status === "ready" && (
          <button
            type="button"
            className={`${BTN_QUIET} h-6 min-h-6 px-2 py-0.5 text-xs gap-1`}
            disabled={busy || Boolean(environment)}
            onClick={() =>
              void perform(async () => {
                setSwitching(true);
                try {
                  await change({
                    action: "atomic_switch",
                    id: fromTerminal ? "default" : profile.id,
                  });
                  onSwitchDone?.(`已切换至「${displayName}」`);
                } finally {
                  setSwitching(false);
                }
              })
            }
          >
            {switching ? (
              <LoaderCircle
                size={13}
                strokeWidth={1.5}
                className="spin motion-reduce:animate-none"
                aria-hidden="true"
              />
            ) : (
              <ArrowRightLeft size={13} strokeWidth={1.5} aria-hidden="true" />
            )}
            {switching ? "切换中…" : "一键切号"}
          </button>
        )}
        {fromTerminal ? (
          <span className="claude-profile-source text-xs text-[var(--tone-ink-muted)]">
            普通终端账号
          </span>
        ) : (
          <button
            type="button"
            className={`${BTN_QUIET} border-0 bg-transparent rounded-[var(--tone-radius-xs)] px-1.5 py-0.5 min-h-[22px] text-xs text-[var(--tone-ink)] gap-1`}
            disabled={busy || Boolean(environment) || active > 0}
            onClick={() => perform(() => login(profile.id))}
          >
            <TerminalSquare size={13} strokeWidth={1.5} />
            {profile.status === "ready" ? "重新登录" : "前往工作区登录"}
          </button>
        )}
        <button
          type="button"
          className={`${BTN_QUIET} border-0 bg-transparent rounded-[var(--tone-radius-xs)] px-1.5 py-0.5 min-h-[22px] text-xs text-[var(--tone-ink)] gap-1`}
          disabled={busy || Boolean(usageEnvironment) || usage.state === "checking"}
          onClick={usage.check}
        >
          <RefreshCw size={13} strokeWidth={1.5} />
          检查状态
        </button>
        {!profile.banned ? (
          <button
            type="button"
            className="quiet-button tone-press dh-press inline-flex items-center justify-center gap-1 cursor-[var(--control-cursor,pointer)] min-h-[22px] h-7 px-1.5 py-0.5 text-xs font-medium bg-transparent border-0 rounded-[var(--tone-radius-xs)] text-[var(--tone-ink-muted)] leading-[1.25] whitespace-nowrap hover:enabled:bg-[var(--tone-danger-soft)] hover:enabled:text-[var(--tone-danger-ink)] disabled:opacity-45 disabled:cursor-default focus-visible:outline-none focus-visible:shadow-[var(--tone-shadow-focus)]"
            disabled={busy}
            onClick={async () => {
              if (
                await onConfirm({
                  title: `将「${displayName}」标记为已封禁？`,
                  body: "暂停该账号调度，并对历史共享出口发出关联预警。",
                  confirm: "标记封禁",
                  danger: true,
                })
              ) {
                await perform(() => change({ action: "mark_banned", id: profile.id }));
              }
            }}
          >
            <Ban size={12} strokeWidth={1.5} />
            标记封禁
          </button>
        ) : (
          <button
            type="button"
            className={`${BTN_QUIET} border-0 bg-transparent rounded-[var(--tone-radius-xs)] px-1.5 py-0.5 min-h-[22px] text-xs text-[var(--tone-ink-muted)] gap-1`}
            disabled={busy}
            onClick={() => void perform(() => change({ action: "unmark_banned", id: profile.id }))}
          >
            解除封禁标记
          </button>
        )}
        {!profile.archived ? (
          <button
            type="button"
            className={`${BTN_QUIET} border-0 bg-transparent rounded-[var(--tone-radius-xs)] px-1.5 py-0.5 min-h-[22px] text-xs text-[var(--tone-ink-muted)] gap-1`}
            disabled={busy || active > 0}
            onClick={() => void perform(() => change({ action: "archive", id: profile.id }))}
          >
            <Archive size={12} strokeWidth={1.5} />
            归档
          </button>
        ) : (
          <button
            type="button"
            className={`${BTN_QUIET} border-0 bg-transparent rounded-[var(--tone-radius-xs)] px-1.5 py-0.5 min-h-[22px] text-xs text-[var(--tone-ink-muted)] gap-1`}
            disabled={busy}
            onClick={() => void perform(() => change({ action: "restore", id: profile.id }))}
          >
            <ArchiveRestore size={12} strokeWidth={1.5} />
            恢复
          </button>
        )}
        {(profile.archived || profile.banned) && active === 0 && (
          <button
            type="button"
            className={`${BTN_QUIET_DANGER} border-0 bg-transparent rounded-[var(--tone-radius-xs)] px-1.5 py-0.5 min-h-[22px] text-xs gap-1`}
            disabled={busy}
            onClick={async () => {
              if (
                await onConfirm({
                  title: `永久移除账号「${displayName}」？`,
                  body: "永久删除账号记录及本地登录目录，不可撤销。",
                  confirm: "永久移除",
                  danger: true,
                })
              ) {
                await perform(() => change({ action: "remove", id: profile.id }));
              }
            }}
          >
            <Trash2 size={12} strokeWidth={1.5} aria-hidden="true" />
            移除
          </button>
        )}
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
        <div className="claude-exit-binding inline-flex items-center gap-1 h-[22px] pr-1 pl-2 border border-[var(--tone-border)] rounded-[var(--tone-radius-xs)] bg-[var(--tone-bg-surface)] min-w-0 max-w-full [&_.inline-select-trigger]:w-auto [&_.inline-select-trigger]:min-w-[6.5em] [&_.inline-select-trigger]:max-w-[14em] [&_.inline-select-trigger]:h-5 [&_.inline-select-trigger]:min-h-5 [&_.inline-select-trigger]:border-0 [&_.inline-select-trigger]:rounded-[var(--tone-radius-xs)] [&_.inline-select-trigger]:px-1 [&_.inline-select-trigger]:py-0 [&_.inline-select-trigger]:bg-transparent [&_.inline-select-trigger]:text-xs [&_.inline-select-trigger]:text-[var(--tone-ink)]">
          <span
            className="claude-handoff-tag text-xs text-[var(--tone-ink-muted)] whitespace-nowrap"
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
        <UsageNote profile={profile} state={usage.state} />
      </div>
    </m.article>
  );
}
