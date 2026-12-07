import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, Puzzle, RefreshCw, SlidersHorizontal, Trash2, Upload } from "lucide-react";
import { type ChangeEvent, useEffect, useRef, useState } from "react";
import { api, uploadFile } from "./api";
import { queryKeys } from "./api/query-client";
import { TONE_ICON_STROKE, ToneSwitch } from "./components/tone";
import { BTN_ICON, BTN_QUIET, BTN_QUIET_DANGER, BTN_SM_PRIMARY, ERROR_BANNER } from "./panel-ui";
import { getClientContext, useWorkspaceStore } from "./stores";

export interface BrowserExtensionItem {
  id: string;
  name: string;
  version?: string;
  description?: string;
  enabled?: boolean;
  mayDisable?: boolean;
  managed?: boolean;
  optionsUrl?: string;
  source?: string;
  error?: string;
  permissions?: string[];
  hostPermissions?: string[];
}

interface ExtensionPreview extends BrowserExtensionItem {
  session: string;
}

interface ExtensionsListResponse {
  items: BrowserExtensionItem[];
  native?: boolean;
  id?: string;
  url?: string;
}

export interface ConfirmExtensionOptions {
  title: string;
  body: string;
  confirm: string;
  danger?: boolean;
}

export interface BrowserExtensionsProps {
  onOpenPage: (page: { url?: string; kind?: string; id?: string }) => Promise<unknown> | unknown;
  onInternal: (mode: string, id?: string) => Promise<unknown> | unknown;
  onConfirm: (options: ConfirmExtensionOptions) => Promise<boolean>;
  embedded?: boolean;
}

function Permissions({
  item,
  expanded = false,
}: {
  item: { permissions?: string[]; hostPermissions?: string[] };
  expanded?: boolean;
}) {
  const permissions = [...(item.permissions || []), ...(item.hostPermissions || [])];
  if (!expanded && permissions.length === 0) return null;
  return (
    <details
      className="extension-permissions mt-2 text-[var(--tone-ink-muted)] text-xs"
      open={expanded || undefined}
    >
      <summary className="cursor-[var(--control-cursor,pointer)] text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)] py-0.5 font-sans tone-tabular tabular-nums select-none">
        权限与网站访问{permissions.length ? `（${permissions.length}）` : ""}
      </summary>
      {permissions.length ? (
        <ul className="my-1.5 pl-4 max-h-[140px] overflow-auto break-words leading-[1.55] list-disc text-[11.5px]">
          {permissions.map((value) => (
            <li key={value}>{value}</li>
          ))}
        </ul>
      ) : (
        <p className="my-1 text-[11.5px]">无额外权限</p>
      )}
    </details>
  );
}

