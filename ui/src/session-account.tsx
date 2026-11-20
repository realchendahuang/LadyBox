import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { queryKeys } from "./api/query-client";
import { InlineSelect } from "./inline-select";
import { BTN_PRIMARY, BTN_QUIET, ERROR_BANNER, useActiveQueryClient } from "./panel-helpers";

const FAILURE_MESSAGES: Record<string, string> = {
  rate_limit: "请求受限流，请选择等待或切换接续",
  authentication_failed: "账号登录失效，请重新登录",
  account_on_hold: "账号受限，自动接续已停止",
  overloaded: "服务暂时过载，保留原账号",
  server_error: "服务暂时异常，保留原账号",
};

export interface SessionAccountSwitchState {
  id: string;
  phase: string;
  target_label?: string;
  error?: string;
  warning?: string;
}

export interface SessionAccountSession {
  account_id?: string;
  account_label?: string;
  account_failure?: string;
  account_switch?: SessionAccountSwitchState;
  desktop_terminal_id?: string;
}

export interface SessionAccountCandidate {
  id: string;
  label: string;
  same_exit_risk?: boolean;
}

export interface SessionAccountView {
  supported?: boolean;
  session: SessionAccountSession;
  candidates: SessionAccountCandidate[];
  switch_policy: string;
  source_id?: string;
  exit_warning?: string;
}

export type SessionAccountRequestFn = (
  path: string,
  options: { body: Record<string, unknown> },
) => Promise<SessionAccountView>;

export interface SessionAccountProps {
  id: string;
  request: SessionAccountRequestFn;
  onChanged?: (session: SessionAccountSession) => void;
  compact?: boolean;
}

