import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Folder, ListFilter, RefreshCw, Search, Trash2 } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { api, apiClient, unwrapApi } from "./api";
import { useControlWSConnected } from "./api/control-ws";
import { queryClient as appQueryClient, queryKeys } from "./api/query-client";
import { InlineSelect } from "./inline-select";

export interface CLISession {
  id: string;
  workspace: string;
  title?: string;
  updated_at?: string;
  pinned?: boolean;
  deleting?: boolean;
  active?: boolean;
  running?: boolean;
  account_id?: string;
  claudeAccountNumber?: number;
}

export interface CLISessionsResponse {
  sessions?: CLISession[];
  notice?: string;
}

export type DesktopSessionRequestFn = (
  path: string,
  options?: { body?: unknown },
) => Promise<CLISessionsResponse>;

export const desktopSessionRequest: DesktopSessionRequestFn = async (path, options = {}) => {
  if (path === "/sessions" && options.body === undefined) {
    return (await unwrapApi(
      apiClient.GET("/api/cli/sessions"),
      "/cli/sessions",
      "GET",
    )) as CLISessionsResponse;
  }
  if (path === "/sessions?archived=true" && options.body === undefined) {
    return (await unwrapApi(
      apiClient.GET("/api/cli/sessions", { params: { query: { archived: "true" } } }),
      "/cli/sessions?archived=true",
      "GET",
    )) as CLISessionsResponse;
  }
  return api<CLISessionsResponse>(`/cli${path}`, options.body);
};

export function sessionsChanged(): void {
  void appQueryClient.invalidateQueries({ queryKey: queryKeys.cliSessions.all() });
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event("cage-cli-sessions-changed"));
  }
}

const archiveDate = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric",
  month: "long",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

const projectLabel = (path: string) =>
  path.replaceAll("\\", "/").split("/").filter(Boolean).at(-1) || path;

const archiveFilters: Record<string, string> = {
  all: "全部会话",
  pinned: "已置顶",
  deleting: "删除未完成",
};

const ARCHIVE_BTN_CLASS =
  "archive-button inline-flex items-center justify-center gap-[5px] min-h-control-sm h-7 [.phone-workspace_&]:min-h-[40px] px-2.5 py-1 bg-transparent text-inherit border border-ds-card-border rounded-md text-xs font-medium whitespace-nowrap cursor-[var(--control-cursor,default)] hover:enabled:bg-hover disabled:opacity-45 disabled:cursor-default focus-visible:outline-none focus-visible:border-strong/35";

interface ArchiveSelectionProps {
  items: CLISession[];
  selected: Set<string>;
  onToggle: (items: CLISession[]) => void;
  disabled?: boolean;
  label: string;
  children?: ReactNode;
}

function ArchiveSelection({
  items,
  selected,
  onToggle,
  disabled,
  label,
  children,
}: ArchiveSelectionProps) {
  const input = useRef<HTMLInputElement>(null);
  const count = items.filter((item) => selected.has(item.id)).length;

  useEffect(() => {
    if (input.current) {
      input.current.indeterminate = count > 0 && count < items.length;
    }
  }, [count, items.length]);

  return (
    <label className="archive-selection check-line inline-flex flex-row items-center justify-center flex-none gap-1.5 m-0 min-h-[26px] text-ink text-sm cursor-pointer has-[input:disabled]:opacity-50 has-[input:disabled]:cursor-default">
      <input
        ref={input}
        type="checkbox"
        className="w-3.5 h-3.5 m-0 flex-none accent-accent cursor-pointer disabled:cursor-default focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-2"
        aria-label={label}
        checked={items.length > 0 && count === items.length}
        disabled={disabled}
        onChange={() => onToggle(items)}
      />
      {children && <span>{children}</span>}
    </label>
  );
}

export interface UseCLISessionsResult {
  sessions: CLISession[];
  error: string;
  loading: boolean;
  refresh: () => void;
}

