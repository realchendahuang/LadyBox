import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Folder, FolderPlus, Pencil, Search, Star, Trash2, X } from "lucide-react";
import { type FormEvent, type RefObject, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api } from "./api";
import { queryKeys } from "./api/query-client";
import { InlineSelect } from "./inline-select";
import { Modal } from "./modal";
import { BTN_BASE, BTN_ICON, BTN_MENU_ITEM, BTN_PRIMARY, INPUT_MD } from "./panel-ui";
import { shortcut } from "./platform";
import type { WorkspaceTab } from "./stores";

export interface FavoriteItem {
  id: string;
  title: string;
  url: string;
  folder_id: string;
}

export interface FavoriteFolder {
  id: string;
  title: string;
}

interface FavoritesData {
  items: FavoriteItem[];
  folders: FavoriteFolder[];
}

type EditorDraft =
  | {
      kind: "folder";
      id?: string;
      title: string;
    }
  | {
      kind: "item";
      id?: string;
      title: string;
      url: string;
      folder_id: string;
      newFolder?: string;
    };

export interface BrowserFavoritesProps {
  current?: Pick<WorkspaceTab, "url" | "title" | "kind"> | null;
  ready?: boolean;
  onOpen: (url: string) => Promise<boolean | unknown> | boolean | unknown;
  shortcuts?: boolean;
  menu?: boolean;
  returnFocusRef?: RefObject<HTMLButtonElement | null>;
}

