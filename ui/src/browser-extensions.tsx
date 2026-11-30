import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, Puzzle, RefreshCw, Trash2, Upload } from "lucide-react";
import { type ChangeEvent, useEffect, useRef, useState } from "react";
import { api, uploadFile } from "./api";
import { queryKeys } from "./api/query-client";
import { BTN_BASE, BTN_PRIMARY } from "./panel-ui";
import { getClientContext } from "./stores";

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
      <summary className="cursor-[var(--control-cursor,default)] text-strong py-0.5 tabular-nums">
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

export function BrowserExtensions({ onOpenPage, onInternal, onConfirm }: BrowserExtensionsProps) {
  const queryClient = useQueryClient();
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
        body: "扩展将从 LadyBox 浏览器中移除，且不可撤销（如需恢复请重新上传扩展包）。",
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
