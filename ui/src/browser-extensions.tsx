import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, Puzzle, RefreshCw, SlidersHorizontal, Trash2, Upload } from "lucide-react";
import { type ChangeEvent, useEffect, useRef, useState } from "react";
import { api, uploadFile, writeClipboard } from "./api";
import { queryKeys } from "./api/query-client";
import {
  TONE_ICON_STROKE,
  ToneAlert,
  ToneBadge,
  ToneButton,
  ToneCopyButton,
  ToneEmptyState,
  ToneSkeleton,
  ToneSwitch,
} from "./components/tone";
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
      className="extension-permissions mt-2 text-xs text-[var(--tone-ink-muted)]"
      open={expanded || undefined}
    >
      <summary className="tone-tabular tone-focus cursor-[var(--control-cursor,pointer)] rounded py-0.5 font-sans text-[var(--tone-ink-muted)] tabular-nums select-none hover:text-[var(--tone-ink)]">
        权限与网站访问{permissions.length ? `（${permissions.length}）` : ""}
      </summary>
      {permissions.length ? (
        <ul className="tone-scrollbar my-1.5 max-h-[140px] list-disc overflow-auto pl-4 text-xs leading-[1.55] break-words">
          {permissions.map((value) => (
            <li key={value}>{value}</li>
          ))}
        </ul>
      ) : (
        <p className="my-1 text-xs">无额外权限</p>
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
    <div className={`browser-extensions ${embedded ? "space-y-3 px-5 py-4" : "space-y-3"}`}>
      {/* Top action bar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="tone-tabular font-sans text-xs text-[var(--tone-ink-muted)] tabular-nums">
          {items === null ? "正在读取扩展…" : `已安装 ${items.length} 个扩展`}
        </span>
        <div className="flex flex-wrap items-center gap-1.5">
          {supportsExtensions && (
            <>
              <ToneButton
                variant="primary"
                size="sm"
                className="h-8 px-3 text-xs"
                disabled={Boolean(busy || preview)}
                onClick={() => file.current?.click()}
              >
                <Upload size={13} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                <span>添加 ZIP 扩展</span>
              </ToneButton>
              <ToneButton
                variant="secondary"
                size="sm"
                className="h-8 px-2.5 text-xs"
                onClick={() =>
                  void onOpenPage({ url: "https://chromewebstore.google.com/", kind: "web" })
                }
              >
                <ExternalLink size={12.5} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                <span>扩展商店</span>
              </ToneButton>
            </>
          )}
          {supportsInternalPages && (
            <ToneButton
              variant="secondary"
              size="sm"
              className="h-8 px-2.5 text-xs"
              onClick={() => void onInternal("extensions")}
            >
              <ExternalLink size={12.5} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
              <span>Chromium 管理页</span>
            </ToneButton>
          )}
          {supportsExtensions && (
            <ToneButton
              variant="outline"
              size="icon-sm"
              className="h-8 w-8 rounded-md"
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
            </ToneButton>
          )}
        </div>
      </div>

      {!supportsExtensions && (
        <p className="m-0 text-xs text-[var(--tone-ink-muted)]">当前浏览器模式暂不支持 ZIP 扩展</p>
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
        <ToneAlert tone="danger" className="text-xs">
          {error}
        </ToneAlert>
      )}

      {busy === "upload" && (
        <ToneAlert tone="info" className="text-xs">
          正在读取并校验扩展包…
        </ToneAlert>
      )}

      {/* Pending install confirmation card */}
      {preview && (
        <section
          className="extension-install-preview space-y-2.5 rounded-xl border border-[var(--tone-accent-border)] bg-[var(--tone-accent-soft)]/50 p-4"
          aria-label="确认扩展安装"
        >
          <div className="flex items-center justify-between gap-2">
            <h4 className="m-0 text-sm font-semibold text-[var(--tone-ink)]">
              确认安装 {preview.name}
            </h4>
            {preview.version && (
              <ToneBadge tone="neutral" variant="outline" className="rounded-full">
                v{preview.version}
              </ToneBadge>
            )}
          </div>
          {preview.description && (
            <p className="m-0 text-xs leading-relaxed text-[var(--tone-ink-muted)]">
              {preview.description}
            </p>
          )}
          <Permissions item={preview} expanded />
          <div className="flex items-center gap-2 pt-1">
            <ToneButton
              variant="primary"
              size="sm"
              className="h-8 px-3.5 text-xs"
              disabled={Boolean(busy)}
              onClick={() => void act("install")}
            >
              安装扩展
            </ToneButton>
            <ToneButton
              variant="outline"
              size="sm"
              className="h-8 px-3 text-xs"
              disabled={Boolean(busy)}
              onClick={() => void cancel()}
            >
              取消
            </ToneButton>
          </div>
        </section>
      )}

      {/* Installed extensions list */}
      {items === null && !error ? (
        <ToneSkeleton variant="card" />
      ) : items?.length === 0 ? (
        <ToneEmptyState
          compact
          icon={<Puzzle size={19} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />}
          title="暂无已安装扩展"
          description="支持导入 Chrome 扩展 ZIP 包，自动隔离在当前账号分区内运行"
          className="extension-empty"
        />
      ) : (
        <div className="divide-y divide-[var(--tone-border-subtle)] overflow-hidden rounded-xl border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]">
          {items?.map((item) => (
            <article className="extension-item bg-transparent px-4 py-3.5" key={item.id}>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <strong className="text-[13.5px] font-medium text-[var(--tone-ink)]">
                      {item.name}
                    </strong>
                    {item.version && (
                      <ToneBadge tone="neutral" variant="soft">
                        v{item.version}
                      </ToneBadge>
                    )}
                  </div>
                  {item.description && (
                    <p className="m-0 text-xs leading-relaxed text-[var(--tone-ink-muted)]">
                      {item.description}
                    </p>
                  )}
                  {item.error && (
                    <ToneAlert tone="danger" className="px-2.5 py-1.5 text-xs">
                      {item.error}
                    </ToneAlert>
                  )}
                  <Permissions item={item} />
                </div>

                <div className="flex flex-none items-center gap-2 pt-0.5">
                  <ToneSwitch
                    aria-label={`启用 ${item.name}`}
                    checked={Boolean(item.enabled)}
                    disabled={Boolean(busy) || item.mayDisable === false}
                    onCheckedChange={() => void act(item.enabled ? "disable" : "enable", item.id)}
                  />
                </div>
              </div>

              <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--tone-border-subtle)] pt-2">
                <div className="inline-flex max-w-[280px] items-center gap-1">
                  <span className="truncate font-mono text-xs text-[var(--tone-ink-faint)]">
                    {item.id}
                  </span>
                  <ToneCopyButton
                    value={item.id}
                    variant="ghost"
                    size="icon-sm"
                    onCopied={() => {
                      void writeClipboard(item.id).catch(() => {});
                    }}
                    className="h-5 w-5 rounded-sm text-[var(--tone-ink-faint)] hover:text-[var(--tone-ink)] [&_svg]:size-3"
                  />
                </div>
                <div className="flex items-center gap-1.5">
                  {item.optionsUrl && (
                    <ToneButton
                      variant="outline"
                      size="xs"
                      className="h-7 px-2.5 text-xs"
                      disabled={Boolean(busy) || !item.enabled}
                      onClick={() => void act("options", item.id)}
                    >
                      <SlidersHorizontal
                        size={12}
                        strokeWidth={TONE_ICON_STROKE}
                        aria-hidden="true"
                      />
                      <span>扩展选项</span>
                    </ToneButton>
                  )}
                  <ToneButton
                    variant={item.managed ? "soft-danger" : "outline"}
                    size="xs"
                    className="h-7 px-2.5 text-xs"
                    disabled={Boolean(busy) || item.mayDisable === false}
                    onClick={() => void act("remove", item.id)}
                  >
                    <Trash2 size={12} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                    <span>{item.managed ? "移除" : "管理"}</span>
                  </ToneButton>
                </div>
              </div>
            </article>
          ))}
        </div>
      )}
    </div>
  );
}
