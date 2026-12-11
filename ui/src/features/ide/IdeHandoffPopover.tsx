import { ArrowRightLeft, Check, Copy, LoaderCircle, RefreshCw, Send, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ClaudeAccountProfile } from "../../claude-accounts";
import { ToneGlassBar, TonePortal } from "../../components/tone";
import { BTN_ICON, BTN_SM_BASE, BTN_SM_PRIMARY } from "../../panel-ui";
import { useNativeOverlayMask } from "../../stores/native-overlay";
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

export function IdeHandoffPopover({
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
  const [copied, setCopied] = useState(false);
  const dialogRef = useRef<HTMLDivElement | null>(null);

  useNativeOverlayMask(open);

  useEffect(() => {
    if (!open) {
      setCopied(false);
      return undefined;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    const onCloseModal = () => {
      if ([...document.querySelectorAll('[role="dialog"]')].at(-1) === dialogRef.current) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("cage-close-modal", onCloseModal);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("cage-close-modal", onCloseModal);
    };
  }, [open, onClose]);

  if (!open) return null;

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

  return (
    <TonePortal>
      <div
        className="tone-modal-scrim fixed inset-0 z-50 flex items-center justify-center bg-black/25 p-4 dark:bg-black/55"
        onPointerDown={(event) => {
          if (event.target === event.currentTarget) onClose();
        }}
      >
        <div
          ref={dialogRef}
          role="dialog"
          aria-modal="true"
          aria-label="上下文接力"
          className="tone-glass-floating flex w-[min(520px,92vw)] flex-col overflow-hidden rounded-xl"
        >
          <ToneGlassBar
            as="div"
            edge="bottom"
            className="flex items-center justify-between gap-2 px-3.5 py-2.5 select-none"
          >
            <div className="flex min-w-0 items-center gap-2">
              <ArrowRightLeft
                size={14}
                strokeWidth={1.5}
                className="shrink-0 text-[var(--tone-accent)]"
                aria-hidden="true"
              />
              <span className="text-sm font-medium text-strong">上下文接力</span>
              {handoff && (
                <span className="tone-tabular truncate font-sans text-xs text-muted tabular-nums">
                  {[
                    handoff.project_name,
                    handoff.branch,
                    handoff.changed_files.length > 0
                      ? `${handoff.changed_files.length} 个改动`
                      : "",
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                className={`${BTN_ICON} h-6 min-h-6 w-6 text-muted`}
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
              </button>
              <button
                type="button"
                className={`${BTN_ICON} h-6 min-h-6 w-6 text-muted`}
                onClick={onClose}
                aria-label="关闭上下文接力"
                title="关闭"
              >
                <X size={13} strokeWidth={1.5} aria-hidden="true" />
              </button>
            </div>
          </ToneGlassBar>

          <div className="flex flex-col gap-3 bg-transparent p-3.5">
            {loading ? (
              <div
                className="flex items-center justify-center gap-2 py-10 text-xs text-muted"
                role="status"
              >
                <LoaderCircle size={15} strokeWidth={1.5} className="spin" aria-hidden="true" />
                <span>正在提炼会话上下文…</span>
              </div>
            ) : error ? (
              <div
                role="alert"
                className="flex items-start justify-between gap-2.5 rounded-lg border border-[var(--tone-danger-border)] bg-[var(--tone-danger-soft)] px-3 py-2.5 text-xs text-[var(--tone-danger-ink)]"
              >
                <span className="min-w-0 flex-1 leading-relaxed break-words">{error}</span>
                <button type="button" className={`${BTN_SM_BASE} shrink-0`} onClick={onRefresh}>
                  重试
                </button>
              </div>
            ) : handoff ? (
              <>
                <textarea
                  readOnly
                  aria-label="上下文接力摘要"
                  value={handoff.summary}
                  onFocus={(event) => event.currentTarget.select()}
                  className="tone-scrollbar h-[184px] w-full resize-none rounded-lg border border-[var(--tone-glass-nested-border)] bg-[var(--tone-glass-nested-bg)] p-2.5 font-mono text-xs leading-relaxed text-ink focus:border-[var(--tone-accent)] focus:outline-none"
                />

                {hasQuickTargets && onSwitchAndHandoff && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="shrink-0 text-xs text-muted">切换并接力：</span>
                    {alternateAccounts.slice(0, 3).map((acc) => {
                      const quota = summarizeAccountQuota(acc);
                      return (
                        <button
                          key={acc.id}
                          type="button"
                          disabled={switchingTarget}
                          className={`${BTN_SM_BASE} tone-tabular h-6 px-2 font-sans text-xs tabular-nums`}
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
                            <span className="text-muted">5h {quota.fiveHourRemain}%</span>
                          )}
                        </button>
                      );
                    })}
                    {alternateProviders.slice(0, 2).map((prov) => (
                      <button
                        key={prov.id}
                        type="button"
                        disabled={switchingTarget}
                        className={`${BTN_SM_BASE} h-6 px-2 text-xs`}
                        onClick={() =>
                          onSwitchAndHandoff({ kind: "provider", id: prov.id }, handoff.summary)
                        }
                      >
                        <span className="max-w-[120px] truncate">{prov.name}</span>
                      </button>
                    ))}
                  </div>
                )}

                <div className="flex items-center justify-end gap-2 pt-1">
                  <button
                    type="button"
                    className={BTN_SM_BASE}
                    onClick={() => {
                      setCopied(true);
                      onCopy(handoff.summary);
                    }}
                  >
                    {copied ? (
                      <Check
                        size={12.5}
                        strokeWidth={1.5}
                        className="text-[var(--tone-success)]"
                        aria-hidden="true"
                      />
                    ) : (
                      <Copy size={12.5} strokeWidth={1.5} aria-hidden="true" />
                    )}
                    <span>{copied ? "已复制" : "复制摘要"}</span>
                  </button>
                  <button
                    type="button"
                    className={BTN_SM_PRIMARY}
                    disabled={switchingTarget}
                    onClick={() => onInjectCurrent(handoff.summary)}
                  >
                    {switchingTarget ? (
                      <LoaderCircle
                        size={12.5}
                        strokeWidth={1.5}
                        className="spin"
                        aria-hidden="true"
                      />
                    ) : (
                      <Send size={12.5} strokeWidth={1.5} aria-hidden="true" />
                    )}
                    <span>注入当前对话</span>
                  </button>
                </div>
              </>
            ) : null}
          </div>
        </div>
      </div>
    </TonePortal>
  );
}
