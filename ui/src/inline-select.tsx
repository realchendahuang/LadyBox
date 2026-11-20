import { Check, ChevronDown } from "lucide-react";
import {
  Children,
  Fragment,
  type HTMLAttributes,
  isValidElement,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { animatePopover } from "./motion";
import { useSelectPopup } from "./select-popup";

interface OptionChildProps {
  value?: string | number;
  disabled?: boolean;
  children?: ReactNode;
}

interface OptGroupChildProps {
  label?: string;
  children?: ReactNode;
}

interface ParsedOption {
  value: string;
  label: string;
  disabled: boolean;
  group: string | null;
}

export interface InlineSelectProps
  extends Omit<HTMLAttributes<HTMLElement>, "onChange" | "children"> {
  children?: ReactNode;
  value: string | number;
  onValueChange: (value: string) => void;
  disabled?: boolean;
  editable?: boolean;
  inline?: boolean;
  displayLabel?: ReactNode;
  placeholder?: string;
  className?: string;
}

function collectOptions(children: ReactNode): ParsedOption[] {
  const items: ParsedOption[] = [];
  for (const child of Children.toArray(children)) {
    if (!isValidElement(child)) continue;
    if (child.type === "optgroup") {
      const groupProps = child.props as OptGroupChildProps;
      const groupLabel = groupProps.label ?? null;
      for (const nested of Children.toArray(groupProps.children)) {
        if (!isValidElement(nested)) continue;
        const opt = nested.props as OptionChildProps;
        const val = String(opt.value ?? "");
        items.push({
          value: val,
          label: Children.toArray(opt.children).join("") || val,
          disabled: Boolean(opt.disabled),
          group: groupLabel,
        });
      }
    } else {
      const opt = (child as ReactElement<OptionChildProps>).props;
      const val = String(opt.value ?? "");
      items.push({
        value: val,
        label: Children.toArray(opt.children).join("") || val,
        disabled: Boolean(opt.disabled),
        group: null,
      });
    }
  }
  return items;
}

// Always float the listbox in a portal so opening a select never shifts form layout.
export function InlineSelect({
  children,
  value,
  onValueChange,
  disabled,
  editable = false,
  inline: _inline = false,
  displayLabel,
  className,
  ...props
}: InlineSelectProps) {
  const id = useId();
  const root = useRef<HTMLSpanElement>(null);
  const control = useRef<HTMLInputElement | HTMLButtonElement | null>(null);
  const list = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  const [cursor, setCursor] = useState<string | null>(null);
  const stringValue = String(value);

  const options = collectOptions(children);
  const selected = options.find((option) => option.value === stringValue);
  const filtered =
    editable && !selected && stringValue
      ? options.filter((option) =>
          `${option.label} ${option.value}`.toLowerCase().includes(stringValue.toLowerCase()),
        )
      : options;
  const visible = open && !disabled && filtered.length > 0;
  const active = filtered.findIndex((item) => item.value === cursor && !item.disabled);
  const position = useSelectPopup(visible, control, list, filtered.length);

  useLayoutEffect(() => {
    if (!visible || position.visibility === "hidden" || !list.current) return;
    animatePopover(list.current, { y: -4, scale: 0.98, duration: 0.14 });
  }, [visible, position.visibility]);

  useEffect(() => {
    if (visible && active >= 0 && list.current) {
      const row = list.current.querySelector<HTMLElement>(`[data-index="${active}"]`);
      if (!row) return;
      if (row.offsetTop < list.current.scrollTop) {
        list.current.scrollTop = row.offsetTop;
      } else if (
        row.offsetTop + row.offsetHeight >
        list.current.scrollTop + list.current.clientHeight
      ) {
        list.current.scrollTop = row.offsetTop + row.offsetHeight - list.current.clientHeight;
      }
    }
  }, [visible, active]);

  useEffect(() => {
    if (!open) return undefined;
    const outside = (event: MouseEvent) => {
      const target = event.target instanceof Node ? event.target : null;
      if (!root.current?.contains(target) && !list.current?.contains(target)) {
        setOpen(false);
      }
    };
    document.addEventListener("click", outside, true);
    return () => document.removeEventListener("click", outside, true);
  }, [open]);

  const show = () => {
    setCursor(selected?.value ?? null);
    setOpen(true);
  };

  const choose = (item: ParsedOption) => {
    if (item.disabled) return;
    control.current?.focus();
    setOpen(false);
    onValueChange(item.value);
  };

  const keydown = (event: KeyboardEvent<HTMLElement>) => {
    const key = event.key;
    if (event.nativeEvent.isComposing) return;
    if (key === "Tab") {
      setOpen(false);
    } else if (key === "Escape" && open) {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
    } else if (key === "Enter" || (!editable && key === " ")) {
      if (editable && (!visible || active < 0)) return;
      event.preventDefault();
      const targetItem = active >= 0 ? filtered[active] : undefined;
      if (!visible) show();
      else if (targetItem) choose(targetItem);
      else setOpen(false);
    } else if (
      key === "ArrowUp" ||
      key === "ArrowDown" ||
      (!editable && (key === "Home" || key === "End"))
    ) {
      event.preventDefault();
      const enabled = filtered.filter((item) => !item.disabled);
      const index = enabled.findIndex((item) => item.value === cursor);
      let next =
        key === "Home"
          ? 0
          : key === "End"
            ? enabled.length - 1
            : Math.min(enabled.length - 1, Math.max(0, index + (key === "ArrowUp" ? -1 : 1)));
      if (!visible && selected && key.startsWith("Arrow")) {
        const selectedIndex = enabled.indexOf(selected);
        if (selectedIndex >= 0) next = selectedIndex;
      }
      setCursor(enabled[next]?.value ?? null);
      setOpen(true);
    }
  };

  const listbox = visible && (
    <span
      ref={list}
      id={id}
      role="listbox"
      tabIndex={-1}
      aria-label={`${props["aria-label"] || ""}选项`}
      className="inline-select-list fixed z-[10000] grid gap-0.5 box-border m-0 p-1.5 max-h-[min(15rem,36vh)] overflow-auto border border-ds-card-border rounded-md bg-paper text-ink text-sm font-normal leading-[1.4] text-start shadow-popover overscroll-contain"
      style={position}
      onMouseDown={(event) => event.preventDefault()}
      onClick={(event) => event.preventDefault()}
      onKeyDown={keydown}
    >
      {filtered.map((item, index) => (
        <Fragment key={item.value}>
          {item.group && item.group !== filtered[index - 1]?.group && (
            <span
              className="inline-select-group px-2 pt-[5px] pb-0.5 text-muted text-xs font-semibold tracking-[0.01em]"
              aria-hidden="true"
            >
              {item.group}
            </span>
          )}
          <span
            role="option"
            tabIndex={-1}
            id={`${id}-${index}`}
            data-index={index}
            data-value={item.value}
            data-active={index === active || undefined}
            aria-disabled={item.disabled}
            aria-selected={item === selected}
            className="flex items-center justify-between gap-2 min-h-[30px] px-2.5 py-[5px] rounded-sm break-words cursor-[var(--control-cursor,default)] transition-colors duration-100 motion-reduce:transition-none aria-[selected=true]:font-[550] aria-[selected=true]:text-link aria-[selected=true]:bg-ds-brand-soft data-[active]:bg-hover aria-[disabled=true]:text-muted aria-[disabled=true]:opacity-60"
            onPointerMove={() => {
              if (!item.disabled && cursor !== item.value) setCursor(item.value);
            }}
            onClick={() => choose(item)}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                choose(item);
              }
            }}
          >
            <span>
              {editable && item.label !== item.value ? `${item.value} · ` : ""}
              {item.label}
            </span>
            {item === selected && <Check size={13} aria-hidden="true" />}
          </span>
        </Fragment>
      ))}
    </span>
  );

  return (
    <span
      ref={root}
      className={`inline-select inline-flex flex-col min-w-0 max-w-full text-ink ${className ?? ""}`.trim()}
    >
      {editable ? (
        <input
          {...(props as HTMLAttributes<HTMLInputElement>)}
          ref={(node) => {
            control.current = node;
          }}
          disabled={disabled}
          role="combobox"
          aria-expanded={visible}
          aria-controls={visible ? id : undefined}
          aria-activedescendant={visible && active >= 0 ? `${id}-${active}` : undefined}
          aria-autocomplete="list"
          autoComplete="off"
          value={stringValue}
          className="w-full min-w-0 h-control-md px-2.5 border border-ds-card-border rounded-sm bg-input text-strong text-base font-normal focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-1 disabled:opacity-45"
          onKeyDown={keydown}
          onClick={show}
          onChange={(event) => {
            onValueChange(event.target.value);
            setCursor(null);
            setOpen(true);
          }}
        />
      ) : (
        <button
          {...(props as HTMLAttributes<HTMLButtonElement>)}
          ref={(node) => {
            control.current = node;
          }}
          type="button"
          disabled={disabled}
          value={stringValue}
          role="combobox"
          aria-expanded={visible}
          aria-controls={visible ? id : undefined}
          aria-activedescendant={visible && active >= 0 ? `${id}-${active}` : undefined}
          className="inline-select-trigger group/select inline-flex items-center justify-between gap-2 w-full min-h-control-md px-2.5 border border-ds-card-border rounded-sm bg-input text-strong text-base font-[450] leading-[1.35] cursor-[var(--control-cursor,default)] transition-[border-color,background-color,box-shadow] duration-150 hover:enabled:bg-hover hover:enabled:border-line aria-[expanded=true]:border-focus aria-[expanded=true]:shadow-[0_0_0_2px_color-mix(in_srgb,var(--focus)_16%,transparent)] disabled:opacity-45 disabled:cursor-default focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-1 [&>span]:truncate [&>svg]:shrink-0 [&>svg]:text-muted [&>svg]:transition-transform [&>svg]:duration-150 aria-[expanded=true]:[&>svg]:rotate-180 motion-reduce:[&>svg]:transition-none"
          onKeyDown={keydown}
          onClick={() => {
            control.current?.focus();
            if (open) setOpen(false);
            else show();
          }}
        >
          <span>{displayLabel ?? selected?.label ?? stringValue}</span>
          <ChevronDown size={13} aria-hidden="true" />
        </button>
      )}
      {visible && createPortal(listbox, document.body)}
    </span>
  );
}
