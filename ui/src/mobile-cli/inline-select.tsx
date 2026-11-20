import { Check, ChevronDown } from "lucide-react";
import type React from "react";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { animatePopover } from "../motion";
import { useSelectPopup } from "../select-popup";

export interface InlineSelectOption {
  value: string;
  label: string;
  optionLabel?: string;
}

export interface InlineSelectProps {
  label: string;
  value: string;
  options: InlineSelectOption[];
  onChange: (value: string) => void;
  onLongPress?: (value: string) => void;
  footer?: ReactNode;
  disabled?: boolean;
  icon?: ReactNode;
  triggerClassName?: string;
}

// The floating options keep the combobox focused without shifting the page.
export function InlineSelect({
  label,
  value,
  options,
  onChange,
  onLongPress,
  footer,
  disabled,
  icon,
  triggerClassName,
}: InlineSelectProps) {
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const hold = useRef<ReturnType<typeof setTimeout> | null>(null);
  const held = useRef(false);
  const origin = useRef<{ x: number; y: number } | null>(null);
  const [open, setOpen] = useState(false);
  const [cursor, setCursor] = useState(value);
  const selected = options.find((item) => item.value === value);
  const visible = open && !disabled;
  const position = useSelectPopup(visible, trigger, list, options.length);

  useLayoutEffect(() => {
    if (!visible || position.visibility === "hidden" || !list.current) return;
    animatePopover(list.current, { y: -4, scale: 0.98, duration: 0.15 });
  }, [visible, position.visibility]);

  const cancelHold = useCallback(() => {
    if (hold.current !== null) {
      clearTimeout(hold.current);
      hold.current = null;
    }
  }, []);

  useEffect(() => {
    if (!visible) return;
    const outside = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!root.current?.contains(target) && !list.current?.contains(target)) {
        setOpen(false);
      }
    };
    document.addEventListener("click", outside, true);
    return () => document.removeEventListener("click", outside, true);
  }, [visible]);

  useEffect(() => () => cancelHold(), [cancelHold]);

  const choose = (item: InlineSelectOption) => {
    setOpen(false);
    trigger.current?.focus();
    onChange(item.value);
  };

  const requestDisconnect = (item: InlineSelectOption) => {
    if (!onLongPress) return;
    held.current = true;
    setOpen(false);
    onLongPress(item.value);
  };

  const press = (event: React.PointerEvent, item: InlineSelectOption) => {
    cancelHold();
    held.current = false;
    origin.current = { x: event.clientX, y: event.clientY };
    if (onLongPress && event.button === 0) {
      hold.current = setTimeout(() => requestDisconnect(item), 550);
    }
  };

  const keys = (event: React.KeyboardEvent) => {
    if (event.nativeEvent.isComposing) return;
    const index = Math.max(
      0,
      options.findIndex((item) => item.value === cursor),
    );
    if (event.key === "Escape") {
      event.preventDefault();
      setOpen(false);
    } else if (event.key === "Tab") {
      setOpen(false);
    } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      const next =
        event.key === "Home"
          ? 0
          : event.key === "End"
            ? options.length - 1
            : Math.max(
                0,
                Math.min(
                  options.length - 1,
                  index + (visible ? (event.key === "ArrowUp" ? -1 : 1) : 0),
                ),
              );
      const nextItem = options[next];
      if (nextItem) setCursor(nextItem.value);
      setOpen(true);
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      if (visible) {
        const item = options.find((entry) => entry.value === cursor);
        if (item) choose(item);
      } else {
        setCursor(value);
        setOpen(true);
      }
    } else if (onLongPress && event.key === "F10" && event.shiftKey) {
      event.preventDefault();
      const item = options.find((entry) => entry.value === (visible ? cursor : value));
      if (item) requestDisconnect(item);
    }
  };

  const pointerHandlers = (item: InlineSelectOption) => ({
    onPointerDown: (event: React.PointerEvent) => press(event, item),
    onPointerUp: cancelHold,
    onPointerCancel: cancelHold,
    onPointerLeave: cancelHold,
    onPointerMove: (event: React.PointerEvent) => {
      if (
        origin.current &&
        Math.hypot(event.clientX - origin.current.x, event.clientY - origin.current.y) > 10
      ) {
        cancelHold();
      }
    },
    onContextMenu: (event: React.MouseEvent) => {
      if (onLongPress) {
        event.preventDefault();
        cancelHold();
        if (!held.current) requestDisconnect(item);
      }
    },
  });

  const activeIdx = options.findIndex((item) => item.value === cursor);

  return (
    <div className="relative min-w-0" ref={root}>
      <button
        type="button"
        className={
          triggerClassName ??
          "inline-select-trigger flex w-full min-w-0 min-h-[42px] items-center gap-2 border-0 bg-transparent p-0 text-[13px] text-muted [&[aria-expanded=true]>svg:last-child]:rotate-180"
        }
        ref={trigger}
        role="combobox"
        aria-label={label}
        aria-haspopup="listbox"
        aria-expanded={visible}
        aria-controls={visible ? id : undefined}
        aria-activedescendant={visible && activeIdx >= 0 ? `${id}-${activeIdx}` : undefined}
        aria-describedby={footer ? `${id}-hint` : undefined}
        disabled={disabled}
        onKeyDown={keys}
        {...(selected ? pointerHandlers(selected) : {})}
        onClick={() => {
          if (held.current) {
            held.current = false;
            return;
          }
          setCursor(value);
          setOpen(!visible);
        }}
      >
        {icon}
        <span className="min-w-0 flex-1 truncate text-left">{selected?.label || label}</span>
        <ChevronDown size={14} className="flex-none transition-transform" aria-hidden="true" />
      </button>
      {visible &&
        createPortal(
          <div
            className="w-full overflow-auto overscroll-contain rounded-md border border-ds-card-border bg-paper p-[6px] text-ink shadow-popover"
            ref={list}
            style={position}
          >
            <div
              className="max-h-[min(280px,38vh)] overflow-y-auto"
              role="listbox"
              id={id}
              aria-label={`${label}选项`}
            >
              {options.map((item, index) => (
                <button
                  key={item.value}
                  type="button"
                  role="option"
                  tabIndex={-1}
                  id={`${id}-${index}`}
                  aria-selected={item.value === value}
                  data-active={item.value === cursor || undefined}
                  className="flex min-h-[40px] w-full cursor-pointer select-none items-center justify-between gap-[10px] rounded-sm border-0 bg-transparent px-3 py-2 text-left text-[14px] text-ink [overflow-wrap:anywhere] data-[active=true]:bg-hover aria-selected:bg-ds-brand-soft aria-selected:font-[550] aria-selected:text-focus"
                  {...pointerHandlers(item)}
                  onPointerEnter={() => {
                    if (cursor !== item.value) setCursor(item.value);
                  }}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    if (held.current) {
                      held.current = false;
                      return;
                    }
                    choose(item);
                  }}
                >
                  <span>{item.optionLabel || item.label}</span>
                  {item.value === value && (
                    <Check size={14} className="flex-none" aria-hidden="true" />
                  )}
                </button>
              ))}
            </div>
            {footer && (
              <p
                className="border-t border-ds-hairline px-[11px] pt-2 pb-[6px] text-[12px] text-muted"
                id={`${id}-hint`}
              >
                {footer}
              </p>
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}