// The saved page is primary, folder context secondary, management actions quiet.
// Reuse paper/strong/muted/line tokens, 8/12/16px spacing and existing modal forms.
export function BrowserFavorites({
  current,
  ready = false,
  onOpen,
  shortcuts = true,
  menu = false,
  returnFocusRef,
}: BrowserFavoritesProps) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [editor, setEditor] = useState<EditorDraft | null>(null);
  const [folder, setFolder] = useState("all");
  const [query, setQuery] = useState("");
  const [mutationError, setMutationError] = useState("");
  const [saving, setSaving] = useState(false);

  const search = useRef<HTMLInputElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const savingRef = useRef(false);

  const favoritesKey = [...queryKeys.browser.all(), "favorites"] as const;
  const {
    data = null,
    error: queryError,
    refetch,
  } = useQuery<FavoritesData>({
    queryKey: favoritesKey,
    queryFn: () => api<FavoritesData>("/favorites"),
    staleTime: 0,
    retry: false,
  });

  const favorite = data?.items.find((item) => item.url === current?.url);
  let canSave = false;
  try {
    if (current?.url) {
      const url = new URL(current.url);
      canSave =
        current.kind === "web" &&
        ["http:", "https:"].includes(url.protocol) &&
        !url.username &&
        !url.password;
    }
  } catch {
    /* Browser internal pages cannot be bookmarked. */
  }

  const addCurrent = () => {
    if (!canSave || !data || !current) return;
    setMutationError("");
    setEditor(
      favorite
        ? { kind: "item", ...favorite }
        : {
            kind: "item",
            title: current.title || current.url || "",
            url: current.url || "",
            folder_id: "",
          },
    );
  };

  const show = () => {
    setOpen(true);
    void refetch();
  };

  const stateRef = useRef({ open, editor, addCurrent, show, shortcuts });
  stateRef.current = { open, editor, addCurrent, show, shortcuts };

  useEffect(() => {
    const add = () => {
      if (stateRef.current.shortcuts) stateRef.current.addCurrent();
    };
    const showList = () => {
      if (stateRef.current.shortcuts) stateRef.current.show();
    };
    const close = () => {
      if (!stateRef.current.editor && !savingRef.current) setOpen(false);
    };
    document.addEventListener("cage-add-favorite", add);
    document.addEventListener("cage-show-favorites", showList);
    document.addEventListener("cage-close-modal", close);
    return () => {
      document.removeEventListener("cage-add-favorite", add);
      document.removeEventListener("cage-show-favorites", showList);
      document.removeEventListener("cage-close-modal", close);
    };
  }, []);

  useEffect(() => {
    if (!open) return undefined;
    search.current?.focus();
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !stateRef.current.editor && !savingRef.current) {
        event.preventDefault();
        setOpen(false);
      }
    };
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("keydown", key);
      (returnFocusRef?.current || toggle.current)?.focus();
    };
  }, [open, returnFocusRef]);

  const mutationFn = useMutation({
    mutationFn: (body: Record<string, unknown>) => api<FavoritesData>("/favorites", body),
    onSuccess: (next) => {
      queryClient.setQueryData(favoritesKey, next);
    },
  });

  const mutateFavorites = async (body: Record<string, unknown>) => {
    return mutationFn.mutateAsync(body);
  };

  const run = async (operation: () => Promise<void>) => {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setMutationError("");
    try {
      await operation();
    } catch (e) {
      setMutationError(e instanceof Error ? e.message : String(e));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const save = (event: FormEvent) => {
    event.preventDefault();
    if (!editor) return;
    const draft = editor;
    void run(async () => {
      if (draft.kind === "folder") {
        await mutateFavorites({
          action: "save_folder",
          id: draft.id || "",
          title: draft.title,
        });
      } else {
        let folderID = draft.folder_id;
        if (draft.newFolder?.trim()) {
          const next = await mutateFavorites({
            action: "save_folder",
            title: draft.newFolder.trim(),
          });
          folderID = next.folders.at(-1)?.id || "";
          setEditor((prev) =>
            prev && prev.kind === "item"
              ? {
                  ...prev,
                  folder_id: folderID,
                  newFolder: "",
                }
              : prev,
          );
        }
        await mutateFavorites({
          action: "save",
          id: draft.id || "",
          title: draft.title,
          url: draft.url,
          folder_id: folderID,
        });
      }
      setEditor(null);
    });
  };

  const remove = (id: string, isFolder = false) =>
    run(async () => {
      await mutateFavorites({ action: isFolder ? "delete_folder" : "delete", id });
      if (isFolder) setFolder("");
      else setEditor(null);
    });

  const error = mutationError || (queryError instanceof Error ? queryError.message : "");
  const visible = (data?.items || []).filter(
    (item) =>
      (folder === "all" || item.folder_id === folder) &&
      `${item.title} ${item.url}`.toLowerCase().includes(query.toLowerCase()),
  );
  const selectedFolder = data?.folders.find((item) => item.id === folder);

  return (
    <>
      <div className="favorites-actions flex items-center gap-0.5 flex-none">
        {current && (
          <button
            type="button"
            className={`${menu ? `${BTN_MENU_ITEM} browser-menu-item` : BTN_ICON} favorite-star ${favorite ? "saved text-accent" : ""}`}
            role={menu ? "menuitem" : undefined}
            aria-label={favorite ? "编辑此页收藏" : "收藏此页"}
            title={shortcut(favorite ? "编辑此页收藏 ⌘D" : "收藏此页 ⌘D")}
            disabled={!canSave || !data}
            onClick={(event) => {
              event.currentTarget.focus();
              addCurrent();
            }}
          >
            <Star size={17} fill={favorite ? "currentColor" : "none"} />
            {menu && <span>{favorite ? "编辑此页收藏" : "收藏此页"}</span>}
          </button>
        )}
        <button
          type="button"
          ref={toggle}
          className={menu ? `${BTN_MENU_ITEM} browser-menu-item` : BTN_ICON}
          role={menu ? "menuitem" : undefined}
          aria-label="收藏夹"
          title={shortcut("收藏夹 ⌘⇧O")}
          aria-expanded={open}
          onClick={() => (open ? setOpen(false) : show())}
        >
          <Folder size={17} />
          {menu && <span>收藏夹</span>}
        </button>
      </div>
      {open &&
        createPortal(
          <>
            <button
              type="button"
              aria-label="关闭收藏夹"
              className="favorites-dismiss fixed inset-0 z-[35] m-0 p-0 border-0 bg-transparent cursor-default"
              onClick={() => {
                if (!saving) setOpen(false);
              }}
            />
            <section
              className="favorites-panel fixed z-[36] right-3 top-[72px] w-[min(340px,calc(100vw-24px))] max-h-[calc(100vh-112px)] flex flex-col border border-line rounded-lg bg-paper shadow-popover p-3 gap-2"
              role="dialog"
              aria-label="收藏夹"
              data-browser-dialog
            >
              <header className="flex items-center gap-1.5">
                <h2 className="m-0 flex-1 text-md font-semibold text-strong">收藏夹</h2>
                <button
                  type="button"
                  className={BTN_ICON}
                  aria-label="新建收藏夹"
                  title="新建收藏夹"
                  disabled={!data || saving}
                  onClick={() => {
                    setMutationError("");
                    setEditor({ kind: "folder", title: "" });
                  }}
                >
                  <FolderPlus size={15} />
                </button>
                <button
                  type="button"
                  className={BTN_ICON}
                  aria-label="关闭收藏夹"
                  onClick={() => setOpen(false)}
                >
                  <X size={15} />
                </button>
              </header>
              <label className="favorites-search flex items-center gap-1.5 bg-chrome border border-line px-2 rounded-sm">
                <Search size={14} className="text-muted shrink-0" />
                <input
                  ref={search}
                  className="w-full min-w-0 min-h-control-md h-control-md border-0 bg-transparent px-0 text-ink text-sm focus-visible:outline-none"
                  aria-label="搜索收藏"
                  placeholder="搜索收藏"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                />
              </label>
              <div className="favorites-folder-select flex gap-1 items-center [&_.inline-select]:flex-1 [&_.inline-select]:min-w-0">
                <InlineSelect
                  aria-label="筛选收藏夹"
                  value={folder}
                  onValueChange={(next) => setFolder(next)}
                >
                  <option value="all">全部收藏</option>
                  <option value="">未分类</option>
                  {data?.folders.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.title}
                    </option>
                  ))}
                </InlineSelect>
                {selectedFolder && (
                  <>
                    <button
                      type="button"
                      className={BTN_ICON}
                      aria-label="重命名收藏夹"
                      title="重命名收藏夹"
                      disabled={saving}
                      onClick={() => {
                        setMutationError("");
                        setEditor({ kind: "folder", ...selectedFolder });
                      }}
                    >
                      <Pencil size={15} />
                    </button>
                    <button
                      type="button"
                      className={BTN_ICON}
                      aria-label="删除收藏夹，收藏移至未分类"
                      title="删除收藏夹，收藏移至未分类"
                      disabled={saving}
                      onClick={() => void remove(folder, true)}
                    >
                      <Trash2 size={15} />
                    </button>
                  </>
                )}
              </div>
              {error && !editor && (
                <div className="favorites-error text-danger text-xs whitespace-normal" role="alert">
                  {error}
                  <button
                    type="button"
                    className={`${BTN_BASE} mt-1.5`}
                    onClick={() => {
                      setMutationError("");
                      void refetch();
                    }}
                  >
                    重试读取
                  </button>
                </div>
              )}
              <div className="favorites-list overflow-y-auto min-h-[72px]">
                {!data && !error && (
                  <p className="favorites-empty py-4 px-2 text-center text-muted text-xs">
                    正在读取收藏…
                  </p>
                )}
                {data && visible.length === 0 && (
                  <div className="favorites-empty py-4 px-2 text-center text-muted text-xs">
                    <Star size={24} className="mx-auto" />
                    <p className="text-strong text-sm mt-2 mb-1">
                      {query ? "没有匹配的收藏" : "暂无收藏"}
                    </p>
                  </div>
                )}
                {visible.map((item) => (
                  <div
                    className="favorite-row flex items-center rounded-sm hover:bg-hover"
                    key={item.id}
                  >
                    <button
                      type="button"
                      className="favorite-link inline-flex items-center border-0 bg-transparent flex-1 min-w-0 px-2 py-[5px] text-left gap-2 cursor-[var(--control-cursor,default)] disabled:opacity-45"
                      disabled={!ready || saving}
                      title={item.url}
                      onClick={() =>
                        void run(async () => {
                          if (await onOpen(item.url)) setOpen(false);
                        })
                      }
                    >
                      <Star size={15} className="shrink-0 text-muted" />
                      <span className="flex-1 min-w-0 grid gap-0.5">
                        <strong className="truncate font-medium text-sm text-strong">
                          {item.title}
                        </strong>
                        <small className="truncate text-xs text-muted">{item.url}</small>
                      </span>
                    </button>
                    <button
                      type="button"
                      className={BTN_ICON}
                      aria-label={`编辑收藏 ${item.title}`}
                      title="编辑收藏"
                      disabled={saving}
                      onClick={() => {
                        setMutationError("");
                        setEditor({ kind: "item", ...item });
                      }}
                    >
                      <Pencil size={14} />
                    </button>
                  </div>
                ))}
              </div>
              {data && (
                <footer className="flex justify-between gap-2 text-muted text-xs">
                  {visible.length} 个收藏<span>保存在此 Lady Box 环境</span>
                </footer>
              )}
            </section>
          </>,
          document.body,
        )}
      {editor &&
        createPortal(
          <div className="favorite-editor [&_.modal-scrim]:z-40" data-browser-dialog>
            <Modal
              title={
                editor.kind === "folder"
                  ? editor.id
                    ? "重命名收藏夹"
                    : "新建收藏夹"
                  : editor.id
                    ? "编辑收藏"
                    : "添加收藏"
              }
              onClose={
                saving
                  ? undefined
                  : () => {
                      setEditor(null);
                      setMutationError("");
                    }
              }
              footer={
                <>
                  {editor.kind === "item" && editor.id && (
                    <button
                      type="button"
                      className={`${BTN_BASE} favorite-remove mr-auto`}
                      disabled={saving}
                      onClick={() => void remove(editor.id as string)}
                    >
                      删除收藏
                    </button>
                  )}
                  <button
                    type="button"
                    className={BTN_BASE}
                    disabled={saving}
                    onClick={() => {
                      setEditor(null);
                      setMutationError("");
                    }}
                  >
                    取消
                  </button>
                  <button
                    className={BTN_PRIMARY}
                    type="submit"
                    form="favorite-form"
                    disabled={saving}
                  >
                    {saving ? "保存中…" : "保存"}
                  </button>
                </>
              }
            >
              <form
                id="favorite-form"
                className="favorite-form grid gap-3 p-3.5 overflow-y-auto"
                onSubmit={save}
              >
                <label className="grid gap-[5px] text-sm font-medium text-strong">
                  名称
                  <input
                    className={INPUT_MD}
                    aria-label="收藏名称"
                    required
                    maxLength={250}
                    value={editor.title}
                    onChange={(event) => setEditor({ ...editor, title: event.target.value })}
                  />
                </label>
                {editor.kind === "item" && (
                  <>
                    <label className="grid gap-[5px] text-sm font-medium text-strong">
                      网址
                      <input
                        className={INPUT_MD}
                        aria-label="收藏网址"
                        type="url"
                        required
                        value={editor.url}
                        onChange={(event) => setEditor({ ...editor, url: event.target.value })}
                      />
                    </label>
                    <div className="grid gap-[5px] text-sm font-medium text-strong">
                      <span>收藏夹</span>
                      <InlineSelect
                        aria-label="保存到收藏夹"
                        value={editor.folder_id}
                        disabled={Boolean(editor.newFolder)}
                        onValueChange={(next) =>
                          setEditor({
                            ...editor,
                            folder_id: next,
                          })
                        }
                      >
                        <option value="">未分类</option>
                        {data?.folders.map((item) => (
                          <option key={item.id} value={item.id}>
                            {item.title}
                          </option>
                        ))}
                      </InlineSelect>
                    </div>
                    <label className="grid gap-[5px] text-sm font-medium text-strong">
                      新建收藏夹（可选）
                      <input
                        className={INPUT_MD}
                        aria-label="新收藏夹名称"
                        maxLength={250}
                        placeholder="填写名称后，将收藏保存到新文件夹"
                        value={editor.newFolder || ""}
                        onChange={(event) =>
                          setEditor({
                            ...editor,
                            newFolder: event.target.value,
                          })
                        }
                      />
                    </label>
                  </>
                )}
                {error && (
                  <p role="alert" className="favorites-error text-danger text-xs whitespace-normal">
                    {error}
                  </p>
                )}
              </form>
            </Modal>
          </div>,
          document.body,
        )}
    </>
  );
}
