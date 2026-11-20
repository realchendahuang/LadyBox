import {
  ArrowLeft,
  Bookmark,
  BookmarkMinus,
  BookmarkPlus,
  Check,
  ChevronDown,
  ChevronRight,
  Folder,
  RefreshCw,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { AnimatedDisclosure, MOTION_EASE, m } from "../motion";
import { InlineSelect } from "./inline-select";
import { browserRequest, type MobileRequestError } from "./transport";
import type { DisplayFrame, FavoriteItem, FavoritesResponse } from "./types";

export interface PhoneFavoritesProps {
  frame: DisplayFrame;
  navigate: (url: string) => Promise<boolean>;
  onClose: () => void;
}

interface FavoriteEditorState {
  url: string;
  title: string;
}

function webURL(value?: string): URL | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password
      ? url
      : null;
  } catch {
    return null;
  }
}

export function PhoneFavorites({ frame, navigate, onClose }: PhoneFavoritesProps) {
  const [data, setData] = useState<FavoritesResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [editor, setEditor] = useState<FavoriteEditorState | null>(null);
  const back = useRef<HTMLButtonElement>(null);
  const [folderID, setFolderID] = useState("");
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const request = useRef<AbortController | null>(null);
  const page = webURL(frame.url);
  const saved = data?.items.find((item) => item.url === frame.url);

  const sync = useCallback(async (body?: Record<string, unknown>) => {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError("");
    try {
      const next = await browserRequest<FavoritesResponse>("/favorites", {
        body,
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (!Array.isArray(next?.items) || !Array.isArray(next?.folders)) {
        throw new Error("电脑返回的收藏夹格式无效，请更新电脑端 Lady Box。");
      }
      setData(next);
      setFolderID((previous) =>
        next.folders.some((folder) => folder.id === previous) ? previous : "",
      );
      if (body) {
        setEditor(null);
        const nextFolder = typeof body.folder_id === "string" ? body.folder_id : "";
        if (nextFolder) {
          setExpanded((previous) => new Set(previous).add(nextFolder));
        }
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      setData(null);
      setEditor(null);
      const status = (err as MobileRequestError)?.status;
      const unsupported = status === 404 || status === 405 || err instanceof SyntaxError;
      const message = err instanceof Error ? err.message : String(err);
      setError(
        unsupported
          ? "这台电脑尚不支持共享收藏夹，请更新电脑端 Lady Box。"
          : body && !status
            ? "保存结果待确认，请刷新收藏夹。"
            : message,
      );
    } finally {
      if (request.current === controller) {
        request.current = null;
        if (!controller.signal.aborted) setBusy(false);
      }
    }
  }, []);

  useEffect(() => {
    back.current?.focus({ preventScroll: true });
    void sync();
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [sync]);

  const open = async (url: string) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      if (await navigate(url)) onClose();
      else setError("网页暂未打开，请查看远程连接。");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const remove = (item: FavoriteItem) => sync({ action: "delete", id: item.id });

  const renderEntries = (items: FavoriteItem[], nested = false) => (
    <ul
      className={
        nested
          ? "m-0 ml-[13px] list-none border-l border-ds-hairline p-0 pl-3"
          : "m-0 list-none p-0"
      }
    >
      {items.map((item) => (
        <li key={item.id} className="flex items-center">
          <button
            className="flex min-h-[46px] min-w-0 flex-1 cursor-pointer items-center gap-2 border-0 bg-transparent px-[3px] py-[5px] text-left disabled:cursor-default disabled:opacity-48"
            type="button"
            disabled={busy}
            onClick={() => open(item.url)}
          >
            <Bookmark size={16} className="flex-none text-muted" />
            <span className="grid min-w-0 gap-[3px]">
              <strong className="truncate text-[15px] font-[550] text-strong">
                {item.title || item.url}
              </strong>
              <small className="truncate text-[12px] text-muted">
                {webURL(item.url)?.host || item.url}
              </small>
            </span>
          </button>
          <button
            className="flex min-h-[44px] w-[44px] flex-none cursor-pointer items-center justify-center rounded-pill border border-transparent bg-transparent p-0 text-muted transition-colors hover:bg-hover disabled:cursor-default disabled:opacity-48"
            type="button"
            disabled={busy}
            aria-label={`取消收藏 ${item.title || item.url}`}
            onClick={() => void remove(item)}
          >
            <BookmarkMinus size={17} />
          </button>
        </li>
      ))}
    </ul>
  );

  return (
    <m.section
      className="absolute inset-0 overflow-y-auto overscroll-contain bg-paper px-[18px] pt-3 pb-[18px]"
      aria-label="电脑收藏夹"
      initial={{ opacity: 0, y: 16 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: 12 }}
      transition={{ duration: 0.18, ease: MOTION_EASE }}
    >
      <div className="-mx-2 mb-1.5 flex items-center gap-1.5">
        <button
          className="flex min-h-[44px] w-[44px] flex-none cursor-pointer items-center justify-center rounded-pill border border-transparent bg-transparent p-0 transition-colors hover:bg-hover"
          type="button"
          ref={back}
          aria-label="返回网页"
          onClick={onClose}
        >
          <ArrowLeft size={18} />
        </button>
        <h2 className="m-0 flex-1 text-[16px] leading-[1.4] font-semibold text-strong">收藏夹</h2>
        <button
          className="flex min-h-[44px] w-[44px] flex-none cursor-pointer items-center justify-center rounded-pill border border-transparent bg-transparent p-0 transition-colors hover:bg-hover disabled:cursor-default disabled:opacity-48"
          type="button"
          disabled={busy}
          aria-label="刷新收藏夹"
          onClick={() => void sync()}
        >
          <RefreshCw size={18} />
        </button>
      </div>
      {error && (
        <p
          className="rounded-md border border-ds-card-border bg-ds-card px-4 py-3 text-[14px] leading-[1.55] [overflow-wrap:anywhere]"
          role="alert"
        >
          {error}
        </p>
      )}
      {!data && !error && (
        <p className="px-0.5 py-[11px] text-[14px] text-muted" role="status">
          正在读取电脑收藏夹…
        </p>
      )}
      {data && (
        <>
          {page && (
            <div className="mb-1 border-b border-ds-hairline pt-1 pb-3">
              {editor && editor.url === frame.url && !saved ? (
                <form
                  onSubmit={(event) => {
                    event.preventDefault();
                    void sync({
                      action: "save",
                      title: editor.title,
                      url: editor.url,
                      folder_id: folderID,
                    });
                  }}
                >
                  <InlineSelect
                    label="保存到"
                    value={folderID}
                    disabled={busy}
                    onChange={setFolderID}
                    icon={<Folder size={16} />}
                    triggerClassName="flex w-full min-w-0 min-h-[42px] items-center gap-2 rounded-sm border border-ds-card-border bg-chrome px-3 text-[13px] text-ink [&[aria-expanded=true]>svg:last-child]:rotate-180"
                    options={[
                      { value: "", label: "未分类" },
                      ...data.folders.map((folder) => ({ value: folder.id, label: folder.title })),
                    ]}
                  />
                  <div className="mt-1.5 flex items-center justify-end gap-[5px]">
                    <button
                      className="flex min-h-[44px] cursor-pointer items-center justify-center gap-[7px] rounded-sm border border-transparent bg-transparent px-3 text-[14px] font-[560] transition-colors hover:bg-hover disabled:cursor-default disabled:opacity-48"
                      type="button"
                      disabled={busy}
                      onClick={() => setEditor(null)}
                    >
                      取消
                    </button>
                    <button
                      className="flex min-h-[44px] cursor-pointer items-center justify-center gap-[7px] rounded-pill border border-transparent bg-focus px-3 text-[14px] font-[560] text-accent-ink transition-colors hover:enabled:bg-[color-mix(in_srgb,var(--focus)_88%,var(--strong))] disabled:cursor-default disabled:border-[color-mix(in_srgb,var(--focus)_20%,var(--line))] disabled:bg-[color-mix(in_srgb,var(--focus)_14%,var(--chrome))] disabled:text-[color-mix(in_srgb,var(--ink)_70%,var(--paper))]"
                      type="submit"
                      disabled={busy}
                    >
                      <Check size={15} />
                      保存收藏
                    </button>
                  </div>
                </form>
              ) : (
                <button
                  className="flex min-h-[44px] cursor-pointer items-center justify-center gap-[7px] rounded-pill border border-ds-card-border bg-paper px-3 text-[14px] font-[560] transition-colors hover:bg-hover disabled:cursor-default disabled:opacity-48"
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    if (saved) void remove(saved);
                    else {
                      setFolderID("");
                      setEditor({
                        url: frame.url || "",
                        title: Array.from(frame.title?.trim() || page.host)
                          .slice(0, 250)
                          .join(""),
                      });
                    }
                  }}
                >
                  {saved ? <BookmarkMinus size={17} /> : <BookmarkPlus size={17} />}
                  {saved ? "取消此页收藏" : "收藏此页"}
                </button>
              )}
            </div>
          )}
          {data.folders.map((folder) => {
            const shown = expanded.has(folder.id);
            const items = data.items.filter((item) => item.folder_id === folder.id);
            return (
              <div key={folder.id}>
                <button
                  type="button"
                  className="flex min-h-[46px] w-full cursor-pointer items-center gap-2 border-0 bg-transparent px-[3px] py-[5px] text-left"
                  aria-expanded={shown}
                  onClick={() =>
                    setExpanded((previous) => {
                      const next = new Set(previous);
                      if (next.has(folder.id)) next.delete(folder.id);
                      else next.add(folder.id);
                      return next;
                    })
                  }
                >
                  {shown ? (
                    <ChevronDown size={16} className="flex-none text-muted" />
                  ) : (
                    <ChevronRight size={16} className="flex-none text-muted" />
                  )}
                  <Folder size={17} className="flex-none text-muted" />
                  <span className="truncate">{folder.title}</span>
                </button>
                <AnimatedDisclosure open={shown}>
                  {items.length ? (
                    renderEntries(items, true)
                  ) : (
                    <p className="ml-[13px] border-l border-ds-hairline py-[7px] pr-2 pl-3 text-[13px] text-muted">
                      暂无收藏
                    </p>
                  )}
                </AnimatedDisclosure>
              </div>
            );
          })}
          {renderEntries(
            data.items.filter(
              (item) =>
                !item.folder_id || !data.folders.some((folder) => folder.id === item.folder_id),
            ),
          )}
          {!data.folders.length && !data.items.length && (
            <p className="px-0.5 py-[11px] text-[14px] text-muted">暂无收藏</p>
          )}
        </>
      )}
    </m.section>
  );
}
