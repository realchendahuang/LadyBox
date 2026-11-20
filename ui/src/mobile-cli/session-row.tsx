import { Archive, LoaderCircle, MoreHorizontal, Pencil, Pin, PinOff, Terminal } from "lucide-react";
import type React from "react";
import { useEffect, useRef, useState } from "react";
import { animatePopover } from "../motion";
import type { MobileSession, SessionActionState } from "./types";

export const sortSessions = (a: MobileSession, b: MobileSession): number =>
  Number(Boolean(b.active)) - Number(Boolean(a.active)) ||
  Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) ||
  String(b.updated_at || "").localeCompare(String(a.updated_at || ""));

export interface SessionRowProps {
  session: MobileSession;
  current: boolean;
  disabled: boolean;
  onSelect: () => void;
  onAction: (kind: "pin" | "rename" | "archive", session: MobileSession) => void;
  detail?: string;
}

interface SwipeGesture {
  id: number;
  x: number;
  y: number;
  initial: number;
  offset: number;
  horizontal?: boolean;
}

export function SessionRow({
  session,
  current,
  disabled,
  onSelect,
  onAction,
  detail,
}: SessionRowProps) {
  const [revealed, setRevealed] = useState(false);
  const [offset, setOffset] = useState<number | null>(null);
  const gesture = useRef<SwipeGesture | null>(null);
  const suppressClick = useRef(false);
  const selection = useRef<HTMLButtonElement>(null);
  const width = 120;
  const reveal = -(offset ?? (revealed ? -width : 0));

  const finish = (event: React.PointerEvent, cancelled = false) => {
    const start = gesture.current;
    if (!start || start.id !== event.pointerId) return;
    if (start.horizontal) {
      if (!cancelled) setRevealed(start.offset <= -width / 2);
      suppressClick.current = true;
    }
    gesture.current = null;
    setOffset(null);
  };

  const toggle = () => {
    setRevealed((value) => !value);
    setOffset(null);
    requestAnimationFrame(() => selection.current?.focus());
  };

  return (
    <li
      className="relative list-none overflow-hidden rounded-[10px]"
      style={{ "--session-reveal": `${width}px` } as React.CSSProperties}
    >
      <fieldset
        className="absolute inset-y-0 right-0 left-auto m-0 flex w-[var(--session-reveal)] min-w-0 items-center border-0 bg-sidebar p-0 [&[hidden]]:hidden"
        aria-label={`${session.title || "新会话"}的操作`}
        hidden={!revealed && offset === null}
        onKeyDown={(event) => {
          if (event.key === "Escape" || event.key === "ArrowRight") {
            event.preventDefault();
            event.stopPropagation();
            setRevealed(false);
            selection.current?.focus();
          }
        }}
      >
        <button
          type="button"
          className="grid min-h-[44px] w-10 flex-[0_0_40px] cursor-pointer place-items-center rounded-sm border-0 bg-transparent p-1 hover:bg-hover disabled:cursor-default disabled:opacity-48"
          aria-label={session.pinned ? "取消置顶" : "置顶"}
          title={session.pinned ? "取消置顶" : "置顶"}
          disabled={disabled}
          onClick={() => onAction("pin", session)}
        >
          {session.pinned ? <PinOff size={16} /> : <Pin size={16} />}
        </button>
        <button
          type="button"
          className="grid min-h-[44px] w-10 flex-[0_0_40px] cursor-pointer place-items-center rounded-sm border-0 bg-transparent p-1 hover:bg-hover disabled:cursor-default disabled:opacity-48"
          aria-label="重命名"
          title="重命名"
          disabled={disabled}
          onClick={() => onAction("rename", session)}
        >
          <Pencil size={16} />
        </button>
        <button
          type="button"
          className="grid min-h-[44px] w-10 flex-[0_0_40px] cursor-pointer place-items-center rounded-sm border-0 bg-transparent p-1 hover:bg-hover disabled:cursor-default disabled:opacity-48"
          aria-label="归档"
          title="归档"
          disabled={disabled}
          onClick={() => onAction("archive", session)}
        >
          <Archive size={16} />
        </button>
      </fieldset>
      <div
        className="session-slide relative flex touch-pan-y select-none bg-transparent transition-[width] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none [-webkit-touch-callout:none]"
        style={{
          width: `calc(100% - ${reveal}px)`,
          transition: offset === null ? undefined : "none",
        }}
        onPointerDown={(event) => {
          if (disabled || !event.isPrimary || event.button !== 0) return;
          suppressClick.current = false;
          gesture.current = {
            id: event.pointerId,
            x: event.clientX,
            y: event.clientY,
            initial: revealed ? -width : 0,
            offset: revealed ? -width : 0,
          };
        }}
        onPointerMove={(event) => {
          const start = gesture.current;
          if (!start || start.id !== event.pointerId) return;
          const dx = event.clientX - start.x;
          const dy = event.clientY - start.y;
          if (!start.horizontal) {
            if (Math.abs(dy) > 10 && Math.abs(dy) >= Math.abs(dx)) {
              gesture.current = null;
              return;
            }
            if (Math.abs(dx) < 12 || Math.abs(dx) <= Math.abs(dy)) return;
            start.horizontal = true;
            event.currentTarget.setPointerCapture(event.pointerId);
          }
          event.preventDefault();
          start.offset = Math.max(-width, Math.min(0, start.initial + dx));
          setOffset(start.offset);
        }}
        onPointerUp={(event) => finish(event)}
        onPointerCancel={(event) => finish(event, true)}
        onClickCapture={(event) => {
          if (!suppressClick.current) return;
          suppressClick.current = false;
          event.preventDefault();
          event.stopPropagation();
        }}
      >
        <button
          ref={selection}
          type="button"
          className="flex min-h-[44px] min-w-0 flex-1 cursor-pointer items-center gap-[7px] rounded-[10px] border-0 bg-transparent px-[10px] py-[6px] text-left hover:bg-hover disabled:cursor-default disabled:opacity-48 aria-[current=page]:bg-selected aria-[current=page]:font-[550] aria-[current=page]:text-strong group-[.session-list]:min-h-[64px]"
          aria-label={session.title || "新会话"}
          aria-current={current ? "page" : undefined}
          disabled={disabled}
          onKeyDown={(event) => {
            if (event.key === "ArrowLeft") {
              event.preventDefault();
              setRevealed(true);
            }
            if (event.key === "ArrowRight" || (event.key === "Escape" && revealed)) {
              event.preventDefault();
              event.stopPropagation();
              setRevealed(false);
            }
          }}
          onClick={() => {
            if (revealed) setRevealed(false);
            else onSelect();
          }}
        >
          <Terminal size={15} className="flex-none text-muted" />
          <span className="grid min-w-0 flex-1 gap-1">
            <strong className="block truncate text-[15px] font-[450] text-strong">
              {session.title || "新会话"}
            </strong>
            {detail && <small className="text-[13px] text-muted">{detail}</small>}
          </span>
          {session.pinned && <Pin size={12} aria-label="已置顶" className="flex-none text-muted" />}
          {session.active && (
            <LoaderCircle
              size={13}
              className="spin flex-none text-muted"
              role="img"
              aria-label="会话正在运行"
            />
          )}
        </button>
        <button
          type="button"
          className="grid w-8 flex-none cursor-pointer place-items-center border-0 bg-transparent p-1 text-muted hover:text-strong disabled:cursor-default disabled:opacity-48"
          aria-label={`${session.title || "新会话"}的更多操作`}
          aria-expanded={revealed}
          style={{ display: reveal ? "none" : undefined }}
          disabled={disabled}
          onClick={toggle}
        >
          <MoreHorizontal size={17} />
        </button>
      </div>
    </li>
  );
}

