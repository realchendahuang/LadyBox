import { ArrowRightLeft, LoaderCircle, RefreshCw, Send } from "lucide-react";
import { memo } from "react";
import type { ClaudeAccountProfile } from "../../claude-accounts";
import {
  ToneAlert,
  ToneButton,
  ToneCopyButton,
  ToneDialog,
  ToneTextarea,
} from "../../components/tone";
import type { ClaudeProviderRecord, ProviderActiveMode } from "../providers/types";
import { type IdeHandoffResponse, summarizeAccountQuota } from "./useIdeWorkspace";

export interface IdeHandoffPopoverProps {
  open: boolean;
  loading?: boolean;
  error?: string;
  handoff: IdeHandoffResponse | null;
  accounts?: readonly ClaudeAccountProfile[];
  providers?: readonly ClaudeProviderRecord[];
  activeMode?: ProviderActiveMode;
  activeAccountId?: string;
  activeProviderId?: string;
  switchingTarget?: boolean;
  onRefresh: () => void;
  onCopy: (summary: string) => void;
  onInjectCurrent: (summary: string) => void;
  onSwitchAndHandoff?: (
    target: { kind: "account"; id: string } | { kind: "provider"; id: string },
    summary: string,
  ) => void;
  onClose: () => void;
}

function accountSwitchId(acc: ClaudeAccountProfile): string {
  return acc.source === "default" ? "default" : acc.id;
}

function accountGuestKey(acc: ClaudeAccountProfile): string {
  return acc.source === "default" ? "default" : acc.profile_id || acc.id;
}

export const IdeHandoffPopover = memo(function IdeHandoffPopover({
  open,
  loading = false,
  error = "",
  handoff,
  accounts = [],
  providers = [],
  activeMode = "subscription",
  activeAccountId = "default",
  activeProviderId = "",
  switchingTarget = false,
  onRefresh,
  onCopy,
  onInjectCurrent,
  onSwitchAndHandoff,
  onClose,
}: IdeHandoffPopoverProps) {
  const alternateAccounts = accounts.filter(
    (acc) =>
      acc.enabled &&
      acc.status !== "signed_out" &&
      !(activeMode !== "provider" && accountGuestKey(acc) === activeAccountId),
  );
  const alternateProviders = providers.filter(
    (prov) => !(activeMode === "provider" && prov.id === activeProviderId),
  );
  const hasQuickTargets =
    Boolean(onSwitchAndHandoff) && (alternateAccounts.length > 0 || alternateProviders.length > 0);

  const metaParts = handoff
    ? [
        handoff.project_name,
        handoff.branch,
        handoff.changed_files.length > 0 ? `${handoff.changed_files.length} 个改动` : "",
      ].filter(Boolean)
    : [];

  return (
    <ToneDialog
      open={open}
      onClose={onClose}
      title="上下文接力"
      maxWidth="lg"
      locale="zh"
      footer={
        handoff && !loading && !error ? (
          <>
            <ToneCopyButton
              value={handoff.summary}
              label="复制摘要"
              copiedLabel="已复制"
              variant="ghost"
              size="sm"
              locale="zh"
              onCopy={onCopy}
            />
            <ToneButton
              variant="primary"
              size="sm"
              loading={switchingTarget}
              onClick={() => onInjectCurrent(handoff.summary)}
            >
              <Send size={13} strokeWidth={1.5} aria-hidden="true" />
              <span>注入当前对话</span>
            </ToneButton>
          </>
        ) : undefined
      }
    >
      <div className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <ArrowRightLeft
              size={14}
              strokeWidth={1.5}
              className="shrink-0 text-[var(--tone-accent)]"
              aria-hidden="true"
            />
            {metaParts.length > 0 && (
              <span className="truncate font-mono text-xs text-[var(--tone-ink-muted)]">
                {metaParts.join(" · ")}
              </span>
            )}
          </div>
          <ToneButton
            variant="ghost"
            size="icon-sm"
            className="h-6 w-6 shrink-0 text-[var(--tone-ink-muted)]"
            onClick={onRefresh}
            disabled={loading}
            aria-label="重新生成接力摘要"
            title="重新生成"
          >
            <RefreshCw
              size={12.5}
              strokeWidth={1.5}
              className={loading ? "spin" : ""}
              aria-hidden="true"
            />
          </ToneButton>
        </div>

        {loading ? (
          <div
            className="flex items-center justify-center gap-2 py-10 text-xs text-[var(--tone-ink-muted)]"
            role="status"
          >
            <LoaderCircle size={15} strokeWidth={1.5} className="spin" aria-hidden="true" />
            <span>正在提炼会话上下文…</span>
          </div>
        ) : error ? (
          <ToneAlert
            tone="destructive"
            action={
              <ToneButton variant="ghost" size="xs" onClick={onRefresh}>
                重试
              </ToneButton>
            }
          >
            <span className="break-words">{error}</span>
          </ToneAlert>
        ) : handoff ? (
          <>
            <ToneTextarea
              readOnly
              aria-label="上下文接力摘要"
              value={handoff.summary}
              onFocus={(event) => event.currentTarget.select()}
              style={{ fontFamily: "var(--tone-font-mono)" }}
              className="tone-scrollbar h-[184px] text-xs"
            />

            {hasQuickTargets && onSwitchAndHandoff && (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="shrink-0 text-xs text-[var(--tone-ink-muted)]">切换并接力：</span>
                {alternateAccounts.slice(0, 3).map((acc) => {
                  const quota = summarizeAccountQuota(acc);
                  return (
                    <ToneButton
                      key={acc.id}
                      variant="ghost"
                      size="xs"
                      disabled={switchingTarget}
                      className="tone-tabular h-6 bg-[var(--tone-bg-subtle)] px-2 font-sans text-xs tabular-nums hover:enabled:bg-[var(--tone-bg-hover)]"
                      onClick={() =>
                        onSwitchAndHandoff(
                          { kind: "account", id: accountSwitchId(acc) },
                          handoff.summary,
                        )
                      }
                    >
                      <span className="max-w-[120px] truncate">
                        {acc.label || acc.email || "默认账号"}
                      </span>
                      {quota.fiveHourRemain !== null && (
                        <span className="text-[var(--tone-ink-muted)]">
                          5h {quota.fiveHourRemain}%
                        </span>
                      )}
                    </ToneButton>
                  );
                })}
                {alternateProviders.slice(0, 2).map((prov) => (
                  <ToneButton
                    key={prov.id}
                    variant="ghost"
                    size="xs"
                    disabled={switchingTarget}
                    className="h-6 bg-[var(--tone-bg-subtle)] px-2 text-xs hover:enabled:bg-[var(--tone-bg-hover)]"
                    onClick={() =>
                      onSwitchAndHandoff({ kind: "provider", id: prov.id }, handoff.summary)
                    }
                  >
                    <span className="max-w-[120px] truncate">{prov.name}</span>
                  </ToneButton>
                ))}
              </div>
            )}
          </>
        ) : null}
      </div>
    </ToneDialog>
  );
});
