import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Download,
  ExternalLink,
  FolderInput,
  Puzzle,
  RefreshCw,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { type ChangeEvent, useEffect, useRef, useState } from "react";
import { api, uploadFile } from "./api";
import { queryKeys } from "./api/query-client";
import { InlineSelect } from "./inline-select";
import { BTN_BASE, BTN_ICON, BTN_PRIMARY } from "./panel-ui";
import { assertConnection, getClientContext } from "./stores";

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

interface LocalExtensionCandidate {
  id: string;
  name: string;
  version?: string;
  compatible?: boolean;
  enabled?: boolean;
  state_known?: boolean;
  identity_preserved?: boolean;
  permissions?: string[];
  hostPermissions?: string[];
}

interface LocalBrowserProfile {
  id: string;
  browser: string;
  name: string;
  extensions: LocalExtensionCandidate[];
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
}

export interface BrowserExtensionsProps {
  onOpenPage: (page: { url?: string; kind?: string; id?: string }) => Promise<unknown> | unknown;
  onInternal: (mode: string, id?: string) => Promise<unknown> | unknown;
  onConfirm: (options: ConfirmExtensionOptions) => Promise<boolean>;
}

const PILL_BTN_CLASS =
  "inline-flex items-center justify-center gap-1.5 px-3.5 py-[5px] min-h-control-md text-sm font-[450] border border-ds-card-border rounded-pill bg-paper text-ink whitespace-nowrap cursor-[var(--control-cursor,default)] hover:enabled:bg-hover hover:enabled:border-line disabled:opacity-45 disabled:cursor-default focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-1";

const PILL_PRIMARY_CLASS =
  "primary inline-flex items-center justify-center gap-1.5 px-3.5 py-[5px] min-h-control-md text-sm font-medium border border-button rounded-pill bg-button text-button-ink whitespace-nowrap cursor-[var(--control-cursor,default)] hover:enabled:bg-[color-mix(in_srgb,var(--button)_86%,var(--button-ink))] hover:enabled:border-transparent disabled:opacity-100 disabled:bg-[color-mix(in_srgb,var(--button)_14%,var(--chrome))] disabled:border-[color-mix(in_srgb,var(--button)_22%,var(--line))] disabled:text-[color-mix(in_srgb,var(--ink)_70%,var(--paper))] disabled:cursor-default focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-1";

const CARD_CLASS = "border border-ds-card-border rounded-lg bg-ds-card px-4 py-3.5 mt-2.5 min-w-0";

function Permissions({
  item,
  expanded = false,
}: {
  item: { permissions?: string[]; hostPermissions?: string[] };
  expanded?: boolean;
}) {
  const permissions = [...(item.permissions || []), ...(item.hostPermissions || [])];
  return (
    <details
      className="extension-permissions my-2 text-muted text-[11.5px]"
      open={expanded || undefined}
    >
      <summary className="cursor-pointer text-strong py-0.5">
        权限与网站访问{permissions.length ? `（${permissions.length}）` : ""}
      </summary>
      {permissions.length ? (
        <ul className="my-1.5 pl-[18px] max-h-[150px] overflow-auto break-words leading-[1.5] list-disc">
          {permissions.map((value) => (
            <li key={value}>{value}</li>
          ))}
        </ul>
      ) : (
        <p>未声明额外权限。</p>
      )}
    </details>
  );
}

interface LocalExtensionImportProps {
  existing: BrowserExtensionItem[];
  onUpdated: (items: BrowserExtensionItem[]) => void;
  onClose: () => void;
}

