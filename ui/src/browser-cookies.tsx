import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Cookie, Copy, Eye, EyeOff, RefreshCw, Search, Trash2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api, writeClipboard } from "./api";
import { queryKeys } from "./api/query-client";
import { TONE_ICON_STROKE } from "./components/tone";
import { SettingsSegmented } from "./features/settings/SettingsPrimitives";
import { InlineSelect } from "./inline-select";
import { isImeComposing } from "./panel-helpers";
import { BTN_ICON, BTN_QUIET, BTN_QUIET_DANGER } from "./panel-ui";
import type { WorkspaceTab } from "./stores";

interface CookieRecord {
  key: string;
  name?: string;
  domain: string;
  path: string;
  size: number;
  session?: boolean;
  expires: number;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: string;
  partitionKey?: { topLevelSite?: string };
  partitionKeyOpaque?: boolean;
}

interface CookieListResponse {
  cookies: CookieRecord[];
  total: number;
  page: number;
  hostname?: string;
  incognito?: boolean;
  value?: string;
}

interface CookieMutationVars {
  mode: "details" | "delete" | "clear";
  cookieKey?: string;
}

export interface BrowserCookiesProps {
  /** Optional explicit tab when inspecting site-scoped cookies; omit or pass sessionMode for settings view. */
  tab?: Pick<WorkspaceTab, "id" | "url" | "incognito">;
  /** When set, manages the entire isolated account session ("normal" or "private") cleanly without requiring an open tab URL match. */
  sessionMode?: "normal" | "private";
  hasPrivateSession?: boolean;
  onSessionModeChange?: (mode: "normal" | "private") => void;
  /** Embedded mode integrates directly inside a SettingsGroup card without nested borders or redundant back button. */
  embedded?: boolean;
  onClose?: () => void;
}

function formatCookieBytes(size: number): string {
  if (!Number.isFinite(size) || size < 0) return "0 B";
  if (size < 1024) return `${size} B`;
  return `${(size / 1024).toFixed(1)} KB`;
}

function formatCookieExpiry(cookie: CookieRecord): string {
  if (cookie.session || !Number.isFinite(cookie.expires) || cookie.expires <= 0) {
    return "会话级";
  }
  try {
    return new Date(cookie.expires * 1000).toLocaleString();
  } catch {
    return "长期";
  }
}