export function useCLISessions(enabled: boolean, visible: boolean): UseCLISessionsResult {
  const queryClient = useQueryClient();
  const [sessions, setSessions] = useState<CLISession[]>([]);
  const [error, setError] = useState("");
  const active = Boolean(enabled && visible);

  const wsConnected = useControlWSConnected();
  const queryKey = queryKeys.cliSessions.list();
  const { isFetching, refetch } = useQuery({
    queryKey,
    enabled: active,
    staleTime: 0,
    retry: false,
    refetchInterval: wsConnected ? false : 10_000,
    queryFn: async () => {
      try {
        const result = await desktopSessionRequest("/sessions");
        const nextSessions = (result.sessions || []).map((session) =>
          result.notice ? { ...session, active: false, running: false } : session,
        );
        setSessions(nextSessions);
        setError(result.notice || "");
        return result;
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        setSessions((previous) =>
          previous.map((session) => ({ ...session, active: false, running: false })),
        );
        return null;
      }
    },
  });

  useEffect(() => {
    const refreshHandler = () => {
      void queryClient.invalidateQueries({ queryKey });
    };
    window.addEventListener("cage-cli-sessions-changed", refreshHandler);
    return () => window.removeEventListener("cage-cli-sessions-changed", refreshHandler);
  }, [queryClient, queryKey]);

  return {
    sessions,
    error,
    loading: active && isFetching,
    refresh: () => {
      void refetch();
    },
  };
}

export interface ArchivedSessionsProps {
  request?: DesktopSessionRequestFn;
  ready?: boolean;
  onRestored?: (id: string) => void;
}

