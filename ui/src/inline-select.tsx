import { Check, ChevronDown } from "lucide-react";
import { type AnimationPlaybackControlsWithThen, animate as animateElement } from "motion";
import {
  Children,
  Fragment,
  type HTMLAttributes,
  isValidElement,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { TONE_ICON_STROKE, TonePortal } from "./components/tone";
import { isKeyboardModality } from "./focus-modality";
import {
  animatePopover,
  isReducedMotionActive,
  isWindowCurrentlyVisible,
  MOTION_EASE,
} from "./motion";
import { isImeComposing } from "./panel-helpers";
import { useSelectPopup } from "./select-popup";
import { useNativeOverlayMask } from "./stores/native-overlay";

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

export interface InlineSelectProps extends Omit<
  HTMLAttributes<HTMLElement>,
  "onChange" | "children"
> {
  children?: ReactNode;
  value: string | number;
  onValueChange: (value: string) => void;
  disabled?: boolean;
  editable?: boolean;
  inline?: boolean;
  displayLabel?: ReactNode;
  placeholder?: string;
  className?: string;
  popupClassName?: string;
}

function collectOptions(children: ReactNode): ParsedOption[] {
  const items: ParsedOption[] = [];
  const visit = (nodes: ReactNode, groupLabel: string | null) => {
    for (const child of Children.toArray(nodes)) {
      if (!isValidElement(child)) continue;
      if (child.type === Fragment) {
        const fragProps = child.props as { children?: ReactNode };
        visit(fragProps.children, groupLabel);
      } else if (child.type === "optgroup") {
        const groupProps = child.props as OptGroupChildProps;
        visit(groupProps.children, groupProps.label ?? null);
      } else {
        const opt = (child as ReactElement<OptionChildProps>).props;
        const val = String(opt.value ?? "");
        items.push({
          value: val,
          label: Children.toArray(opt.children).join("") || val,
          disabled: Boolean(opt.disabled),
          group: groupLabel,
        });
      }
    }
  };
  visit(children, null);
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
  popupClassName,
  ...props
}: InlineSelectProps) {
  const id = useId();
  const root = useRef<HTMLSpanElement>(null);
  const control = useRef<HTMLInputElement | HTMLButtonElement | null>(null);
  const list = useRef<HTMLSpanElement>(null);
  const exitAnim = useRef<AnimationPlaybackControlsWithThen | null>(null);
  const exitTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [open, setOpen] = useState(false);
  const [rendered, setRendered] = useState(false);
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
  const shouldMount = visible || rendered;
  useNativeOverlayMask(shouldMount);
  const active = filtered.findIndex((item) => item.value === cursor && !item.disabled);
  const handleDismiss = useCallback(() => setOpen(false), []);
  const position = useSelectPopup(visible, control, list, filtered.length, handleDismiss);

  useLayoutEffect(() => {
    clearTimeout(exitTimer.current);
    exitAnim.current?.stop?.();
    exitAnim.current = null;

    if (visible) {
      setRendered(true);
      if (position.visibility !== "hidden" && list.current) {
        animatePopover(list.current, { y: -4, scale: 0.98, duration: 0.14 });
      }
      return undefined;
    }

    if (!rendered) return undefined;
    const node = list.current;
    if (!node || isReducedMotionActive("user") || !isWindowCurrentlyVisible()) {
      setRendered(false);
      return undefined;
    }

    const anim = animateElement(
      node,
      { opacity: 0, y: -3, scale: 0.985 },
      { duration: 0.11, ease: MOTION_EASE },
    );
    exitAnim.current = anim;
    exitTimer.current = setTimeout(() => {
      setRendered(false);
    }, 130);
    anim.finished
      .then(() => {
        if (exitAnim.current === anim) {
          clearTimeout(exitTimer.current);
          exitAnim.current = null;
          setRendered(false);
        }
      })
      .catch(() => {});

    return () => {
      clearTimeout(exitTimer.current);
      anim.stop();
    };
  }, [visible, rendered, position.visibility]);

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

  const choose = (item: ParsedOption, viaKeyboard = false) => {
    if (item.disabled) return;
    if (editable || viaKeyboard || isKeyboardModality()) {
      control.current?.focus();
    }
    setOpen(false);
    onValueChange(item.value);
  };

  const keydown = (event: KeyboardEvent<HTMLElement>) => {
    const key = event.key;
    if (event.nativeEvent.isComposing || isImeComposing(event)) return;
    if (key === "Tab") {
      setOpen(false);
    } else if (key === "Escape" && open) {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      control.current?.focus();
    } else if (key === "Enter" || (!editable && key === " ")) {
      if (editable && (!visible || active < 0)) return;
      event.preventDefault();
      const targetItem = active >= 0 ? filtered[active] : undefined;
      if (!visible) show();
      else if (targetItem) choose(targetItem, true);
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

  const popupStyle = popupClassName
    ? (() => {
        const { fontFamily: _ff, fontSize: _fs, lineHeight: _lh, ...rest } = position;
        return rest;
      })()
    : position;

  const listbox = shouldMount && (
    <span
      ref={list}
      id={visible ? id : undefined}
      role="listbox"
      data-tone-glass-surface="true"
      data-tone-glass-tier="floating"
      aria-hidden={!visible || undefined}
      tabIndex={-1}
      aria-label={`${props["aria-label"] || ""}选项`}
      className={`inline-select-list tone-glass-floating tone-chrome-glass tone-focus fixed z-[var(--tone-z-popover)] grid gap-0.5 box-border m-0 p-1.5 max-h-[min(15rem,36vh)] overflow-auto border rounded-[var(--tone-radius-xl)] text-[var(--tone-ink)] font-normal leading-[1.4] text-start overscroll-contain focus:outline-none focus-visible:shadow-[var(--tone-shadow-focus)] ${
        popupClassName || "text-sm"
      } ${visible ? "" : "pointer-events-none"}`.trim()}
      style={popupStyle}
      onMouseDown={(event) => event.preventDefault()}
      onClick={(event) => event.preventDefault()}
      onKeyDown={keydown}
    >
      {filtered.map((item, index) => (
        <Fragment key={`${item.group ?? ""}:${item.value}`}>
          {item.group && item.group !== filtered[index - 1]?.group && (
            <span
              className="inline-select-group px-2 pt-[5px] pb-0.5 font-sans text-[length:var(--tone-text-xs)] font-semibold tracking-[0.01em] text-[var(--tone-ink-faint)]"
              aria-hidden="true"
            >
              {item.group}
            </span>
          )}
          <span
            role="option"
            tabIndex={-1}
            id={visible ? `${id}-${index}` : undefined}
            data-index={index}
            data-value={item.value}
            data-active={index === active || undefined}
            aria-disabled={item.disabled}
            aria-selected={item === selected}
            className="flex min-h-[28px] cursor-[var(--control-cursor,default)] items-center justify-between gap-2 rounded-[10px] px-2.5 py-1 break-words transition-colors duration-[var(--tone-dur-instant)] focus:outline-none aria-[disabled=true]:text-[var(--tone-ink-muted)] aria-[disabled=true]:opacity-60 aria-[selected=true]:font-medium aria-[selected=true]:text-[var(--tone-ink)] data-[active]:bg-[var(--tone-bg-hover)]"
            onPointerMove={() => {
              if (!item.disabled && cursor !== item.value) setCursor(item.value);
            }}
            onClick={() => choose(item, false)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || isImeComposing(event)) return;
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                choose(item, true);
              }
            }}
          >
            <span>
              {editable && item.label !== item.value ? `${item.value} · ` : ""}
              {item.label}
            </span>
            {item === selected && (
              <Check
                size={13}
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
                aria-hidden="true"
              />
            )}
          </span>
        </Fragment>
      ))}
    </span>
  );

  return (
    <span
      ref={root}
      className={`inline-select inline-flex flex-col min-w-0 max-w-full text-[var(--tone-ink)] ${className ?? ""}`.trim()}
    >
      {editable ? (
        <span className="relative flex w-full min-w-0 items-center">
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
            className={`h-control-md w-full min-w-0 pl-2.5 ${
              options.length > 0 ? "pr-8" : "pr-2.5"
            } rounded-[var(--tone-radius-md)] border border-[var(--tone-border-control)] bg-[var(--tone-bg-input)] text-base font-normal text-[var(--tone-ink)] transition-[border-color,background-color,color,box-shadow] duration-[var(--tone-dur-micro)] focus-visible:border-[var(--tone-accent)] focus-visible:shadow-[var(--tone-shadow-focus)] focus-visible:outline-none hover:enabled:border-[var(--tone-border-hover)] disabled:opacity-45`}
            onKeyDown={keydown}
            onClick={show}
            onChange={(event) => {
              onValueChange(event.target.value);
              setCursor(null);
              setOpen(true);
            }}
          />
          {options.length > 0 && (
            <button
              type="button"
              tabIndex={-1}
              disabled={disabled}
              aria-label={`展开${props["aria-label"] || ""}候选项`}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                control.current?.focus();
                if (visible) setOpen(false);
                else show();
              }}
              className="absolute top-1/2 right-1.5 inline-flex h-6 w-6 -translate-y-1/2 cursor-[var(--control-cursor,pointer)] items-center justify-center rounded-[var(--tone-radius-xs)] border-0 bg-transparent text-[var(--tone-ink-muted)] hover:enabled:bg-[var(--tone-bg-hover)] hover:enabled:text-[var(--tone-ink)] disabled:cursor-default disabled:opacity-35"
            >
              <ChevronDown
                size={13}
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
                aria-hidden="true"
                className={`transition-transform duration-[var(--tone-dur-control)] motion-reduce:transition-none ${
                  visible ? "rotate-180" : ""
                }`}
              />
            </button>
          )}
        </span>
      ) : (
        <button
          {...(props as HTMLAttributes<HTMLButtonElement>)}
          ref={(node) => {
            control.current = node;
          }}
          type="button"
          data-no-press="true"
          disabled={disabled}
          value={stringValue}
          role="combobox"
          aria-expanded={visible}
          aria-controls={visible ? id : undefined}
          aria-activedescendant={visible && active >= 0 ? `${id}-${active}` : undefined}
          className="inline-select-trigger group/select inline-flex h-control-md min-h-control-md w-full cursor-[var(--control-cursor,default)] items-center justify-between gap-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border-control)] bg-[var(--tone-bg-input)] px-3 text-sm leading-[1.35] font-normal text-[var(--tone-ink)] transition-[border-color,background-color,color,box-shadow] duration-[var(--tone-dur-micro)] focus-visible:border-[var(--tone-accent)] focus-visible:shadow-[var(--tone-shadow-focus)] focus-visible:outline-none hover:enabled:border-[var(--tone-border-hover)] disabled:cursor-default disabled:opacity-45 aria-[expanded=true]:border-[var(--tone-accent)] aria-[expanded=true]:shadow-[var(--tone-shadow-focus)] [&>span]:truncate [&>svg]:shrink-0 [&>svg]:text-[var(--tone-ink-muted)] [&>svg]:transition-transform [&>svg]:duration-[var(--tone-dur-control)] aria-[expanded=true]:[&>svg]:rotate-180 motion-reduce:[&>svg]:transition-none"
          onKeyDown={keydown}
          onClick={() => {
            if (open) setOpen(false);
            else show();
          }}
        >
          <span>{displayLabel ?? selected?.label ?? stringValue}</span>
          <ChevronDown
            size={13}
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
            aria-hidden="true"
          />
        </button>
      )}
      {shouldMount && <TonePortal>{listbox}</TonePortal>}
    </span>
  );
}