function LocalExtensionImport({ existing, onUpdated, onClose }: LocalExtensionImportProps) {
  const [selectedProfileId, setSelectedProfileId] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [results, setResults] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [mutationError, setMutationError] = useState("");
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const { data: profilesData, error: profilesError } = useQuery({
    queryKey: [...queryKeys.client.all(), "browser-extensions"],
    queryFn: () => api<{ profiles: LocalBrowserProfile[] }>("/client/browser-extensions"),
    retry: false,
  });

  const profiles = profilesData?.profiles ?? null;
  const profileID =
    selectedProfileId && profiles?.some((p) => p.id === selectedProfileId)
      ? selectedProfileId
      : profiles?.[0]?.id || "";
  const profile = profiles?.find((item) => item.id === profileID);
  const installed = new Set(existing.map((item) => item.source).filter(Boolean));
  const completed = Object.values(results).some((value) => value.startsWith("已导入"));
  const eligible = (item: LocalExtensionCandidate) =>
    Boolean(item.compatible) && !installed.has(`${profileID}:${item.id}`);
  const importCount =
    profile?.extensions.filter((item) => selected.has(item.id) && eligible(item)).length || 0;

  const choose = (value: string) => {
    setSelectedProfileId(value);
    setSelected(new Set());
    setResults({});
    setMutationError("");
  };

  const importSelected = async () => {
    if (busy || !profile) return;
    const connection = getClientContext().connection_id;
    setBusy(true);
    setMutationError("");
    for (const item of profile.extensions.filter((ext) => selected.has(ext.id) && eligible(ext))) {
      let pending: { session: string } | null = null;
      try {
        assertConnection(connection);
        if (!alive.current) break;
        setResults((previous) => ({ ...previous, [item.id]: "正在导入…" }));
        const response = await fetch("/api/client/browser-extensions", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ profile: profileID, id: item.id, version: item.version }),
        });
        if (!response.ok) throw new Error((await response.text()).trim());
        const file = new File([await response.blob()], `${item.id}.zip`, {
          type: "application/zip",
        });
        assertConnection(connection);
        if (!alive.current) break;
        pending = await uploadFile<{ session: string }>("/browser/extensions/upload", file);
        assertConnection(connection);
        if (!alive.current) throw new Error("导入已停止");
        const next = await api<ExtensionsListResponse>("/browser/extensions", {
          mode: "install",
          session: pending.session,
          target: `${profileID}:${item.id}`,
          enabled: item.state_known && item.enabled,
        });
        pending = null;
        if (alive.current) {
          onUpdated(next.items);
          setResults((previous) => ({
            ...previous,
            [item.id]: item.state_known && item.enabled ? "已导入并启用" : "已导入，保持停用",
          }));
        }
      } catch (err) {
        if (pending && getClientContext().connection_id === connection) {
          await api("/browser/extensions", {
            mode: "cancel",
            session: pending.session,
          }).catch(() => {});
        }
        const msg = err instanceof Error ? err.message : String(err);
        if (alive.current) {
          setResults((previous) => ({ ...previous, [item.id]: `导入失败：${msg}` }));
        }
        if (getClientContext().connection_id !== connection) break;
      }
    }
    if (alive.current) setBusy(false);
  };

  const error = mutationError || (profilesError instanceof Error ? profilesError.message : "");

  return (
    <section className={`extension-import ${CARD_CLASS}`} aria-label="从本机导入扩展">
      <div className="browser-setting-heading flex items-center justify-between gap-2.5 mt-0 mb-2">
        <h3 className="text-base font-[550] m-0 text-strong">从本机浏览器导入</h3>
        <button
          type="button"
          className={BTN_ICON}
          aria-label="关闭本机导入"
          disabled={busy}
          onClick={onClose}
        >
          <X size={16} />
        </button>
      </div>
      {error && (
        <p className="browser-settings-error text-danger text-sm my-1" role="alert">
          {error}
        </p>
      )}
      {!profiles && !error && <p role="status">正在查找本机浏览器配置…</p>}
      {profiles?.length === 0 && <p>未找到 Edge、Chrome、Brave 或 Chromium 的扩展配置。</p>}
      {Boolean(profiles?.length) && (
        <>
          <div className="browser-setting-field grid gap-[5px] min-w-0 text-sm font-[550]">
            <span>本机浏览器配置</span>
            <InlineSelect
              aria-label="本机浏览器配置"
              value={profileID}
              disabled={busy}
              onValueChange={choose}
            >
              {profiles?.map((item) => (
                <option value={item.id} key={item.id}>
                  {item.browser} · {item.name}
                </option>
              ))}
            </InlineSelect>
          </div>
          <div className="extension-import-actions flex items-center justify-between flex-wrap gap-2 my-2.5">
            <button
              type="button"
              className={PILL_BTN_CLASS}
              disabled={busy}
              onClick={() =>
                setSelected(
                  new Set(profile?.extensions.filter(eligible).map((item) => item.id) || []),
                )
              }
            >
              选择全部兼容扩展
            </button>
            {completed && !busy && !importCount ? (
              <button type="button" className={PILL_PRIMARY_CLASS} onClick={onClose}>
                完成并关闭
              </button>
            ) : (
              <button
                type="button"
                className={PILL_PRIMARY_CLASS}
                disabled={busy || !importCount}
                onClick={() => void importSelected()}
              >
                <Download size={15} />
                {busy ? "正在导入…" : `导入所选扩展（${importCount}）`}
              </button>
            )}
          </div>
          {!profile?.extensions.length && <p>此配置没有可读取的扩展。</p>}
          {profile?.extensions.map((item) => (
            <article
              className="extension-import-row border-t border-line pt-2.5 mt-2.5"
              key={item.id}
            >
              <label className="flex items-start flex-wrap gap-1.5 break-words">
                <input
                  type="checkbox"
                  className="accent-focus w-3.5 h-3.5 flex-none mt-0.5"
                  disabled={busy || !eligible(item)}
                  checked={selected.has(item.id)}
                  onChange={(event) =>
                    setSelected((previous) => {
                      const next = new Set(previous);
                      if (event.target.checked) next.add(item.id);
                      else next.delete(item.id);
                      return next;
                    })
                  }
                />
                <strong className="text-strong">{item.name}</strong>
                <span className="text-muted text-xs">{item.version}</span>
              </label>
              <p
                className="extension-import-state mb-1.5 text-muted text-sm"
                role={results[item.id] ? "status" : undefined}
              >
                {results[item.id] ||
                  (!item.compatible
                    ? "不支持此扩展版本，仅支持 Manifest V3"
                    : installed.has(`${profileID}:${item.id}`)
                      ? "已导入"
                      : !item.state_known
                        ? "未能读取启停状态，导入后停用"
                        : item.enabled
                          ? "本机已启用"
                          : "本机已停用")}
              </p>
              {item.compatible && !item.identity_preserved && (
                <p className="mb-1.5 text-muted text-xs">
                  此扩展的标识可能变化，依赖浏览器身份或授权的功能可能需要重新配置。
                </p>
              )}
              <Permissions item={item} />
            </article>
          ))}
        </>
      )}
    </section>
  );
}