export function ArchivedSessions({
  request = desktopSessionRequest,
  ready = false,
  onRestored,
}: ArchivedSessionsProps) {
  const queryClient = useQueryClient();
  const [sessions, setSessions] = useState<CLISession[] | null>(null);
  const [error, setError] = useState("");
  const [readError, setReadError] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState("");
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("all");
  const [project, setProject] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulkConfirm, setBulkConfirm] = useState<CLISession[] | null>(null);
  const [resultMessage, setResultMessage] = useState("");
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);

  const requestRef = useRef(request);
  requestRef.current = request;

  const wsConnected = useControlWSConnected();
  const archivedKey = [
    ...queryKeys.cliSessions.archived(),
    request === desktopSessionRequest ? "desktop" : "custom",
  ] as const;

  const { refetch } = useQuery({
    queryKey: archivedKey,
    enabled: !busy,
    staleTime: 0,
    retry: false,
    refetchInterval: !busy && !wsConnected ? 10_000 : false,
    queryFn: async () => {
      try {
        const result = await requestRef.current("/sessions?archived=true");
        const list = result.sessions || [];
        setSessions(list);
        setReadError(result.notice || "");
        setSelected(
          (previous) =>
            new Set([...previous].filter((id) => list.some((session) => session.id === id))),
        );
        return result;
      } catch (err) {
        setReadError(err instanceof Error ? err.message : String(err));
        return null;
      }
    },
  });

  const batchMutation = useMutation({
    mutationFn: async ({
      items,
      operation,
    }: {
      items: CLISession[];
      operation: "restore" | "purge";
    }) => {
      const completed = new Set<string>();
      const failures: Array<{ session: CLISession; message: string }> = [];
      for (const session of items) {
        try {
          await requestRef.current(`/sessions/${session.id}/${operation}`, {
            body: operation === "purge" ? { confirm: true } : {},
          });
          completed.add(session.id);
        } catch (err) {
          failures.push({
            session,
            message: err instanceof Error ? err.message : String(err),
          });
        }
        setProgress({ done: completed.size + failures.length, total: items.length });
      }
      return { completed, failures, operation };
    },
    onMutate: ({ items }) => {
      setBusy(true);
      setError("");
      setResultMessage("");
      setProgress({ done: 0, total: items.length });
    },
    onSuccess: ({ completed, failures, operation }) => {
      setSessions((list) => (list ? list.filter((item) => !completed.has(item.id)) : list));
      setSelected((previous) => new Set([...previous].filter((id) => !completed.has(id))));
      if (completed.size) {
        setConfirming("");
        setResultMessage(
          `已${operation === "restore" ? "取消归档" : "永久删除"} ${completed.size} 个会话。`,
        );
        sessionsChanged();
        void queryClient.invalidateQueries({ queryKey: archivedKey });
      }
      setBulkConfirm(null);
      if (failures.length) {
        setError(
          `${failures.length} 个会话处理失败：${failures
            .map(({ session, message }) => `“${session.title || "新会话"}”：${message}`)
            .join("；")}`,
        );
      }
      if (operation === "restore") {
        for (const id of completed) onRestored?.(id);
      }
    },
    onSettled: () => {
      setBusy(false);
      setProgress(null);
    },
  });

  const change = (items: CLISession[], operation: "restore" | "purge") => {
    if (busy) return;
    batchMutation.mutate({ items, operation });
  };

  const resetSelection = <T,>(setter: (val: T) => void, value: T) => {
    setter(value);
    setSelected(new Set());
    setBulkConfirm(null);
    setConfirming("");
    setResultMessage("");
  };

  const toggleSelection = (items: CLISession[]) => {
    const all = items.every((item) => selected.has(item.id));
    setSelected((previous) => {
      const next = new Set(previous);
      for (const item of items) {
        if (all) next.delete(item.id);
        else next.add(item.id);
      }
      return next;
    });
    setBulkConfirm(null);
    setConfirming("");
    setResultMessage("");
  };

  const projects = [...new Set(sessions?.map((session) => session.workspace) || [])];
  const selectedProject = projects.includes(project) ? project : "";
  const search = query.trim().toLocaleLowerCase();
  const groups = new Map<string, CLISession[]>();
  for (const session of sessions || []) {
    if (selectedProject && session.workspace !== selectedProject) continue;
    if ((filter === "pinned" && !session.pinned) || (filter === "deleting" && !session.deleting)) {
      continue;
    }
    if (
      search &&
      !`${session.title || ""} ${session.workspace}`.toLocaleLowerCase().includes(search)
    ) {
      continue;
    }
    const existingGroup = groups.get(session.workspace);
    if (existingGroup) {
      existingGroup.push(session);
    } else {
      groups.set(session.workspace, [session]);
    }
  }
  const visible = [...groups.values()].flat();
  const selectedItems = visible.filter((session) => selected.has(session.id));
  const hasDeleting = selectedItems.some((session) => session.deleting);

  return (
    <section
      className="archived-sessions grid gap-5 min-w-0 w-full max-w-[920px] mx-auto [&_:is(h2,h3,h4,p)]:m-0"
      aria-label="已归档会话"
    >
      <header className="pb-5 border-b border-ds-hairline/75">
        <h2 className="archive-page-title font-serif text-[28px] leading-[1.2] font-medium tracking-[-0.014em] text-strong [.mobile-session-settings_&]:text-[20px]">
          归档会话
        </h2>
        <p className="mt-1.5 text-[13.5px] leading-[1.55] text-muted">
          搜索、按项目筛选、恢复或批量彻底清理历史对话记录
        </p>
      </header>
      <div className="archive-toolbar grid grid-cols-[minmax(160px,2fr)_minmax(110px,1fr)_minmax(120px,1.1fr)] max-[650px]:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-2.5 items-start [&_.inline-select]:flex [&_.inline-select]:w-full [&_.inline-select]:text-sm [&_.inline-select-trigger]:flex [&_.inline-select-trigger]:items-center [&_.inline-select-trigger]:w-full [&_.inline-select-trigger]:h-control-md [&_.inline-select-trigger]:px-3 [&_.inline-select-trigger]:text-sm [&_.inline-select-trigger[aria-expanded=true]_.archive-filter-label_svg]:rotate-0">
        <div className="archive-search flex items-center gap-2 min-w-0 max-[650px]:col-span-full border border-[var(--claude-border-strong)] rounded-[8px] px-2.5 bg-input text-muted focus-within:border-focus">
          <Search size={14} strokeWidth={1.65} className="flex-none" aria-hidden="true" />
          <input
            type="search"
            className="w-full min-w-0 h-control-md p-0 m-0 border-0 rounded-none bg-transparent text-ink text-sm shadow-none focus-visible:outline-none placeholder:text-muted/75"
            aria-label="搜索已归档的会话"
            placeholder="搜索已归档的会话"
            value={query}
            disabled={busy}
            onChange={(event) => resetSelection(setQuery, event.target.value)}
          />
        </div>
        <InlineSelect
          aria-label="会话筛选"
          value={filter}
          disabled={busy}
          onValueChange={(value) => resetSelection(setFilter, value)}
          displayLabel={
            <span className="archive-filter-label flex items-center gap-1.5 min-w-0 [&>svg]:text-muted [&>span]:truncate">
              <ListFilter size={14} />
              <span>{archiveFilters[filter]}</span>
            </span>
          }
        >
          {Object.entries(archiveFilters).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </InlineSelect>
        <InlineSelect
          aria-label="项目筛选"
          value={selectedProject}
          disabled={busy}
          onValueChange={(value) => resetSelection(setProject, value)}
          displayLabel={
            <span className="archive-filter-label flex items-center gap-1.5 min-w-0 [&>svg]:text-muted [&>span]:truncate">
              <Folder size={14} />
              <span>{selectedProject ? projectLabel(selectedProject) : "所有项目"}</span>
            </span>
          }
        >
          <option value="">所有项目</option>
          {projects.map((path) => (
            <option key={path} value={path}>
              {projects.some(
                (other) => other !== path && projectLabel(other) === projectLabel(path),
              )
                ? path
                : projectLabel(path)}
            </option>
          ))}
        </InlineSelect>
      </div>
      {visible.length > 0 && (
        <fieldset
          className="archive-bulk-toolbar flex items-center flex-wrap gap-2 m-0 p-0 border-0 min-w-0 [&>.archived-session-actions]:ml-auto max-[650px]:[&>.archived-session-actions]:w-full max-[650px]:[&>.archived-session-actions]:ml-0"
          aria-label="批量处理会话"
        >
          <ArchiveSelection
            items={visible}
            selected={selected}
            onToggle={toggleSelection}
            disabled={busy}
            label="全选当前筛选结果"
          >
            全选
          </ArchiveSelection>
          <span className="archive-note text-muted text-xs break-words leading-[1.4]">
            已选择 {selectedItems.length} 个会话
          </span>
          <div className="archived-session-actions flex items-center flex-wrap gap-1.5 flex-none">
            <button
              type="button"
              className={ARCHIVE_BTN_CLASS}
              disabled={busy || !selectedItems.length}
              onClick={() => resetSelection(setSelected, new Set<string>())}
            >
              清空选择
            </button>
            <button
              type="button"
              className="archive-restore inline-flex items-center justify-center min-h-control-sm h-7 px-2.5 py-1 border border-ds-card-border rounded-md bg-transparent text-ink text-xs font-medium whitespace-nowrap cursor-[var(--control-cursor,default)] hover:enabled:bg-hover disabled:opacity-45 disabled:cursor-default"
              disabled={busy || !selectedItems.length || hasDeleting}
              onClick={() => change(selectedItems, "restore")}
            >
              批量取消归档
            </button>
            <button
              type="button"
              className={`${ARCHIVE_BTN_CLASS} archive-delete text-danger`}
              disabled={busy || !ready || !selectedItems.length}
              onClick={() => {
                setConfirming("");
                setBulkConfirm(selectedItems);
              }}
            >
              批量删除
            </button>
          </div>
          {hasDeleting && (
            <p className="archive-note archive-bulk-note basis-full text-muted text-xs break-words leading-[1.4]">
              所选会话包含删除未完成项，请取消选择这些会话后再取消归档。
            </p>
          )}
        </fieldset>
      )}
      {progress && (
        <p role="status" className="archive-note text-muted text-xs break-words leading-[1.4]">
          正在处理 {progress.done} / {progress.total} 个会话…
        </p>
      )}
      {resultMessage && (
        <p role="status" className="archive-note text-muted text-xs break-words leading-[1.4]">
          {resultMessage}
        </p>
      )}
      {bulkConfirm && (
        <fieldset
          className="archive-confirm grid gap-2 m-0 min-w-0 px-3.5 py-3 border border-ds-card-border rounded-md bg-paper text-sm leading-[1.45]"
          aria-label="确认批量永久删除会话"
        >
          <p>
            永久删除所选的 {bulkConfirm.length} 个会话及其 Claude Code
            原始对话和子代理记录？此操作无法撤销。
          </p>
          <div className="archived-session-actions flex items-center flex-wrap gap-1.5 flex-none">
            <button
              type="button"
              className={ARCHIVE_BTN_CLASS}
              disabled={busy}
              onClick={() => setBulkConfirm(null)}
            >
              取消
            </button>
            <button
              type="button"
              className={`${ARCHIVE_BTN_CLASS} archive-delete text-danger`}
              disabled={busy || !ready}
              onClick={() => change(bulkConfirm, "purge")}
            >
              永久删除所选会话
            </button>
          </div>
        </fieldset>
      )}
      {(error || readError) && (
        <div role="alert" className="archive-error flex items-center gap-2 flex-wrap text-danger">
          {error || readError}
          {readError && (
            <button
              type="button"
              className={ARCHIVE_BTN_CLASS}
              onClick={() => void refetch()}
              disabled={busy}
            >
              重新读取
            </button>
          )}
        </div>
      )}
      {!sessions && !readError && <p role="status">正在读取…</p>}
      {sessions?.length === 0 && (
        <p className="archive-note text-muted text-xs break-words leading-[1.4]">
          暂无已归档会话。
        </p>
      )}
      {Boolean(sessions?.length) && !groups.size && (
        <p className="archive-note text-muted text-xs break-words leading-[1.4]">
          没有符合筛选条件的已归档会话。
        </p>
      )}
      {[...groups].map(([path, items]) => (
        <section
          className="archive-project grid gap-1.5 min-w-0"
          key={path}
          aria-label={`${projectLabel(path)}的已归档会话`}
        >
          <header className="archive-project-heading flex items-center gap-1.5 px-0.5 text-muted">
            <ArchiveSelection
              items={items}
              selected={selected}
              onToggle={toggleSelection}
              disabled={busy}
              label={`全选项目 ${path} 的当前筛选结果`}
            />
            <Folder size={14} strokeWidth={1.65} className="flex-none" />
            <h3 className="min-w-0 flex-1 truncate text-sm font-medium text-strong" title={path}>
              {projectLabel(path)}
            </h3>
            <span className="text-xs tabular-nums whitespace-nowrap">{items.length} 个会话</span>
          </header>
          <div className="archive-project-list border border-ds-card-border rounded-[14px] px-5 bg-[var(--claude-bg-elevated)] shadow-xs">
            {items.map((session) => {
              const date = session.updated_at ? new Date(session.updated_at) : null;
              return (
                <article
                  className="archived-session grid gap-1.5 py-3 border-t border-ds-hairline/80 first:border-t-0 has-[.archive-selection_input:checked]:[&_.archived-session-title_h4]:text-accent"
                  key={session.id}
                >
                  <div className="archived-session-row flex items-center gap-2.5 max-[650px]:gap-2 min-h-[30px]">
                    <ArchiveSelection
                      items={[session]}
                      selected={selected}
                      onToggle={toggleSelection}
                      disabled={busy}
                      label={`选择会话 ${session.title || "新会话"}`}
                    />
                    <div className="archived-session-title min-w-0 flex-1 flex items-baseline justify-between flex-wrap gap-x-3 gap-y-1">
                      <h4 className="m-0 text-base font-medium text-strong break-words leading-[1.4]">
                        {session.title || "新会话"}
                      </h4>
                      {date && !Number.isNaN(date.valueOf()) && session.updated_at && (
                        <time
                          className="text-muted text-xs break-words leading-[1.4]"
                          dateTime={session.updated_at}
                        >
                          {archiveDate.format(date)}
                        </time>
                      )}
                    </div>
                    <div className="archived-session-actions flex items-center flex-wrap gap-1.5 flex-none">
                      <button
                        type="button"
                        className="archive-icon-button inline-flex items-center justify-center w-control-sm min-h-control-sm p-0 border-0 rounded-sm bg-transparent text-muted cursor-[var(--control-cursor,default)] hover:enabled:bg-hover hover:enabled:text-danger disabled:opacity-45"
                        aria-label={session.deleting ? "重试删除" : "删除会话"}
                        title={session.deleting ? "重试删除" : "删除会话"}
                        disabled={busy || !ready}
                        onClick={() => {
                          setBulkConfirm(null);
                          if (session.deleting) change([session], "purge");
                          else setConfirming(session.id);
                        }}
                      >
                        {session.deleting ? <RefreshCw size={14} /> : <Trash2 size={14} />}
                      </button>
                      <button
                        type="button"
                        className="archive-restore inline-flex items-center justify-center min-h-control-sm h-7 px-2.5 py-1 border border-ds-card-border rounded-md bg-transparent text-ink text-xs font-medium whitespace-nowrap cursor-[var(--control-cursor,default)] hover:enabled:bg-hover disabled:opacity-45 disabled:cursor-default"
                        disabled={busy || session.deleting}
                        onClick={() => change([session], "restore")}
                      >
                        取消归档
                      </button>
                    </div>
                  </div>
                  {session.deleting && (
                    <p className="archive-note text-muted text-xs break-words leading-[1.4]">
                      永久删除尚未完成，连接恢复后可重试。
                    </p>
                  )}
                  {confirming === session.id && (
                    <fieldset
                      className="archive-confirm grid gap-2 m-0 min-w-0 px-3.5 py-3 border border-ds-card-border rounded-md bg-paper text-sm leading-[1.45]"
                      aria-label="确认永久删除会话"
                    >
                      <p>
                        永久删除“{session.title || "新会话"}”及其 Claude Code
                        原始对话和子代理记录？此操作无法撤销。
                      </p>
                      <div className="archived-session-actions flex items-center flex-wrap gap-1.5 flex-none">
                        <button
                          type="button"
                          className={ARCHIVE_BTN_CLASS}
                          disabled={busy}
                          onClick={() => setConfirming("")}
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          className={`${ARCHIVE_BTN_CLASS} archive-delete text-danger`}
                          disabled={busy || !ready}
                          onClick={() => change([session], "purge")}
                        >
                          永久删除
                        </button>
                      </div>
                    </fieldset>
                  )}
                </article>
              );
            })}
          </div>
        </section>
      ))}
    </section>
  );
}