export interface SessionActionDialogProps {
  action: SessionActionState;
  busy: boolean;
  error: string;
  onCancel: () => void;
  onSubmit: (body: { title?: string }) => void;
}

export function SessionActionDialog({
  action,
  busy,
  error,
  onCancel,
  onSubmit,
}: SessionActionDialogProps) {
  const panel = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [title, setTitle] = useState(action.session.title || "");
  const rename = action.kind === "rename";

  useEffect(() => {
    const dialog = panel.current;
    if (!dialog) return;
    dialog.showModal();
    animatePopover(dialog, { y: 10, scale: 0.96, duration: 0.18 });
    if (rename) inputRef.current?.focus();
  }, [rename]);

  return (
    <dialog
      className="m-auto w-[min(360px,calc(100%-32px))] rounded-xl border border-ds-card-border bg-paper p-6 text-ink shadow-modal backdrop:bg-scrim backdrop:backdrop-blur-[2px]"
      ref={panel}
      aria-label={rename ? "重命名会话" : "归档会话"}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onCancel();
      }}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          onSubmit(rename ? { title: title.trim() } : {});
        }}
      >
        <h2 className="m-0 mb-4 text-[18px] font-semibold text-strong">
          {rename ? "重命名会话" : "归档会话？"}
        </h2>
        {rename ? (
          <label className="grid gap-2 text-[14px]">
            会话名称
            <input
              ref={inputRef}
              className="min-h-[44px] w-full rounded-sm border border-ds-card-border bg-input px-3 py-2 text-ink"
              value={title}
              maxLength={100}
              disabled={busy}
              onChange={(event) => setTitle(event.target.value)}
            />
          </label>
        ) : (
          <p className="m-0 text-[14px] leading-[1.65]">
            归档“{action.session.title || "新会话"}”会关闭关联终端并保留历史。
          </p>
        )}
        {error && (
          <p role="alert" className="mt-2 text-[14px] text-danger">
            {error}
          </p>
        )}
        <footer className="mt-5 flex justify-end gap-[10px]">
          <button
            type="button"
            className="cursor-pointer rounded-pill border border-ds-card-border bg-ds-card px-[18px] py-[9px] text-[14px] font-[560] disabled:cursor-default disabled:opacity-48"
            disabled={busy}
            onClick={onCancel}
          >
            取消
          </button>
          <button
            type="submit"
            disabled={busy || (rename && !title.trim())}
            className="cursor-pointer rounded-pill border border-focus bg-focus px-[18px] py-[9px] text-[14px] font-[560] text-accent-ink transition-colors hover:enabled:border-transparent hover:enabled:bg-[color-mix(in_srgb,var(--focus)_88%,var(--strong))] disabled:cursor-default disabled:border-[color-mix(in_srgb,var(--focus)_20%,var(--line))] disabled:bg-[color-mix(in_srgb,var(--focus)_14%,var(--chrome))] disabled:text-[color-mix(in_srgb,var(--ink)_70%,var(--paper))]"
          >
            {busy ? "正在保存…" : rename ? "保存名称" : "归档会话"}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