export function BrowserExtensions({ onOpenPage, onInternal, onConfirm }: BrowserExtensionsProps) {
  const queryClient = useQueryClient();
  const [actionError, setActionError] = useState("");
  const [busy, setBusy] = useState("");
  const [preview, setPreview] = useState<ExtensionPreview | null>(null);
  const [importing, setImporting] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  const alive = useRef(true);
  const pending = useRef<string | null>(null);
  const connection = useRef(getClientContext().connection_id);

  const extensionsKey = [...queryKeys.browser.all(), "extensions"] as const;

  const {
    data: items = null,
    error: listError,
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
        body: "扩展将从 Lady Box 浏览器中移除。本机 Edge 或 Chrome 中的扩展保持原状。",
        confirm: "移除扩展",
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
    <div className="browser-extensions">
      <div className="browser-setting-actions flex items-center flex-wrap gap-2">
        <button
          type="button"
          className={PILL_PRIMARY_CLASS}
          disabled={Boolean(busy || preview)}
          onClick={() => file.current?.click()}
        >
          <Upload size={14} />
          添加 ZIP 扩展
        </button>
        <button
          type="button"
          className={PILL_BTN_CLASS}
          disabled={Boolean(busy || preview)}
          onClick={() => setImporting(true)}
        >
          <FolderInput size={14} />
          从本机导入
        </button>
        <button
          type="button"
          className={PILL_BTN_CLASS}
          aria-label="刷新扩展"
          disabled={Boolean(busy)}
          onClick={() => {
            setActionError("");
            void refetch();
          }}
        >
          <RefreshCw size={14} />
        </button>
      </div>
      <input
        ref={file}
        type="file"
        accept=".zip,application/zip"
        hidden
        onChange={select}
        aria-label="选择扩展 ZIP"
      />
      {error && (
        <p className="browser-settings-error text-danger text-sm my-1" role="alert">
          {error}
        </p>
      )}
      {busy === "upload" && <p role="status">正在读取扩展包…</p>}
      {preview && (
        <section className={`extension-install-preview ${CARD_CLASS}`} aria-label="确认扩展安装">
          <h3 className="text-base font-[550] m-0 text-strong">确认安装 {preview.name}</h3>
          <p>版本 {preview.version}</p>
          {preview.description && <p>{preview.description}</p>}
          <Permissions item={preview} expanded />
          <div className="browser-setting-actions flex items-center flex-wrap gap-2">
            <button
              type="button"
              className={PILL_PRIMARY_CLASS}
              disabled={Boolean(busy)}
              onClick={() => void act("install")}
            >
              安装扩展
            </button>
            <button
              type="button"
              className={PILL_BTN_CLASS}
              disabled={Boolean(busy)}
              onClick={() => void cancel()}
            >
              取消
            </button>
          </div>
        </section>
      )}
      {importing && (
        <LocalExtensionImport
          existing={items || []}
          onUpdated={setItems}
          onClose={() => setImporting(false)}
        />
      )}
      <div className="browser-setting-heading flex items-center justify-between gap-2.5 mt-3 mb-2">
        <h3 className="text-base font-[550] m-0 text-strong">
          已安装的扩展{items ? `（${items.length}）` : ""}
        </h3>
      </div>
      {items === null && !error ? (
        <p role="status">正在读取扩展…</p>
      ) : items?.length === 0 ? (
        <div className="extension-empty grid justify-items-start gap-1.5 px-3.5 py-4 border border-dashed border-ds-card-border rounded-lg text-muted">
          <Puzzle size={20} />
          <strong className="text-strong text-base">暂无扩展</strong>
        </div>
      ) : (
        items?.map((item) => (
          <article className={`extension-item ${CARD_CLASS}`} key={item.id}>
            <div className="browser-setting-heading flex items-center justify-between flex-wrap gap-2.5 mt-0 mb-2">
              <div className="min-w-0 break-words">
                <strong className="text-strong">{item.name}</strong>
                <span className="extension-version inline-block ml-1.5 text-muted text-xs">
                  {item.version}
                </span>
              </div>
              <label className="extension-enable inline-flex items-center gap-1.5 text-muted text-[11.5px] whitespace-nowrap">
                <input
                  type="checkbox"
                  className="accent-focus w-3.5 h-3.5 flex-none"
                  aria-label={`启用 ${item.name}`}
                  checked={Boolean(item.enabled)}
                  disabled={Boolean(busy) || item.mayDisable === false}
                  onChange={() => void act(item.enabled ? "disable" : "enable", item.id)}
                />
                {item.enabled ? "已启用" : "已停用"}
              </label>
            </div>
            {item.description && <p>{item.description}</p>}
            {item.error && (
              <p role="alert" className="browser-settings-error text-danger">
                {item.error}
              </p>
            )}
            <Permissions item={item} />
            <div className="extension-item-footer flex items-center justify-between flex-wrap gap-2">
              <span className="text-xs text-muted break-words">{item.id}</span>
              <div className="browser-setting-actions flex items-center flex-wrap gap-2">
                {item.optionsUrl && (
                  <button
                    type="button"
                    className={PILL_BTN_CLASS}
                    disabled={Boolean(busy) || !item.enabled}
                    onClick={() => void act("options", item.id)}
                  >
                    扩展选项
                  </button>
                )}
                <button
                  type="button"
                  className={PILL_BTN_CLASS}
                  disabled={Boolean(busy) || item.mayDisable === false}
                  onClick={() => void act("remove", item.id)}
                >
                  <Trash2 size={14} />
                  {item.managed ? "移除" : "管理"}
                </button>
              </div>
            </div>
          </article>
        ))
      )}
      <div className="browser-settings-links flex items-center flex-wrap gap-2 border-t border-ds-hairline pt-3 mt-3.5">
        <button
          type="button"
          className={`${PILL_BTN_CLASS} text-strong`}
          onClick={() => void onInternal("extensions")}
        >
          <ExternalLink size={15} />
          Chromium 扩展管理
        </button>
        <button
          type="button"
          className={`${PILL_BTN_CLASS} text-strong`}
          onClick={() =>
            void onOpenPage({ url: "https://chromewebstore.google.com/", kind: "web" })
          }
        >
          <ExternalLink size={15} />
          打开扩展商店
        </button>
      </div>
      <span className="hidden" data-marker={`${BTN_BASE} ${BTN_PRIMARY}`} />
    </div>
  );
}
