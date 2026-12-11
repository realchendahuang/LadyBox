import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Cookie, Eye, EyeOff, MoreHorizontal, RefreshCw, Search, Trash2 } from "lucide-react";
import { Fragment, useEffect, useRef, useState } from "react";
import { api, writeClipboard } from "./api";
import { queryKeys } from "./api/query-client";
import {
  TONE_ICON_STROKE,
  ToneAlert,
  ToneButton,
  ToneCopyButton,
  ToneDropdownMenu,
  type ToneDropdownMenuItem,
  ToneEmptyState,
  ToneInput,
  ToneSkeleton,
  ToneTable,
  ToneTableBody,
  ToneTableCell,
  ToneTableHead,
  ToneTableHeader,
  ToneTableRow,
} from "./components/tone";
import { SettingsSegmented } from "./features/settings/SettingsPrimitives";
import { InlineSelect } from "./inline-select";
import { isImeComposing } from "./panel-helpers";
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

  const cookieMenuItems: ToneDropdownMenuItem[] = [
    {
      id: "refresh-cookies",
      label: "刷新列表",
      icon: (
        <RefreshCw
          size={13}
          strokeWidth={TONE_ICON_STROKE}
          className={loading ? "spin" : ""}
          aria-hidden="true"
        />
      ),
      disabled: busy || loading,
      onSelect: () => setRevision((prev) => prev + 1),
    },
    { type: "separator" },
    {
      id: "clear-cookies",
      label: `清空${effectiveScope === "site" ? "当前网站" : "全部数据"}`,
      icon: <Trash2 size={13} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />,
      destructive: true,
      disabled: busy || loading || !data || totalCount === 0,
      onSelect: () => setConfirmClear((prev) => !prev),
    },
  ];

  return (
    <section
      ref={container}
      className={`browser-cookies ${
        embedded
          ? "space-y-3 px-5 py-4"
          : "tone-card space-y-3 rounded-xl border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-4"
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

        <ToneInput
          type="text"
          size="sm"
          leadingIcon={<Search size={13} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />}
          clearable
          onClear={() => {
            setQuery("");
            setPage(0);
          }}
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
          wrapperClassName="min-w-[160px] flex-1"
          className="h-8 text-xs"
        />

        <div className="flex flex-none items-center">
          <ToneDropdownMenu
            align="end"
            items={cookieMenuItems}
            trigger={
              <ToneButton
                variant="ghost"
                size="icon-sm"
                className="h-8 w-8 rounded-md text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
                aria-label="更多 Cookie 操作"
                title="更多 Cookie 操作"
                disabled={busy}
              >
                <MoreHorizontal size={14} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
              </ToneButton>
            }
          />
        </div>
      </div>

      {/* Inline danger confirmation banner */}
      {confirmClear && (
        <ToneAlert
          tone="danger"
          className="cookie-confirm items-center text-xs"
          action={
            <div className="flex flex-none items-center gap-1">
              <ToneButton
                variant="destructive"
                size="xs"
                className="h-7 px-3 text-xs"
                disabled={busy}
                onClick={() => run("clear")}
              >
                {busy ? "正在清空…" : "确认清空"}
              </ToneButton>
              <ToneButton
                variant="ghost"
                size="xs"
                className="h-7 px-2.5 text-xs text-[var(--tone-ink-muted)]"
                disabled={busy}
                onClick={() => setConfirmClear(false)}
              >
                取消
              </ToneButton>
            </div>
          }
        >
          确认清空
          {effectiveScope === "site" && data?.hostname
            ? ` ${data.hostname} `
            : sessionMode === "private" || tab?.incognito
              ? "无痕会话的全部"
              : "普通会话的全部"}
          Cookie、本地存储与缓存？相关网站需要重新登录。
        </ToneAlert>
      )}

      {/* Clean inline error state with retry */}
      {errorMessage && (
        <ToneAlert
          tone="danger"
          className="cookie-error items-center text-xs"
          action={
            <ToneButton
              variant="ghost"
              size="xs"
              className="h-7 shrink-0 px-2.5 text-xs"
              onClick={() => setRevision((prev) => prev + 1)}
            >
              重试
            </ToneButton>
          }
        >
          <span className="min-w-0 break-words">{errorMessage}</span>
        </ToneAlert>
      )}

      {/* Cookie list / table container */}
      <div className="cookie-list" aria-busy={busy || loading}>
        {loading ? (
          <div
            className={
              embedded
                ? "space-y-2.5 py-2"
                : "space-y-2.5 rounded-xl border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-4"
            }
          >
            <ToneSkeleton variant="text" lines={3} />
          </div>
        ) : cookiesList.length === 0 ? (
          <ToneEmptyState
            compact
            icon={<Cookie size={18} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />}
            title={
              query.trim()
                ? "没有找到匹配的 Cookie"
                : sessionMode === "private" && !hasPrivateSession
                  ? "当前未开启无痕会话"
                  : "暂无 Cookie 数据"
            }
          />
        ) : (
          <ToneTable
            bordered={!embedded}
            density="compact"
            stickyHeader
            wrapperClassName={embedded ? "max-h-[340px] -mx-5 px-0" : "max-h-[340px]"}
          >
            <ToneTableHeader>
              <ToneTableRow>
                <ToneTableHead>名称与域名</ToneTableHead>
                <ToneTableHead className="w-[168px]">大小与有效期</ToneTableHead>
                <ToneTableHead className="w-[72px] text-right">操作</ToneTableHead>
              </ToneTableRow>
            </ToneTableHeader>
            <ToneTableBody>
              {cookiesList.map((cookie) => {
                const isRevealed = revealed?.key === cookie.key;
                const flagSummary = [
                  cookie.path,
                  cookie.secure ? "Secure" : "",
                  cookie.httpOnly ? "HttpOnly" : "",
                  cookie.sameSite ? `SameSite=${cookie.sameSite}` : "",
                  cookie.partitionKey || cookie.partitionKeyOpaque
                    ? `分区：${cookie.partitionKey?.topLevelSite || "不透明"}`
                    : "",
                ]
                  .filter(Boolean)
                  .join(" · ");
                return (
                  <Fragment key={cookie.key}>
                    <ToneTableRow className="cookie-record group/cookie-row">
                      <ToneTableCell className="max-w-[320px]">
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex min-w-0 items-baseline gap-2">
                            <strong className="truncate text-[13px] font-medium text-[var(--tone-ink)]">
                              {cookie.name || "（空名称）"}
                            </strong>
                            <span className="truncate font-mono text-xs text-[var(--tone-ink-muted)]">
                              {cookie.domain}
                            </span>
                          </div>
                          <div className="cookie-metadata truncate font-mono text-xs text-[var(--tone-ink-faint)]">
                            {flagSummary}
                          </div>
                        </div>
                      </ToneTableCell>
                      <ToneTableCell className="tone-tabular text-xs whitespace-nowrap text-[var(--tone-ink-muted)] tabular-nums">
                        <div>{formatCookieBytes(cookie.size)}</div>
                        <div className="text-[var(--tone-ink-faint)]">
                          {formatCookieExpiry(cookie)}
                        </div>
                      </ToneTableCell>
                      <ToneTableCell className="text-right whitespace-nowrap">
                        <div
                          className={`inline-flex items-center justify-end gap-0.5 transition-opacity duration-[var(--tone-dur-instant)] ${
                            isRevealed
                              ? "opacity-100"
                              : "opacity-0 group-focus-within/cookie-row:opacity-100 group-hover/cookie-row:opacity-100"
                          }`}
                        >
                          <ToneButton
                            variant="ghost"
                            size="icon-sm"
                            className="h-6 w-6 text-[var(--tone-ink-muted)] hover:enabled:text-[var(--tone-ink)]"
                            disabled={busy}
                            aria-label={isRevealed ? "隐藏 Cookie 值" : "查看 Cookie 值"}
                            title={isRevealed ? "隐藏值" : "查看值"}
                            onClick={() =>
                              isRevealed ? setRevealed(null) : run("details", cookie.key)
                            }
                          >
                            {isRevealed ? (
                              <EyeOff
                                size={12.5}
                                strokeWidth={TONE_ICON_STROKE}
                                aria-hidden="true"
                              />
                            ) : (
                              <Eye size={12.5} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                            )}
                          </ToneButton>
                          <ToneButton
                            variant="ghost"
                            size="icon-sm"
                            className="h-6 w-6 text-[var(--tone-ink-muted)] hover:enabled:bg-[var(--tone-danger-soft)] hover:enabled:text-[var(--tone-danger-ink)]"
                            disabled={busy || cookie.partitionKeyOpaque}
                            aria-label={`删除 Cookie ${cookie.name || ""}`}
                            title={
                              cookie.partitionKeyOpaque ? "分区 Cookie 需清空全部" : "删除此 Cookie"
                            }
                            onClick={() => run("delete", cookie.key)}
                          >
                            <Trash2 size={12.5} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                          </ToneButton>
                        </div>
                      </ToneTableCell>
                    </ToneTableRow>
                    {isRevealed && (
                      <ToneTableRow className="bg-[var(--tone-bg-subtle)]/50 hover:bg-[var(--tone-bg-subtle)]/50">
                        <ToneTableCell colSpan={3} className="py-2">
                          <div className="group/val relative">
                            <pre className="cookie-value tone-code-surface tone-scrollbar m-0 max-h-[92px] overflow-auto rounded-md p-2 pr-9 font-mono text-xs break-all whitespace-pre-wrap text-[var(--tone-ink)] select-text">
                              {revealed.value || "（空值）"}
                            </pre>
                            {revealed.value && (
                              <ToneCopyButton
                                value={revealed.value}
                                variant="ghost"
                                size="icon-sm"
                                onCopied={() => {
                                  void writeClipboard(revealed.value).catch(() => {});
                                }}
                                className="absolute top-1.5 right-1.5 h-6 w-6 rounded-sm text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)] [&_svg]:size-3"
                              />
                            )}
                          </div>
                        </ToneTableCell>
                      </ToneTableRow>
                    )}
                  </Fragment>
                );
              })}
            </ToneTableBody>
          </ToneTable>
        )}
      </div>

      {/* Pagination & summary footer */}
      {data && (
        <div className="cookie-pagination flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--tone-ink-muted)]">
          <span className="tone-tabular font-sans tabular-nums">
            共 {totalCount} 条{totalCount > 50 ? ` · 第 ${data.page + 1} 页` : ""}
          </span>
          {totalCount > 50 && (
            <div className="flex items-center gap-1">
              <ToneButton
                variant="ghost"
                size="xs"
                className="h-7 px-2.5 text-xs"
                disabled={busy || loading || data.page === 0}
                onClick={() => setPage(data.page - 1)}
              >
                上一页
              </ToneButton>
              <ToneButton
                variant="ghost"
                size="xs"
                className="h-7 px-2.5 text-xs"
                disabled={busy || loading || (data.page + 1) * 50 >= totalCount}
                onClick={() => setPage(data.page + 1)}
              >
                下一页
              </ToneButton>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