export function BrowserExtensions({
  onOpenPage,
  onInternal,
  onConfirm,
  embedded = false,
}: BrowserExtensionsProps) {
  const queryClient = useQueryClient();
  const browserCapabilities = useWorkspaceStore((state) => state.browser.capabilities);
  const supportsInternalPages = browserCapabilities?.internalPages !== false;
  const supportsExtensions = browserCapabilities?.extensions !== false;
  const [actionError, setActionError] = useState("");
  const [busy, setBusy] = useState("");
  const [preview, setPreview] = useState<ExtensionPreview | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const alive = useRef(true);
  const pending = useRef<string | null>(null);
  const connection = useRef(getClientContext().connection_id);

  const extensionsKey = [...queryKeys.browser.all(), "extensions"] as const;

  const {
    data: items = null,
    error: listError,
    isFetching,
    refetch,
  } = useQuery({
    queryKey: extensionsKey,
    queryFn: async () => {
      const result = await api<ExtensionsListResponse>("/browser/extensions", { mode: "list" });
      return result.items;
    },
    staleTime: 0,
    retry: false,
  });

  useEffect(() => {
    alive.current = true;
    const conn = connection.current;
    return () => {
      alive.current = false;
      if (pending.current && getClientContext().connection_id === conn) {
        void api("/browser/extensions", { mode: "cancel", session: pending.current }).catch(
          () => {},
        );
      }
    };
  }, []);

  const setItems = (nextItems: BrowserExtensionItem[]) => {
    queryClient.setQueryData(extensionsKey, nextItems);
  };

  const select = async (event: ChangeEvent<HTMLInputElement>) => {
    const selected = event.target.files?.[0];
    event.target.value = "";
    if (!selected) return;
    if (selected.size > 32 << 20) {
      setActionError("扩展 ZIP 不能超过 32 MB");
      return;
    }
    setBusy("upload");
    setActionError("");
    try {
      const result = await uploadFile<ExtensionPreview>("/browser/extensions/upload", selected);
      if (!alive.current) {
        if (getClientContext().connection_id === connection.current) {
          await api("/browser/extensions", { mode: "cancel", session: result.session });
        }
        return;
      }
      pending.current = result.session;
      setPreview(result);
    } catch (err) {
      if (alive.current) setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      if (alive.current) setBusy("");
    }
  };

  const actionMutation = useMutation({
    mutationFn: async ({ mode, id }: { mode: string; id?: string }) =>
      api<ExtensionsListResponse>("/browser/extensions", {
        mode,
        id,
        ...(mode === "install" && preview ? { session: preview.session } : {}),
      }),
    onSuccess: async (result, variables) => {
      if (variables.mode === "install" || variables.mode === "cancel") {
        pending.current = null;
        setPreview(null);
      }
      if (result.native) await onInternal("extensions", result.id);
      else if (result.id && result.url) await onOpenPage(result);
      else if (result.items) setItems(result.items);
    },
    onError: (err) => {
      setActionError(err instanceof Error ? err.message : String(err));
    },
    onSettled: () => {
      setBusy("");
    },
  });

  const act = async (mode: string, id?: string) => {
    if (busy) return;
    if (
      mode === "remove" &&
      !(await onConfirm({
        title: "移除此扩展？",
        body: "移除后需重新上传 ZIP 包恢复。",
        confirm: "移除扩展",
        danger: true,
      }))
    ) {
      return;
    }
    setBusy(id || mode);
    setActionError("");
    actionMutation.mutate({ mode, id });
  };

  const cancel = async () => {
    if (!preview) return;
    setBusy("cancel");
    setActionError("");
    try {
      await api("/browser/extensions", { mode: "cancel", session: preview.session });
      pending.current = null;
      setPreview(null);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy("");
    }
  };

  const error = actionError || (listError instanceof Error ? listError.message : "");

  return (
    <div className={`browser-extensions ${embedded ? "px-5 py-4 space-y-3" : "space-y-3"}`}>
      {/* Top action bar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs text-[var(--tone-ink-muted)] font-sans tone-tabular tabular-nums">
          {items === null ? "正在读取扩展…" : `已安装 ${items.length} 个扩展`}
        </span>
        <div className="flex items-center flex-wrap gap-1.5">
          {supportsExtensions && (
            <>
              <button
                type="button"
                className={`${BTN_SM_PRIMARY} h-8 px-3`}
                disabled={Boolean(busy || preview)}
                onClick={() => file.current?.click()}
              >
                <Upload size={13} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                <span>添加 ZIP 扩展</span>
              </button>
              <button
                type="button"
                className={`${BTN_QUIET} h-8 px-2.5`}
                onClick={() =>
                  void onOpenPage({ url: "https://chromewebstore.google.com/", kind: "web" })
                }
              >
                <ExternalLink size={12.5} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                <span>扩展商店</span>
              </button>
            </>
          )}
          {supportsInternalPages && (
            <button
              type="button"
              className={`${BTN_QUIET} h-8 px-2.5`}
              onClick={() => void onInternal("extensions")}
            >
              <ExternalLink size={12.5} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
              <span>Chromium 管理页</span>
            </button>
          )}
          {supportsExtensions && (
            <button
              type="button"
              className={`${BTN_ICON} tone-glass-lens tone-glass-interactive w-8 h-8 min-h-8 rounded-md`}
              aria-label="刷新扩展"
              title="刷新扩展列表"
              disabled={Boolean(busy)}
              onClick={() => {
                setActionError("");
                void refetch();
              }}
            >
              <RefreshCw
                size={13.5}
                strokeWidth={TONE_ICON_STROKE}
                className={isFetching ? "spin" : ""}
                aria-hidden="true"
              />
            </button>
          )}
        </div>
      </div>

      {!supportsExtensions && (
        <p className="text-xs text-[var(--tone-ink-muted)] m-0">当前浏览器模式暂不支持 ZIP 扩展</p>
      )}

      <input
        ref={file}
        type="file"
        accept=".zip,application/zip"
        hidden
        onChange={select}
        aria-label="选择扩展 ZIP"
      />

      {error && (
        <div className={`${ERROR_BANNER} mt-0`} role="alert">
          {error}
        </div>
      )}

      {busy === "upload" && (
        <p role="status" className="text-xs text-[var(--tone-ink-muted)] m-0">
          正在读取并校验扩展包…
        </p>
      )}

      {/* Pending install confirmation card */}
      {preview && (
        <section
          className="extension-install-preview rounded-xl border border-[var(--tone-accent-border)] bg-[var(--tone-accent-soft)]/50 p-4 space-y-2.5"
          aria-label="确认扩展安装"
        >
          <div className="flex items-center justify-between gap-2">
            <h4 className="m-0 text-sm font-semibold text-[var(--tone-ink)]">
              确认安装 {preview.name}
            </h4>
            {preview.version && (
              <span className="px-2 py-0.5 rounded-full bg-[var(--tone-bg-surface)] border border-[var(--tone-border)] text-[11px] font-sans tone-tabular tabular-nums text-[var(--tone-ink-muted)]">
                v{preview.version}
              </span>
            )}
          </div>
          {preview.description && (
            <p className="m-0 text-xs text-[var(--tone-ink-muted)] leading-relaxed">
              {preview.description}
            </p>
          )}
          <Permissions item={preview} expanded />
          <div className="flex items-center gap-2 pt-1">
            <button
              type="button"
              className={`${BTN_SM_PRIMARY} h-8 px-3.5`}
              disabled={Boolean(busy)}
              onClick={() => void act("install")}
            >
              安装扩展
            </button>
            <button
              type="button"
              className={`${BTN_QUIET} h-8 px-3`}
              disabled={Boolean(busy)}
              onClick={() => void cancel()}
            >
              取消
            </button>
          </div>
        </section>
      )}

      {/* Installed extensions list */}
      {items === null && !error ? (
        <div className="space-y-2">
          <div className="h-14 w-full rounded-lg dh-skeleton" />
        </div>
      ) : items?.length === 0 ? (
        <div className="extension-empty flex flex-col items-center justify-center gap-1.5 py-7 px-4 rounded-xl border border-dashed border-[var(--tone-glass-nested-border)] bg-[var(--tone-glass-nested-bg)] text-center text-[var(--tone-ink-muted)]">
          <Puzzle
            size={19}
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
            className="opacity-60"
            aria-hidden="true"
          />
          <strong className="text-xs font-medium text-[var(--tone-ink)]">暂无已安装扩展</strong>
          <span className="text-[11.5px] text-[var(--tone-ink-faint)]">
            支持导入 Chrome 扩展 ZIP 包，自动隔离在当前账号分区内运行
          </span>
        </div>
      ) : (
        <div className="rounded-xl border border-[var(--tone-glass-nested-border)] bg-[var(--tone-glass-nested-bg)] divide-y divide-[var(--tone-glass-nested-border)] overflow-hidden">
          {items?.map((item) => (
            <article className="extension-item px-4 py-3.5 bg-transparent" key={item.id}>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    <strong className="text-[13.5px] font-medium text-[var(--tone-ink)]">
                      {item.name}
                    </strong>
                    {item.version && (
                      <span className="px-1.5 py-px rounded-xs bg-[var(--tone-bg-subtle)] border border-[var(--tone-border-subtle)] text-[10.5px] font-sans tone-tabular tabular-nums text-[var(--tone-ink-muted)]">
                        v{item.version}
                      </span>
                    )}
                  </div>
                  {item.description && (
                    <p className="m-0 text-xs text-[var(--tone-ink-muted)] leading-relaxed">
                      {item.description}
                    </p>
                  )}
                  {item.error && (
                    <p role="alert" className="m-0 text-xs text-[var(--tone-danger-ink)]">
                      {item.error}
                    </p>
                  )}
                  <Permissions item={item} />
                </div>

                <div className="flex items-center gap-2 flex-none pt-0.5">
                  <ToneSwitch
                    aria-label={`启用 ${item.name}`}
                    checked={Boolean(item.enabled)}
                    disabled={Boolean(busy) || item.mayDisable === false}
                    onCheckedChange={() => void act(item.enabled ? "disable" : "enable", item.id)}
                  />
                </div>
              </div>

              <div className="mt-2.5 pt-2 border-t border-[var(--tone-border-subtle)] flex items-center justify-between flex-wrap gap-2">
                <span className="text-[11px] text-[var(--tone-ink-faint)] font-mono truncate max-w-[260px]">
                  {item.id}
                </span>
                <div className="flex items-center gap-1.5">
                  {item.optionsUrl && (
                    <button
                      type="button"
                      className={`${BTN_QUIET} h-7 px-2.5`}
                      disabled={Boolean(busy) || !item.enabled}
                      onClick={() => void act("options", item.id)}
                    >
                      <SlidersHorizontal
                        size={12}
                        strokeWidth={TONE_ICON_STROKE}
                        aria-hidden="true"
                      />
                      <span>扩展选项</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className={
                      item.managed ? `${BTN_QUIET_DANGER} h-7 px-2.5` : `${BTN_QUIET} h-7 px-2.5`
                    }
                    disabled={Boolean(busy) || item.mayDisable === false}
                    onClick={() => void act("remove", item.id)}
                  >
                    <Trash2 size={12} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                    <span>{item.managed ? "移除" : "管理"}</span>
                  </button>
                </div>
              </div>
            </article>
          ))}
        </div>
      )}
    </div>
  );
}
