import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Copy,
  ExternalLink,
  MoreHorizontal,
  Puzzle,
  RefreshCw,
  SlidersHorizontal,
  Trash2,
  Upload,
} from "lucide-react";
import { type ChangeEvent, useEffect, useRef, useState } from "react";
import { api, uploadFile, writeClipboard } from "./api";
import { queryKeys } from "./api/query-client";
import {
  TONE_ICON_STROKE,
  ToneAlert,
  ToneButton,
  ToneCollapsible,
  ToneDropdownMenu,
  type ToneDropdownMenuItem,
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
    <ToneCollapsible
      variant="subtle"
      defaultOpen={expanded}
      className="extension-permissions mt-2 text-xs text-[var(--tone-ink-muted)]"
      triggerClassName="tone-tabular font-sans tabular-nums"
      trigger={`权限与网站访问${permissions.length ? `（${permissions.length}）` : ""}`}
    >
      {permissions.length ? (
        <ul className="tone-scrollbar my-0.5 max-h-[140px] list-disc overflow-auto pl-4 text-xs leading-[1.55] break-words">
          {permissions.map((value) => (
            <li key={value}>{value}</li>
          ))}
        </ul>
      ) : (
        <p className="my-0.5 text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
          无额外权限
        </p>
      )}
    </ToneCollapsible>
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
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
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

  const toolbarMenuItems: ToneDropdownMenuItem[] = [
    ...(supportsExtensions
      ? [
          {
            id: "ext-store",
            label: "扩展商店",
            icon: <ExternalLink size={13} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />,
            onSelect: () =>
              void onOpenPage({ url: "https://chromewebstore.google.com/", kind: "web" }),
          },
        ]
      : []),
    ...(supportsInternalPages
      ? [
          {
            id: "ext-chromium",
            label: "Chromium 管理页",
            icon: <ExternalLink size={13} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />,
            onSelect: () => void onInternal("extensions"),
          },
        ]
      : []),
    ...(supportsExtensions
      ? [
          { type: "separator" as const },
          {
            id: "ext-refresh",
            label: "刷新扩展列表",
            icon: (
              <RefreshCw
                size={13}
                strokeWidth={TONE_ICON_STROKE}
                className={isFetching ? "spin" : ""}
                aria-hidden="true"
              />
            ),
            disabled: Boolean(busy),
            onSelect: () => {
              setActionError("");
              void refetch();
            },
          },
        ]
      : []),
  ];

  return (
    <div className={`browser-extensions ${embedded ? "space-y-3 px-5 py-4" : "space-y-3"}`}>
      {/* Top action bar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="tone-tabular font-sans text-xs text-[var(--tone-ink-muted)] tabular-nums">
          {items === null ? "正在读取扩展…" : `已安装 ${items.length} 个扩展`}
        </span>
        <div className="flex items-center gap-1">
          {supportsExtensions && (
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
          )}
          {toolbarMenuItems.length > 0 && (
            <ToneDropdownMenu
              align="end"
              items={toolbarMenuItems}
              trigger={
                <ToneButton
                  variant="ghost"
                  size="icon-sm"
                  className="h-8 w-8 rounded-[var(--tone-radius-sm)] text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
                  aria-label="更多扩展操作"
                  title="更多扩展操作"
                  disabled={Boolean(busy)}
                >
                  <MoreHorizontal size={14} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                </ToneButton>
              }
            />
          )}
        </div>
      </div>

      {!supportsExtensions && (
        <p className="m-0 text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
          当前浏览器模式暂不支持 ZIP 扩展
        </p>
      )}

      <input
        ref={file}
        type="file"
        accept=".zip,application/zip"
        hidden
        tabIndex={-1}
        aria-hidden="true"
        onChange={select}
      />

      {error && (
        <ToneAlert tone="destructive" className="text-xs">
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
          className="extension-install-preview space-y-2.5 rounded-[var(--tone-radius-lg)] bg-[var(--tone-accent-soft)]/55 p-4"
          aria-label="确认扩展安装"
        >
          <div className="flex items-center justify-between gap-2">
            <h4 className="m-0 text-sm font-semibold text-[var(--tone-ink)]">
              确认安装 {preview.name}
            </h4>
            {preview.version && (
              <span className="font-mono text-xs text-[var(--tone-ink-muted)]">
                v{preview.version}
              </span>
            )}
          </div>
          {preview.description && (
            <p className="m-0 text-[length:var(--tone-text-caption)] leading-relaxed text-[var(--tone-ink-muted)]">
              {preview.description}
            </p>
          )}
          <Permissions item={preview} expanded />
          <div className="flex items-center gap-1.5 pt-1">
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
              variant="ghost"
              size="sm"
              className="h-8 px-3 text-xs text-[var(--tone-ink-muted)]"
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
          className="extension-empty"
        />
      ) : (
        <div
          className={
            embedded
              ? "-mx-5 divide-y divide-[var(--tone-border-subtle)] border-t border-[var(--tone-border-subtle)]"
              : "divide-y divide-[var(--tone-border-subtle)] overflow-hidden rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]"
          }
        >
          {items?.map((item) => {
            const rowMenuItems: ToneDropdownMenuItem[] = [
              ...(item.optionsUrl
                ? [
                    {
                      id: `options-${item.id}`,
                      label: "扩展选项",
                      icon: (
                        <SlidersHorizontal
                          size={13}
                          strokeWidth={TONE_ICON_STROKE}
                          aria-hidden="true"
                        />
                      ),
                      disabled: Boolean(busy) || !item.enabled,
                      onSelect: () => void act("options", item.id),
                    },
                  ]
                : []),
              {
                id: `copy-id-${item.id}`,
                label: "复制扩展 ID",
                icon: <Copy size={13} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />,
                onSelect: () => {
                  void writeClipboard(item.id).catch(() => {});
                },
              },
              { type: "separator" },
              {
                id: `remove-${item.id}`,
                label: item.managed ? "移除扩展" : "管理扩展",
                icon: <Trash2 size={13} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />,
                destructive: Boolean(item.managed),
                disabled: Boolean(busy) || item.mayDisable === false,
                onSelect: () => void act("remove", item.id),
              },
            ];

            const isRowMenuOpen = openMenuId === item.id;

            return (
              <article
                className="extension-item group/ext bg-transparent px-5 py-3.5 transition-colors duration-[var(--tone-dur-instant)] hover:bg-[var(--tone-bg-hover)]/45"
                key={item.id}
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-baseline gap-2">
                      <strong className="text-[13.5px] font-medium text-[var(--tone-ink)]">
                        {item.name}
                      </strong>
                      {item.version && (
                        <span className="font-mono text-xs text-[var(--tone-ink-faint)]">
                          v{item.version}
                        </span>
                      )}
                    </div>
                    {item.description && (
                      <p className="m-0 text-[length:var(--tone-text-caption)] leading-relaxed text-[var(--tone-ink-muted)]">
                        {item.description}
                      </p>
                    )}
                    {item.error && (
                      <ToneAlert tone="destructive" className="px-2.5 py-1.5 text-xs">
                        {item.error}
                      </ToneAlert>
                    )}
                    <Permissions item={item} />
                  </div>

                  <div className="flex flex-none items-center gap-1.5 pt-0.5">
                    <ToneDropdownMenu
                      align="end"
                      open={isRowMenuOpen}
                      onOpenChange={(next) => setOpenMenuId(next ? item.id : null)}
                      items={rowMenuItems}
                      trigger={
                        <ToneButton
                          variant="ghost"
                          size="icon-sm"
                          className={`h-7 w-7 rounded-[var(--tone-radius-sm)] text-[var(--tone-ink-muted)] transition-opacity duration-[var(--tone-dur-instant)] hover:text-[var(--tone-ink)] ${
                            isRowMenuOpen
                              ? "opacity-100"
                              : "tone-hover-reveal opacity-0 group-focus-within/ext:opacity-100 group-hover/ext:opacity-100"
                          }`}
                          aria-label={`更多操作 ${item.name}`}
                          title="更多操作"
                          disabled={Boolean(busy)}
                        >
                          <MoreHorizontal
                            size={14}
                            strokeWidth={TONE_ICON_STROKE}
                            aria-hidden="true"
                          />
                        </ToneButton>
                      }
                    />
                    <ToneSwitch
                      aria-label={`启用 ${item.name}`}
                      checked={Boolean(item.enabled)}
                      disabled={Boolean(busy) || item.mayDisable === false}
                      onCheckedChange={() => void act(item.enabled ? "disable" : "enable", item.id)}
                    />
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
