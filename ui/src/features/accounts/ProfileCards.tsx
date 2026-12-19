import {
  Archive,
  ArchiveRestore,
  ArrowRightLeft,
  Ban,
  Check,
  CheckCircle2,
  CircleDashed,
  Globe2,
  MoreHorizontal,
  Pencil,
  Plus,
  RefreshCw,
  TerminalSquare,
  Trash2,
} from "lucide-react";
import { memo, useEffect, useRef, useState } from "react";
import crabIcon from "../../claude-account-crab.svg";
import {
  ToneAlert,
  ToneBadge,
  ToneButton,
  ToneDropdownMenu,
  type ToneDropdownMenuItem,
  ToneInput,
  ToneSwitch,
} from "../../components/tone";
import { AnimatePresence, MOTION_EASE, m } from "../../motion";
import { isImeComposing } from "../../panel-helpers";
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
export const DetectedProfile = memo(function DetectedProfile({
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
      className="claude-profile claude-detected tone-card mb-2.5 rounded-[var(--tone-radius-xl)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)]/55 px-[9px] pt-2 pb-1.5 @[391px]:px-4 @[391px]:pt-3.5 @[391px]:pb-3"
      aria-label={profile.email}
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.18, ease: MOTION_EASE }}
    >
      <div className="claude-profile-heading grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-1.5 @[391px]:gap-x-2.5">
        <span
          className="claude-profile-avatar grid h-[26px] w-[26px] place-items-center rounded-[var(--tone-radius-sm)] bg-[var(--tone-accent-soft)] @[391px]:h-[30px] @[391px]:w-[30px]"
          aria-hidden="true"
        >
          <img src={crabIcon} alt="" className="h-auto w-5" />
        </span>
        <div className="claude-profile-identity min-w-0">
          <div className="claude-profile-name flex min-w-0 items-center gap-[5px]">
            <h4
              className="m-0 min-w-0 overflow-hidden text-sm font-medium tracking-normal text-ellipsis whitespace-nowrap text-[var(--tone-ink)]"
              title={profile.email}
            >
              {profile.email}
            </h4>
            {profile.plan && (
              <ToneBadge
                tone="neutral"
                className="claude-profile-plan max-w-[7em] overflow-hidden text-ellipsis"
              >
                {profile.plan}
              </ToneBadge>
            )}
          </div>
          <div className="claude-profile-meta mt-px flex min-w-0 items-center gap-1.5 text-xs text-[var(--tone-ink-muted)]">
            <span className="claude-profile-status inline-flex flex-none items-center gap-1">
              <CircleDashed
                size={12}
                strokeWidth={1.5}
                className="shrink-0 text-[var(--tone-ink-faint)]"
                aria-hidden="true"
              />
              普通终端 · 已发现，未加入
            </span>
            {profile.organization && (
              <span
                className="claude-profile-email overflow-hidden text-ellipsis whitespace-nowrap"
                title={profile.organization}
              >
                {profile.organization}
              </span>
            )}
          </div>
        </div>
      </div>
      <ProfileUsage quota={profile.quota} state={usage.state} />
      <div className="claude-profile-actions mt-2 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1">
        <ToneButton variant="secondary" size="xs" disabled={busy} onClick={join}>
          <Plus size={12} strokeWidth={1.5} aria-hidden="true" />
          加入调度
        </ToneButton>
        <ToneButton
          variant="ghost"
          size="xs"
          disabled={busy || Boolean(usageEnvironment) || usage.state === "checking"}
          onClick={usage.check}
        >
          <RefreshCw size={12} strokeWidth={1.5} aria-hidden="true" />
          检查状态
        </ToneButton>
        <UsageNote profile={profile} state={usage.state} />
      </div>
    </m.article>
  );
});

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
  highRiskAlerts?: readonly {
    code: string;
    severity: string;
    message: string;
    detail?: string;
    account_id?: string;
  }[];
  perform: (operation: () => Promise<unknown>) => Promise<void>;
  change: UseClaudeAccountsResult["load"];
  login: (id?: string) => Promise<unknown>;
  cancelDraft: (profile: ClaudeAccountProfile) => Promise<void>;
  onConfirm: (options: ConfirmDialogOptions) => Promise<ConfirmDialogResult | boolean>;
  onSwitchDone?: (message: string) => void;
}