interface PendingSwitchBody extends Record<string, unknown> {
  action: "switch";
  target: string;
  request_id: string;
  source_id?: string;
  confirm: true;
  continue: boolean;
  acknowledge_same_exit: boolean;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Desktop and mobile use the same session operation and durable request ID.
/** Inline switcher for inspecting, configuring handoff policy, and switching a CLI session's Claude account. */
export function SessionAccount({ id, request, onChanged, compact = false }: SessionAccountProps) {
  const activeQueryClient = useActiveQueryClient();
  const [open, setOpen] = useState(false);
  const [actionError, setActionError] = useState("");
  const [target, setTarget] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [continueTask, setContinueTask] = useState(false);
  const [ackSameExit, setAckSameExit] = useState(false);

  const pending = useRef<PendingSwitchBody | null>(null);
  const current = useRef({ request, onChanged });
  current.current = { request, onChanged };
  const terminalID = useRef<string | undefined>(undefined);
  const path = `/sessions/${id}/account`;
  const queryKey = [...queryKeys.cliSessions.all(), "account", id] as const;

  const inspectQuery = useQuery<SessionAccountView>(
    {
      queryKey,
      queryFn: () => current.current.request(path, { body: { action: "inspect" } }),
      refetchInterval: open ? 2000 : 10000,
    },
    activeQueryClient,
  );

  useEffect(() => {
    const result = inspectQuery.data;
    if (!result) return;
    setTarget((previous) => {
      const nextTarget = result.candidates.some((a) => a.id === previous)
        ? previous
        : result.candidates[0]?.id || "";
      if (nextTarget !== previous) setAckSameExit(false);
      return nextTarget;
    });
    const next = result.session?.desktop_terminal_id;
    if (terminalID.current && next && next !== terminalID.current) {
      current.current.onChanged?.(result.session);
    }
    terminalID.current = next;
  }, [inspectQuery.data]);

  const changeMutation = useMutation<SessionAccountView, Error, Record<string, unknown>>(
    {
      mutationFn: (body) => current.current.request(path, { body }),
      onMutate: () => setActionError(""),
      onSuccess: (result, body) => {
        activeQueryClient.setQueryData(queryKey, result);
        current.current.onChanged?.(result.session);
        if (body.action === "switch") {
          pending.current = null;
          setConfirmed(false);
          setAckSameExit(false);
        }
      },
      onError: (failure) => setActionError(getErrorMessage(failure)),
    },
    activeQueryClient,
  );

  const change = (body: Record<string, unknown>) => {
    if (changeMutation.isPending) return;
    changeMutation.mutate(body);
  };

  const view = inspectQuery.data;
  if (!view?.supported) return null;

  const busy = changeMutation.isPending;
  const error =
    actionError || (open && inspectQuery.error ? getErrorMessage(inspectQuery.error) : "");
  const session = view.session;
  const sw = session.account_switch;
  const switching = Boolean(sw && sw.phase !== "completed");
  const selectedCandidate = view.candidates.find((a) => a.id === target);
  const sameExitRisk = Boolean(selectedCandidate?.same_exit_risk);

  return (
    <section
      className={`session-account min-w-0 text-sm${
        compact ? " session-account--compact px-2.5 py-1 flex-none max-h-[65%] overflow-y-auto" : ""
      }`}
      aria-label="会话账号"
    >
      <button
        type="button"
        className={`${BTN_QUIET} min-h-6 px-2.5 py-0.5 text-xs`}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        {session.account_label || "Claude 账号"} ·{" "}
        {session.account_failure ? "需要处理" : switching ? "正在交接" : "会话绑定"}
      </button>
      {open && (
        <div className="session-account-options grid gap-2 mt-1.5 px-3.5 py-3 border border-ds-card-border rounded-md bg-paper shadow-popover">
          <div className="session-account-head flex items-center justify-between flex-wrap gap-1.5 text-xs text-muted">
            <span>
              当前绑定：
              <strong className="text-strong font-semibold">
                {session.account_label || session.account_id}
              </strong>
            </span>
            {sw && (
              <span
                role="status"
                className="session-account-badge px-1.5 py-px rounded-pill bg-chrome text-ink text-2xs"
              >
                {sw.phase === "completed" ? "已接续至 " : "交接至 "}
                {sw.target_label}
                {sw.error && ` · ${sw.error}`}
              </span>
            )}
          </div>
          {session.account_failure && (
            <p
              role="status"
              className="session-account-alert m-0 text-strong font-medium text-xs leading-[1.45] break-words"
            >
              {FAILURE_MESSAGES[session.account_failure] || "本轮发生错误，原会话已保留"}
            </p>
          )}
          {sw?.warning && (
            <p
              role="status"
              className="session-account-warning m-0 px-2 py-1.5 rounded-xs border border-[color-mix(in_srgb,var(--warning)_35%,var(--line))] bg-[color-mix(in_srgb,var(--warning)_8%,var(--paper))] text-strong text-xs leading-[1.45]"
            >
              {sw.warning}
            </p>
          )}
          {!sw?.warning && view.exit_warning && (
            <p
              role="status"
              className="session-account-warning m-0 px-2 py-1.5 rounded-xs border border-[color-mix(in_srgb,var(--warning)_35%,var(--line))] bg-[color-mix(in_srgb,var(--warning)_8%,var(--paper))] text-strong text-xs leading-[1.45]"
            >
              {view.exit_warning}
            </p>
          )}
          <div className="session-account-grid grid grid-cols-1 min-[481px]:grid-cols-2 gap-2">
            <div className="grid gap-1 text-xs text-muted">
              <span>此会话切换授权</span>
              <InlineSelect
                aria-label="此会话切换授权"
                disabled={busy || switching}
                value={view.switch_policy}
                onValueChange={(policy) => change({ action: "policy", policy })}
              >
                <option value="ask">每次询问</option>
                <option value="allow">额度耗尽后自动接续</option>
                <option value="wait">始终等待原账号</option>
              </InlineSelect>
            </div>
            {!switching && (
              <div className="grid gap-1 text-xs text-muted">
                <span>接续账号</span>
                <InlineSelect
                  aria-label="接续账号"
                  value={target}
                  disabled={busy || !view.candidates.length}
                  onValueChange={(value) => {
                    setTarget(value);
                    setConfirmed(false);
                    setAckSameExit(false);
                    pending.current = null;
                  }}
                >
                  {view.candidates.length ? (
                    view.candidates.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.label}
                      </option>
                    ))
                  ) : (
                    <option value="">无可用账号</option>
                  )}
                </InlineSelect>
              </div>
            )}
          </div>
          {!switching && sameExitRisk && (
            <p
              role="alert"
              className="session-account-warning m-0 px-2 py-1.5 rounded-xs border border-[color-mix(in_srgb,var(--warning)_35%,var(--line))] bg-[color-mix(in_srgb,var(--warning)_8%,var(--paper))] text-strong text-xs leading-[1.45]"
            >
              所选接续账号与当前会话可能共用同一出口
              IP，继续切换存在跨账号连坐风险，请先切换独立出口节点或确认风险。
            </p>
          )}
          {!switching && (
            <>
              <label className="check-line flex items-start gap-1.5 text-xs text-ink">
                <input
                  type="checkbox"
                  className="flex-none mt-0.5 accent-accent"
                  checked={confirmed}
                  onChange={(e) => setConfirmed(e.target.checked)}
                />
                允许将此会话历史交给所选账号
              </label>
              {sameExitRisk && (
                <label className="check-line flex items-start gap-1.5 text-xs text-ink">
                  <input
                    type="checkbox"
                    className="flex-none mt-0.5 accent-accent"
                    checked={ackSameExit}
                    onChange={(e) => {
                      setAckSameExit(e.target.checked);
                      pending.current = null;
                    }}
                  />
                  我已了解同一出口 IP 接续风险并确认继续
                </label>
              )}
              <label className="check-line flex items-start gap-1.5 text-xs text-ink">
                <input
                  type="checkbox"
                  className="flex-none mt-0.5 accent-accent"
                  checked={continueTask}
                  onChange={(e) => {
                    setContinueTask(e.target.checked);
                    pending.current = null;
                  }}
                />
                恢复后继续未完成的任务
              </label>
              <div className="session-account-actions flex justify-end">
                <button
                  type="button"
                  className={`${BTN_PRIMARY} min-h-[26px] px-2.5 py-[3px] text-xs`}
                  disabled={busy || !target || !confirmed || (sameExitRisk && !ackSameExit)}
                  onClick={() => {
                    pending.current ||= {
                      action: "switch",
                      target,
                      request_id: crypto.randomUUID(),
                      source_id: view.source_id,
                      confirm: true,
                      continue: continueTask,
                      acknowledge_same_exit: sameExitRisk && ackSameExit,
                    };
                    change(pending.current);
                  }}
                >
                  {busy ? "正在交接…" : "切换并恢复历史"}
                </button>
              </div>
            </>
          )}
          {switching && sw && sw.phase !== "starting" && (
            <button
              type="button"
              className={BTN_QUIET}
              disabled={busy}
              onClick={() =>
                change({
                  action: "switch",
                  request_id: sw.id,
                  source_id: view.source_id,
                  target,
                  confirm: true,
                  acknowledge_same_exit: Boolean(sw.warning) || (sameExitRisk && ackSameExit),
                })
              }
            >
              重试账号交接
            </button>
          )}
          {switching && sw?.phase === "preparing" && (
            <button
              type="button"
              className={BTN_QUIET}
              disabled={busy}
              onClick={() => change({ action: "cancel", request_id: sw.id })}
            >
              取消交接，保留原账号
            </button>
          )}
          {switching && sw?.phase === "starting" && (
            <p className="session-account-hint m-0 text-xs text-muted">正在切换账号…</p>
          )}
          {error && (
            <p role="alert" className={`account-error ${ERROR_BANNER} mt-0`}>
              {error}
            </p>
          )}
        </div>
      )}
    </section>
  );
}
