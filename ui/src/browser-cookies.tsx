import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, RefreshCw, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api } from "./api";
import { queryKeys } from "./api/query-client";
import { InlineSelect } from "./inline-select";
import { BTN_BASE, BTN_ICON, INPUT_MD } from "./panel-ui";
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
  value?: string;
}

interface CookieMutationVars {
  mode: "details" | "delete" | "clear";
  cookieKey?: string;
}

export interface BrowserCookiesProps {
  tab: Pick<WorkspaceTab, "id" | "url" | "incognito">;
  onClose: () => void;
}

const COMPACT_BTN_CLASS =
  "inline-flex items-center justify-center gap-1 px-2 py-1 min-h-control-sm text-xs font-[450] border border-ds-card-border rounded-pill bg-paper text-ink whitespace-nowrap cursor-[var(--control-cursor,default)] hover:enabled:bg-hover hover:enabled:border-line disabled:opacity-45 disabled:cursor-default focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-1";

export function BrowserCookies({ tab, onClose }: BrowserCookiesProps) {
  const tabUrl = tab.url || "";
  const isHttp = /^https?:/.test(tabUrl);
  const queryClient = useQueryClient();
  const [scope, setScope] = useState(isHttp ? "site" : "all");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(0);
  const [revision, setRevision] = useState(0);
  const [value, setValue] = useState<{ key: string; value: string } | null>(null);
  const [mutationError, setMutationError] = useState("");
  const [confirmClear, setConfirmClear] = useState(false);
  const search = useRef<HTMLInputElement>(null);
  const container = useRef<HTMLElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    search.current?.focus();
  }, []);

  useEffect(() => {
    const node = container.current;
    if (!node) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onCloseRef.current();
      }
    };
    node.addEventListener("keydown", onKeyDown);
    return () => node.removeEventListener("keydown", onKeyDown);
  }, []);

  const cookieQueryKey = [
    ...queryKeys.browser.all(),
    "cookies",
    tab.id,
    tabUrl,
    scope,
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
      setValue(null);
      setMutationError("");
      setConfirmClear(false);
      return api<CookieListResponse>("/browser/cookies", {
        id: tab.id,
        url: tabUrl,
        mode: "list",
        scope,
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
        id: tab.id,
        url: tabUrl,
        mode,
        scope,
        query,
        page,
        cookieKey,
      }),
    onMutate: () => {
      setMutationError("");
    },
    onSuccess: (result, variables) => {
      if (variables.mode === "details" && variables.cookieKey) {
        setValue({ key: variables.cookieKey, value: result.value ?? "" });
      } else {
        queryClient.setQueryData(cookieQueryKey, result);
        setValue(null);
        setConfirmClear(false);
      }
    },
    onError: (err) => {
      setMutationError(err instanceof Error ? err.message : String(err));
    },
  });

  const busy = actionMutation.isPending;
  const errorMessage = mutationError || (queryError instanceof Error ? queryError.message : "");

  const run = (mode: CookieMutationVars["mode"], cookieKey?: string) => {
    if (busy || loading) return;
    actionMutation.mutate({ mode, cookieKey });
  };

  return (
    <section
      ref={container}
      className="browser-cookies m-0 p-[10px_12px] border border-line rounded-lg bg-paper text-sm"
      aria-label="Cookie 管理"
    >
      <div className="cookie-heading flex items-center gap-1.5 mb-2">
        <button type="button" className={BTN_ICON} aria-label="关闭 Cookie 管理" onClick={onClose}>
          <ArrowLeft size={14} />
        </button>
        <strong className="text-strong font-semibold">Cookie 管理</strong>
        <span className="text-muted text-xs mr-auto">
          {tab.incognito ? "无痕会话" : "普通会话"}
        </span>
        <button
          type="button"
          className={BTN_ICON}
          aria-label="刷新 Cookie"
          disabled={busy || loading}
          onClick={() => setRevision((prev) => prev + 1)}
        >
          <RefreshCw size={14} />
        </button>
      </div>
      <div className="cookie-toolbar flex flex-wrap items-start gap-1.5">
        <InlineSelect
          className="min-w-[120px]"
          aria-label="Cookie 网站范围"
          value={scope}
          disabled={busy}
          onValueChange={(next) => {
            setScope(next);
            setPage(0);
          }}
        >
          <option value="site" disabled={!isHttp}>
            当前网站
          </option>
          <option value="all">所有网站</option>
        </InlineSelect>
        <input
          ref={search}
          className={`${INPUT_MD} flex-1 min-w-[130px] w-0`}
          aria-label="搜索 Cookie"
          placeholder="搜索网站或 Cookie 名称"
          maxLength={200}
          value={query}
          disabled={busy}
          onChange={(event) => {
            setQuery(event.target.value);
            setPage(0);
          }}
        />
        <button
          type="button"
          className={COMPACT_BTN_CLASS}
          disabled={busy || loading || !data}
          onClick={() => setConfirmClear(!confirmClear)}
        >
          <Trash2 size={14} />
          清空{scope === "site" ? "当前网站" : "所有网站"}
        </button>
      </div>
      {confirmClear && (
        <div
          className="cookie-confirm flex flex-wrap items-center gap-1.5 mt-1.5 p-[6px_8px] rounded-sm bg-chrome"
          role="alert"
        >
          <span className="flex-[1_1_200px] text-xs text-ink">
            清空
            {scope === "site" ? data?.hostname : `此${tab.incognito ? "无痕" : "普通"}会话所有网站`}
            的 Cookie？搜索条件不限制清空范围，网站可能需要重新登录。
          </span>
          <button
            type="button"
            className={COMPACT_BTN_CLASS}
            disabled={busy}
            onClick={() => run("clear")}
          >
            确认清空
          </button>
          <button
            type="button"
            className={COMPACT_BTN_CLASS}
            disabled={busy}
            onClick={() => setConfirmClear(false)}
          >
            取消
          </button>
        </div>
      )}
      {errorMessage && (
        <p className="cookie-error text-danger text-xs my-1.5" role="alert">
          {errorMessage}
        </p>
      )}
      <div
        className="cookie-list max-h-[min(32vh,240px)] overflow-auto mt-1.5 [&>p]:text-muted [&>p]:text-xs [&>p]:my-1.5"
        aria-busy={busy || loading}
      >
        {loading ? (
          <p>正在读取 Cookie…</p>
        ) : data?.cookies.length === 0 ? (
          <p>没有匹配的 Cookie。</p>
        ) : (
          data?.cookies.map((cookie) => (
            <article
              className="cookie-record py-1.5 border-t border-line break-words"
              key={cookie.key}
            >
              <div className="cookie-record-heading flex items-center gap-1.5">
                <strong className="mr-auto min-w-0 text-strong">
                  {cookie.name || "（空名称）"}
                </strong>
                <button
                  type="button"
                  className={COMPACT_BTN_CLASS}
                  disabled={busy}
                  onClick={() =>
                    value?.key === cookie.key ? setValue(null) : run("details", cookie.key)
                  }
                >
                  {value?.key === cookie.key ? "隐藏值" : "查看值"}
                </button>
                <button
                  type="button"
                  className={COMPACT_BTN_CLASS}
                  disabled={busy || cookie.partitionKeyOpaque}
                  aria-label={`删除 Cookie ${cookie.name || ""}`}
                  title={
                    cookie.partitionKeyOpaque ? "此分区 Cookie 需要清空所有网站" : "删除此 Cookie"
                  }
                  onClick={() => run("delete", cookie.key)}
                >
                  <Trash2 size={14} />
                </button>
              </div>
              <div className="cookie-metadata text-muted text-xs leading-[1.45]">
                {cookie.domain} · 路径 {cookie.path} · {cookie.size} B
              </div>
              <div className="cookie-metadata text-muted text-xs leading-[1.45]">
                {cookie.session
                  ? "会话结束时过期"
                  : `过期：${new Date(cookie.expires * 1000).toLocaleString()}`}
                {cookie.secure && " · Secure"}
                {cookie.httpOnly && " · HttpOnly"}
                {cookie.sameSite && ` · SameSite=${cookie.sameSite}`}
                {(cookie.partitionKey || cookie.partitionKeyOpaque) &&
                  ` · 分区：${cookie.partitionKey?.topLevelSite || "不透明"}`}
              </div>
              {value?.key === cookie.key && (
                <pre className="cookie-value whitespace-pre-wrap break-words mt-1 mb-0 p-1.5 rounded-xs bg-chrome font-mono text-xs max-h-[88px] overflow-auto select-text">
                  {value.value || "（空值）"}
                </pre>
              )}
            </article>
          ))
        )}
      </div>
      {data && (
        <div className="cookie-pagination flex flex-wrap items-center gap-1.5 mt-1.5">
          <span className="text-muted text-xs mr-auto">
            共 {data.total} 条 · 第 {data.page + 1} 页
          </span>
          <button
            type="button"
            className={COMPACT_BTN_CLASS}
            disabled={busy || loading || data.page === 0}
            onClick={() => setPage(data.page - 1)}
          >
            上一页
          </button>
          <button
            type="button"
            className={COMPACT_BTN_CLASS}
            disabled={busy || loading || (data.page + 1) * 50 >= data.total}
            onClick={() => setPage(data.page + 1)}
          >
            下一页
          </button>
        </div>
      )}
      {!data && <span className="hidden" data-base-ref={BTN_BASE} />}
    </section>
  );
}