/** Card for a managed Claude account profile with progressive disclosure overflow actions and quota telemetry. */
export const ProfileCard = memo(function ProfileCard({
  profile,
  environment,
  usageEnvironment,
  busy,
  active,
  exitNodes = [],
  activeExitNode = "",
  activeBrowserAccount = "",
  highRiskAlerts = [],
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
  const [menuOpen, setMenuOpen] = useState(false);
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
  const boundDisplayName = matchedNode?.name || boundRaw;
  const canCancelDraft =
    !fromTerminal &&
    !profile.email &&
    !active &&
    ["pending", "signed_out", "duplicate"].includes(profile.status);
  const canRemove = (profile.archived || profile.banned) && active === 0;
  const canAtomicSwitch = !profile.banned && !profile.archived && profile.status === "ready";
  const needsLoginAction =
    !fromTerminal && !profile.banned && !profile.archived && !canAtomicSwitch;

  const menuItems: ToneDropdownMenuItem[] = [
    {
      id: "check-usage",
      label: "检查状态",
      icon: <RefreshCw size={13} strokeWidth={1.5} aria-hidden="true" />,
      disabled: busy || Boolean(usageEnvironment) || usage.state === "checking",
      onSelect: () => {
        void usage.check();
      },
    },
    {
      id: "rename",
      label: "修改备注",
      icon: <Pencil size={13} strokeWidth={1.5} aria-hidden="true" />,
      disabled: busy,
      onSelect: () => {
        setLabel(profile.label === profile.email ? "" : profile.label || "");
        setRenaming(true);
      },
    },
    ...(!fromTerminal
      ? [
          {
            id: "relogin",
            label: profile.status === "ready" ? "重新登录" : "前往工作区登录",
            icon: <TerminalSquare size={13} strokeWidth={1.5} aria-hidden="true" />,
            disabled: busy || Boolean(environment) || active > 0,
            onSelect: () => {
              void perform(() => login(profile.id));
            },
          },
        ]
      : []),
    {
      id: "exit-node",
      label: boundDisplayName ? `绑定出口 · ${boundDisplayName}` : "绑定出口节点",
      icon: <Globe2 size={13} strokeWidth={1.5} aria-hidden="true" />,
      disabled: busy,
      children: [
        {
          type: "radio-group",
          id: "exit-node-group",
          label: `${displayName} 的绑定出口节点`,
          value: boundValue,
          disabled: busy,
          onValueChange: (bound_exit_node) => {
            void perform(() => change({ action: "update", id: profile.id, bound_exit_node }));
          },
          options: [
            { value: "", label: "未绑定（跟随当前出口）" },
            ...exitNodes.map((node) => ({ value: node.id, label: node.name })),
            ...(boundMissing ? [{ value: boundRaw, label: `${boundRaw}（未找到）` }] : []),
          ],
        },
      ],
    },
    { type: "separator", id: "sep-lifecycle" },
    !profile.archived
      ? {
          id: "archive",
          label: "归档",
          icon: <Archive size={13} strokeWidth={1.5} aria-hidden="true" />,
          disabled: busy || active > 0,
          onSelect: () => {
            void perform(() => change({ action: "archive", id: profile.id }));
          },
        }
      : {
          id: "restore",
          label: "恢复",
          icon: <ArchiveRestore size={13} strokeWidth={1.5} aria-hidden="true" />,
          disabled: busy,
          onSelect: () => {
            void perform(() => change({ action: "restore", id: profile.id }));
          },
        },
    !profile.banned
      ? {
          id: "mark-banned",
          label: "标记封禁",
          icon: <Ban size={13} strokeWidth={1.5} aria-hidden="true" />,
          destructive: true,
          disabled: busy,
          onSelect: () => {
            void (async () => {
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
            })();
          },
        }
      : {
          id: "unmark-banned",
          label: "解除封禁标记",
          icon: <Check size={13} strokeWidth={1.5} aria-hidden="true" />,
          disabled: busy,
          onSelect: () => {
            void perform(() => change({ action: "unmark_banned", id: profile.id }));
          },
        },
    ...(canCancelDraft
      ? [
          {
            id: "cancel-draft",
            label: "撤销添加",
            destructive: true,
            disabled: busy,
            onSelect: () => {
              void perform(() => cancelDraft(profile));
            },
          },
        ]
      : []),
    ...(canRemove
      ? [
          {
            id: "remove",
            label: "移除",
            icon: <Trash2 size={13} strokeWidth={1.5} aria-hidden="true" />,
            destructive: true,
            disabled: busy,
            onSelect: () => {
              void (async () => {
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
              })();
            },
          },
        ]
      : []),
  ];

  return (
    <m.article
      className="group claude-profile tone-card tone-hover-card mb-2.5 rounded-[var(--tone-radius-xl)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-[9px] pt-2 pb-1.5 transition-[border-color] duration-[var(--tone-dur-micro)] @[391px]:px-4 @[391px]:pt-3.5 @[391px]:pb-3"
      aria-label={displayName}
      data-enabled={profile.enabled}
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.18, ease: MOTION_EASE }}
    >
      <div className="claude-profile-heading grid grid-cols-[24px_minmax(0,1fr)_auto] items-center gap-x-1.5 gap-y-0.5 @[301px]:grid-cols-[auto_minmax(0,1fr)_auto] @[301px]:gap-y-0 @[391px]:gap-x-2.5">
        <span
          className={`claude-profile-avatar ${
            renaming ? "hidden @[391px]:grid" : "grid"
          } h-[26px] w-[26px] place-items-center rounded-[var(--tone-radius-sm)] @[391px]:h-[30px] @[391px]:w-[30px] ${
            profile.enabled ? "bg-[var(--tone-accent-soft)]" : "bg-[var(--tone-bg-subtle)]"
          }`}
          aria-hidden="true"
        >
          <img
            src={crabIcon}
            alt=""
            className={`h-auto w-5 transition-transform duration-150 ${
              profile.enabled ? "" : "saturate-[0.45]"
            }`}
          />
        </span>
        <div className="claude-profile-identity contents min-w-0 @[301px]:block">
          <AnimatePresence mode="wait" initial={false}>
            {renaming ? (
              <m.form
                key="rename"
                initial={{ opacity: 0, y: -3 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: 3 }}
                transition={{ duration: 0.14, ease: MOTION_EASE }}
                className="claude-profile-rename col-span-full flex min-w-0 items-center gap-1.5 @[301px]:col-span-1"
                onSubmit={(e) => {
                  e.preventDefault();
                  void perform(async () => {
                    await change({ action: "update", id: profile.id, label: savedLabel });
                    setRenaming(false);
                  });
                }}
              >
                <ToneInput
                  ref={renameInputRef}
                  size="sm"
                  aria-label="账号备注"
                  wrapperClassName="min-w-0 flex-1"
                  className="h-6 min-h-6 px-2 text-xs"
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
                <ToneButton
                  type="submit"
                  variant="secondary"
                  size="xs"
                  disabled={busy || !savedLabel}
                  aria-label="保存备注"
                >
                  <Check size={13} strokeWidth={1.5} aria-hidden="true" />
                </ToneButton>
                <ToneButton
                  variant="ghost"
                  size="xs"
                  disabled={busy}
                  onClick={() => setRenaming(false)}
                >
                  取消
                </ToneButton>
              </m.form>
            ) : (
              <m.div
                key="name"
                initial={{ opacity: 0, y: 3 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -3 }}
                transition={{ duration: 0.14, ease: MOTION_EASE }}
                className="claude-profile-name col-[2/-1] row-start-1 flex min-w-0 items-center gap-1 @[301px]:col-auto @[301px]:row-auto @[301px]:gap-[5px]"
              >
                <h4
                  className="m-0 min-w-0 overflow-hidden text-sm font-medium tracking-normal text-ellipsis whitespace-nowrap text-[var(--tone-ink)]"
                  title={displayName}
                >
                  {displayName}
                </h4>
                {profile.plan && (
                  <ToneBadge
                    tone="neutral"
                    className="claude-profile-plan max-w-[7em] overflow-hidden text-ellipsis"
                  >
                    {profile.plan}
                  </ToneBadge>
                )}
                {profile.banned && <ToneBadge tone="destructive">已封禁</ToneBadge>}
                {profile.archived && <ToneBadge tone="neutral">已归档</ToneBadge>}
                {!profile.banned &&
                  !profile.archived &&
                  activeBrowserAccount &&
                  (browserAccountKey === activeBrowserAccount ||
                    (fromTerminal && activeBrowserAccount === "default")) && (
                    <ToneBadge tone="success">当前浏览器</ToneBadge>
                  )}
              </m.div>
            )}
          </AnimatePresence>
          <div className="claude-profile-meta mt-px contents min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-[var(--tone-ink-muted)] @[301px]:flex">
            <span
              className="claude-profile-status col-[1/3] row-start-2 inline-flex flex-none items-center gap-1 @[301px]:col-auto @[301px]:row-auto"
              data-ready={profile.status === "ready"}
            >
              {profile.status === "ready" ? (
                <CheckCircle2
                  size={12}
                  strokeWidth={1.5}
                  className="shrink-0 text-[var(--tone-success)]"
                  aria-hidden="true"
                />
              ) : (
                <CircleDashed
                  size={12}
                  strokeWidth={1.5}
                  className="shrink-0 text-[var(--tone-ink-faint)]"
                  aria-hidden="true"
                />
              )}
              {STATUS_LABELS[profile.status] || "状态未知"}
            </span>
            {profile.email && (
              <span
                className="claude-profile-email col-span-full row-start-3 overflow-hidden text-ellipsis whitespace-nowrap @[301px]:col-auto @[301px]:row-auto"
                title={[profile.email, profile.organization].filter(Boolean).join(" · ")}
              >
                {[profile.email !== displayName && profile.email, profile.organization]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            )}
            {fromTerminal && (
              <span className="claude-profile-source whitespace-nowrap text-[var(--tone-ink-muted)]">
                · 普通终端账号
              </span>
            )}
            {boundDisplayName && (
              <span
                className="claude-profile-exit truncate whitespace-nowrap text-[var(--tone-ink-muted)]"
                title={`绑定出口：${boundDisplayName}`}
              >
                · 出口 {boundDisplayName}
              </span>
            )}
            {active > 0 && (
              <span className="claude-profile-active tone-tabular font-sans text-xs whitespace-nowrap text-[var(--tone-ink-muted)] tabular-nums">
                {active} 个终端运行中
              </span>
            )}
          </div>
        </div>
        <div className="col-start-3 row-start-2 flex shrink-0 items-center gap-1.5 @[301px]:col-auto @[301px]:row-auto">
          <div className="check-line claude-participation inline-flex min-h-6 items-center gap-1.5 text-xs text-[var(--tone-ink-muted)]">
            <ToneSwitch
              ariaLabel="参与自动分配"
              checked={profile.enabled}
              disabled={busy}
              onCheckedChange={(enabled) => {
                void perform(() => change({ action: "update", id: profile.id, enabled }));
              }}
            />
            <span>{profile.enabled ? "参与分配" : "已暂停"}</span>
          </div>
          <ToneDropdownMenu
            items={menuItems}
            align="end"
            side="bottom"
            mobileSheet={false}
            locale="zh"
            open={menuOpen}
            onOpenChange={setMenuOpen}
            trigger={
              <ToneButton
                variant="ghost"
                size="icon-sm"
                disabled={busy}
                aria-label={`更多操作 ${displayName}`}
                title="更多操作"
                className={
                  menuOpen
                    ? "bg-[var(--tone-bg-hover)] text-[var(--tone-ink)]"
                    : "text-[var(--tone-ink-faint)] transition-colors duration-[var(--tone-dur-instant)] group-hover:text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)] focus-visible:text-[var(--tone-ink)]"
                }
              >
                <MoreHorizontal size={14} strokeWidth={1.5} aria-hidden="true" />
              </ToneButton>
            }
          />
        </div>
      </div>
      <ProfileUsage quota={profile.quota} state={usage.state} />
      {boundMismatch && (
        <ToneAlert
          tone="warning"
          className="claude-exit-mismatch my-1.5 mb-0.5 px-2.5 py-1.5 text-xs"
        >
          {boundMissing
            ? `未找到绑定节点「${boundRaw}」`
            : `绑定节点「${matchedNode?.name || boundRaw}」与当前「${activeNode?.name || activeExitNode}」不一致`}
        </ToneAlert>
      )}
      <div className="claude-profile-actions mt-2 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        {canAtomicSwitch && (
          <ToneButton
            variant="secondary"
            size="xs"
            loading={switching}
            disabled={busy || Boolean(environment)}
            onClick={() =>
              void perform(async () => {
                if (boundMismatch || highRiskAlerts.length > 0) {
                  const reason =
                    highRiskAlerts[0]?.message ||
                    (boundMissing
                      ? `未找到绑定节点「${boundRaw}」，切号可能沿用当前出口`
                      : `绑定节点「${matchedNode?.name || boundRaw}」与当前出口「${activeNode?.name || activeExitNode}」不一致`);
                  const confirmed = await onConfirm({
                    title: `确认切换至「${displayName}」？`,
                    body: reason,
                    confirm: "继续切换",
                    danger: highRiskAlerts.length > 0,
                  });
                  if (confirmed !== true) return;
                }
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
            {!switching && <ArrowRightLeft size={12} strokeWidth={1.5} aria-hidden="true" />}
            {switching ? "切换中…" : "一键切号"}
          </ToneButton>
        )}
        {needsLoginAction && (
          <ToneButton
            variant="secondary"
            size="xs"
            disabled={busy || Boolean(environment) || active > 0}
            onClick={() => perform(() => login(profile.id))}
          >
            <TerminalSquare size={12} strokeWidth={1.5} aria-hidden="true" />
            前往工作区登录
          </ToneButton>
        )}
        <UsageNote profile={profile} state={usage.state} />
      </div>
    </m.article>
  );
});