export function BrowserCookies({
  tab,
  sessionMode,
  hasPrivateSession = true,
  onSessionModeChange,
  embedded = false,
  onClose,
}: BrowserCookiesProps) {
  const isSessionScoped = sessionMode !== undefined;
  const rawTabUrl = tab?.url || "";
  const isHttp = !isSessionScoped && /^https?:/.test(rawTabUrl);
  const queryClient = useQueryClient();

  const [scope, setScope] = useState<"site" | "all">(isHttp ? "site" : "all");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(0);
  const [revision, setRevision] = useState(0);
  const [revealed, setRevealed] = useState<{ key: string; value: string } | null>(null);
  const [copiedKey, setCopiedKey] = useState("");
  const [mutationError, setMutationError] = useState("");
  const [confirmClear, setConfirmClear] = useState(false);

  const container = useRef<HTMLElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    void sessionMode;
    void tab?.id;
    setPage(0);
    setRevealed(null);
    setConfirmClear(false);
    setMutationError("");
  }, [sessionMode, tab?.id]);

  useEffect(() => {
    if (!copiedKey) return undefined;
    const timer = window.setTimeout(() => setCopiedKey(""), 1500);
    return () => window.clearTimeout(timer);
  }, [copiedKey]);

  useEffect(() => {
    if (embedded || !onCloseRef.current) return undefined;
    const node = container.current;
    if (!node) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        event.stopPropagation();
        onCloseRef.current?.();
      }
    };
    node.addEventListener("keydown", onKeyDown);
    return () => node.removeEventListener("keydown", onKeyDown);
  }, [embedded]);

  const effectiveTargetId = isSessionScoped
    ? sessionMode === "private"
      ? "__session__:private"
      : "__session__:normal"
    : tab?.id || "__session__:normal";
  const effectiveScope: "site" | "all" = isSessionScoped ? "all" : scope;
  // Only transmit tab URL when strictly inspecting a live HTTP(S) site tab; never pass synthetic ladybox://settings URLs.
  const effectiveUrl = effectiveScope === "site" && isHttp ? rawTabUrl : undefined;

  const cookieQueryKey = [
    ...queryKeys.browser.all(),
    "cookies",
    effectiveTargetId,
    effectiveUrl || "",
    effectiveScope,
    query,
    page,
    revision,
  ] as const;

  const {
    data,
    error: queryError,
    isPending: loading,
  } = useQuery({
    queryKey: cookieQueryKey,
    queryFn: async () => {
      setRevealed(null);
      setMutationError("");
      setConfirmClear(false);
      return api<CookieListResponse>("/browser/cookies", {
        id: effectiveTargetId,
        ...(effectiveUrl ? { url: effectiveUrl } : {}),
        mode: "list",
        scope: effectiveScope,
        query,
        page,
      });
    },
    staleTime: 0,
    retry: false,
  });

  const actionMutation = useMutation({
    mutationFn: async ({ mode, cookieKey }: CookieMutationVars) =>
      api<CookieListResponse>("/browser/cookies", {
        id: effectiveTargetId,
        ...(effectiveUrl ? { url: effectiveUrl } : {}),
        mode,
        scope: effectiveScope,
        query,
        page,
        cookieKey,
      }),
    onMutate: () => {
      setMutationError("");
    },
    onSuccess: (result, variables) => {
      if (variables.mode === "details" && variables.cookieKey) {
        setRevealed({ key: variables.cookieKey, value: result.value ?? "" });
      } else {
        queryClient.setQueryData(cookieQueryKey, result);
        setRevealed(null);
        setConfirmClear(false);
      }
    },
    onError: (err) => {
      setMutationError(err instanceof Error ? err.message : String(err));
    },
  });

  const busy = actionMutation.isPending;
  const errorMessage = mutationError || (queryError instanceof Error ? queryError.message : "");
  const totalCount = data?.total ?? 0;
  const cookiesList = data?.cookies ?? [];

  const run = (mode: CookieMutationVars["mode"], cookieKey?: string) => {
    if (busy || loading) return;
    actionMutation.mutate({ mode, cookieKey });
  };

  return (
    <section
      ref={container}
      className={`browser-cookies ${
        embedded
          ? "px-5 py-4 space-y-3"
          : "dh-card tone-card border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] rounded-xl p-4 space-y-3"
      } text-sm`}
      aria-label="Cookie 管理"
    >
      {/* Unified compact toolbar */}
      <div className="cookie-toolbar flex flex-wrap items-center gap-2">
        {isSessionScoped && onSessionModeChange && (
          <SettingsSegmented
            ariaLabel="Cookie 浏览会话"
            value={sessionMode}
            options={[
              { value: "normal", label: "普通会话" },
              { value: "private", label: hasPrivateSession ? "无痕会话" : "无痕（未开启）" },
            ]}
            disabled={busy}
            onChange={(next) => onSessionModeChange(next)}
          />
        )}

        {!isSessionScoped && (
          <InlineSelect
            className="min-w-[116px]"
            aria-label="Cookie 网站范围"
            value={scope}
            disabled={busy}
            onValueChange={(next) => {
              setScope(next === "site" ? "site" : "all");
              setPage(0);
            }}
          >
            <option value="site" disabled={!isHttp}>
              当前网站
            </option>
            <option value="all">所有网站</option>
          </InlineSelect>
        )}

        <label className="flex-1 min-w-[160px] flex items-center gap-2 h-8 px-2.5 rounded-md border border-[var(--tone-glass-nested-border)] bg-[var(--tone-glass-nested-bg)] transition-[border-color,box-shadow] duration-[var(--tone-dur-micro)] hover:border-[var(--tone-border-hover)] focus-within:border-[var(--tone-accent)] focus-within:shadow-[var(--tone-shadow-focus)]">
          <Search
            size={13}
            strokeWidth={TONE_ICON_STROKE}
            className="text-[var(--tone-ink-faint)] shrink-0"
            aria-hidden="true"
          />
          <input
            type="text"
            className="w-full min-w-0 border-0 bg-transparent p-0 text-xs text-[var(--tone-ink)] outline-none placeholder:text-[var(--tone-ink-faint)]"
            aria-label="搜索 Cookie"
            placeholder="搜索域名或 Cookie 名称…"
            maxLength={200}
            value={query}
            disabled={busy}
            onKeyDown={(event) => {
              if (event.key === "Enter" && isImeComposing(event)) {
                event.preventDefault();
              }
            }}
            onChange={(event) => {
              setQuery(event.target.value);
              setPage(0);
            }}
          />
          {query && (
            <button
              type="button"
              aria-label="清空搜索"
              onClick={() => {
                setQuery("");
                setPage(0);
              }}
              className="inline-flex items-center justify-center w-4 h-4 rounded-xs border-0 bg-transparent text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)] cursor-[var(--control-cursor,pointer)]"
            >
              <X size={11} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
            </button>
          )}
        </label>

        <div className="flex items-center gap-1.5 flex-none">
          <button
            type="button"
            className={`${BTN_ICON} tone-glass-lens tone-glass-interactive w-8 h-8 min-h-8 rounded-md`}
            aria-label="刷新 Cookie"
            title="刷新列表"
            disabled={busy || loading}
            onClick={() => setRevision((prev) => prev + 1)}
          >
            <RefreshCw
              size={13.5}
              strokeWidth={TONE_ICON_STROKE}
              className={loading ? "spin" : ""}
              aria-hidden="true"
            />
          </button>

          <button
            type="button"
            className={`${BTN_QUIET_DANGER} h-8 px-3`}
            disabled={busy || loading || !data || totalCount === 0}
            onClick={() => setConfirmClear((prev) => !prev)}
          >
            <Trash2 size={13} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
            <span>清空{effectiveScope === "site" ? "当前网站" : "全部数据"}</span>
          </button>
        </div>
      </div>

      {/* Inline danger confirmation banner */}
      {confirmClear && (
        <div
          className="cookie-confirm flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 rounded-lg border border-[var(--tone-danger-border)] bg-[var(--tone-danger-soft)]"
          role="alert"
        >
          <span className="text-xs text-[var(--tone-danger-ink)] leading-snug">
            确认清空
            {effectiveScope === "site" && data?.hostname
              ? ` ${data.hostname} `
              : sessionMode === "private" || tab?.incognito
                ? "无痕会话的全部"
                : "普通会话的全部"}
            Cookie、本地存储与缓存？相关网站需要重新登录。
          </span>
          <div className="flex items-center gap-1.5 flex-none">
            <button
              type="button"
              className="dh-press inline-flex items-center justify-center h-7 px-3 rounded-md border border-transparent bg-[var(--tone-danger-solid)] text-[var(--tone-ink-on-danger)] text-xs font-medium cursor-[var(--control-cursor,pointer)] hover:enabled:opacity-90 disabled:opacity-45"
              disabled={busy}
              onClick={() => run("clear")}
            >
              {busy ? "正在清空…" : "确认清空"}
            </button>
            <button
              type="button"
              className={`${BTN_QUIET} h-7 px-2.5`}
              disabled={busy}
              onClick={() => setConfirmClear(false)}
            >
              取消
            </button>
          </div>
        </div>
      )}

      {/* Clean inline error state with retry */}
      {errorMessage && (
        <div
          className="cookie-error flex items-center justify-between gap-3 px-3.5 py-2.5 rounded-lg border border-[var(--tone-danger-border)] bg-[var(--tone-danger-soft)] text-xs text-[var(--tone-danger-ink)]"
          role="alert"
        >
          <span className="min-w-0 break-words leading-relaxed">{errorMessage}</span>
          <button
            type="button"
            className={`${BTN_QUIET} h-7 px-2.5 shrink-0`}
            onClick={() => setRevision((prev) => prev + 1)}
          >
            重试
          </button>
        </div>
      )}

      {/* Cookie list container */}
      <div
        className="cookie-list rounded-lg border border-[var(--tone-glass-nested-border)] bg-[var(--tone-glass-nested-bg)] max-h-[320px] overflow-y-auto tone-scrollbar divide-y divide-[var(--tone-glass-nested-border)]"
        aria-busy={busy || loading}
      >
        {loading ? (
          <div className="p-4 space-y-2.5">
            <div className="h-4 w-1/3 rounded-xs dh-skeleton" />
            <div className="h-9 w-full rounded-md dh-skeleton" />
            <div className="h-9 w-5/6 rounded-md dh-skeleton" />
          </div>
        ) : cookiesList.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-1.5 py-8 px-4 text-center text-[var(--tone-ink-muted)]">
            <Cookie
              size={18}
              strokeWidth={TONE_ICON_STROKE}
              className="opacity-60"
              aria-hidden="true"
            />
            <span className="text-xs font-medium text-[var(--tone-ink)]">
              {query.trim()
                ? "没有找到匹配的 Cookie"
                : sessionMode === "private" && !hasPrivateSession
                  ? "当前未开启无痕会话"
                  : "暂无 Cookie 数据"}
            </span>
          </div>
        ) : (
          cookiesList.map((cookie) => {
            const isRevealed = revealed?.key === cookie.key;
            return (
              <article
                className="cookie-record px-3.5 py-2.5 bg-transparent hover:bg-[var(--tone-glass-nested-fill)] transition-colors duration-[var(--tone-dur-instant)]"
                key={cookie.key}
              >
                <div className="cookie-record-heading flex items-center gap-2 min-w-0">
                  <div className="min-w-0 flex-1 flex items-baseline gap-2">
                    <strong className="text-[13px] font-medium text-[var(--tone-ink)] truncate">
                      {cookie.name || "（空名称）"}
                    </strong>
                    <span className="text-xs font-mono text-[var(--tone-ink-muted)] truncate">
                      {cookie.domain}
                    </span>
                  </div>
                  <div className="flex items-center gap-1 flex-none">
                    <button
                      type="button"
                      className={`${BTN_QUIET} h-6 px-2 text-[11px]`}
                      disabled={busy}
                      onClick={() => (isRevealed ? setRevealed(null) : run("details", cookie.key))}
                    >
                      {isRevealed ? (
                        <>
                          <EyeOff size={11.5} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                          <span>隐藏</span>
                        </>
                      ) : (
                        <>
                          <Eye size={11.5} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                          <span>查看值</span>
                        </>
                      )}
                    </button>
                    <button
                      type="button"
                      className={`${BTN_ICON} w-6 h-6 min-h-6 text-[var(--tone-ink-muted)] hover:enabled:text-[var(--tone-danger-ink)] hover:enabled:bg-[var(--tone-danger-soft)]`}
                      disabled={busy || cookie.partitionKeyOpaque}
                      aria-label={`删除 Cookie ${cookie.name || ""}`}
                      title={cookie.partitionKeyOpaque ? "分区 Cookie 需清空全部" : "删除此 Cookie"}
                      onClick={() => run("delete", cookie.key)}
                    >
                      <Trash2 size={12.5} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                    </button>
                  </div>
                </div>

                {/* Metadata pills */}
                <div className="cookie-metadata mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--tone-ink-muted)] font-sans tone-tabular tabular-nums">
                  <span className="font-mono text-[10.5px] text-[var(--tone-ink-faint)]">
                    {cookie.path}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>{formatCookieBytes(cookie.size)}</span>
                  <span aria-hidden="true">·</span>
                  <span>{formatCookieExpiry(cookie)}</span>
                  {cookie.secure && (
                    <span className="px-1.5 py-px rounded-xs bg-[var(--tone-bg-subtle)] border border-[var(--tone-border-subtle)] text-[10px]">
                      Secure
                    </span>
                  )}
                  {cookie.httpOnly && (
                    <span className="px-1.5 py-px rounded-xs bg-[var(--tone-bg-subtle)] border border-[var(--tone-border-subtle)] text-[10px]">
                      HttpOnly
                    </span>
                  )}
                  {cookie.sameSite && (
                    <span className="px-1.5 py-px rounded-xs bg-[var(--tone-bg-subtle)] border border-[var(--tone-border-subtle)] text-[10px]">
                      SameSite={cookie.sameSite}
                    </span>
                  )}
                  {(cookie.partitionKey || cookie.partitionKeyOpaque) && (
                    <span className="px-1.5 py-px rounded-xs bg-[var(--tone-bg-subtle)] border border-[var(--tone-border-subtle)] text-[10px]">
                      分区：{cookie.partitionKey?.topLevelSite || "不透明"}
                    </span>
                  )}
                </div>

                {/* Revealed value block */}
                {isRevealed && (
                  <div className="mt-2 relative group/val">
                    <pre className="cookie-value tone-code-surface whitespace-pre-wrap break-all m-0 p-2 pr-8 rounded-md text-[var(--tone-ink)] font-mono text-[11.5px] max-h-[92px] overflow-auto select-text">
                      {revealed.value || "（空值）"}
                    </pre>
                    {revealed.value && (
                      <button
                        type="button"
                        aria-label="复制 Cookie 值"
                        title={copiedKey === cookie.key ? "已复制" : "复制值"}
                        onClick={() => {
                          void writeClipboard(revealed.value).then(() => setCopiedKey(cookie.key));
                        }}
                        className="tone-glass-lens tone-glass-interactive absolute top-1.5 right-1.5 inline-flex items-center justify-center w-6 h-6 rounded-sm text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)] cursor-[var(--control-cursor,pointer)]"
                      >
                        {copiedKey === cookie.key ? (
                          <Check
                            size={11.5}
                            strokeWidth={TONE_ICON_STROKE}
                            className="text-[var(--tone-success-ink)]"
                          />
                        ) : (
                          <Copy size={11.5} strokeWidth={TONE_ICON_STROKE} />
                        )}
                      </button>
                    )}
                  </div>
                )}
              </article>
            );
          })
        )}
      </div>

      {/* Pagination & summary footer */}
      {data && (
        <div className="cookie-pagination flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--tone-ink-muted)]">
          <span className="font-sans tone-tabular tabular-nums">
            共 {totalCount} 条{totalCount > 50 ? ` · 第 ${data.page + 1} 页` : ""}
          </span>
          {totalCount > 50 && (
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                className={`${BTN_QUIET} h-7 px-2.5`}
                disabled={busy || loading || data.page === 0}
                onClick={() => setPage(data.page - 1)}
              >
                上一页
              </button>
              <button
                type="button"
                className={`${BTN_QUIET} h-7 px-2.5`}
                disabled={busy || loading || (data.page + 1) * 50 >= totalCount}
                onClick={() => setPage(data.page + 1)}
              >
                下一页
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
