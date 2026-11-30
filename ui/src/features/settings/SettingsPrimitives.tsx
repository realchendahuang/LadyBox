import { ChevronDown } from "lucide-react";
import {
  createContext,
  type KeyboardEvent,
  type ReactNode,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { AnimatedPill, LayoutGroup } from "../../motion";

const SettingsSearchTargetContext = createContext<string | null>(null);

export const SettingsSearchTargetProvider = SettingsSearchTargetContext.Provider;

/** Tracks whether the current settings block matches the active search-jump target. */
export function useSettingsSearchTarget<T extends HTMLElement = HTMLDivElement>(searchId?: string) {
  const targetId = useContext(SettingsSearchTargetContext);
  const ref = useRef<T>(null);
  const highlighted = Boolean(searchId && targetId === searchId);

  useEffect(() => {
    if (!highlighted) return;
    ref.current?.scrollIntoView?.({ block: "center" });
  }, [highlighted]);

  return { ref, highlighted };
}

export interface SettingsPageHeaderProps {
  title: string;
  subtitle?: string;
  actions?: ReactNode;
}

/** Top-level settings heading row with unified sans typography across Chinese and mixed-script titles. */
export function SettingsPageHeader({ title, actions }: SettingsPageHeaderProps) {
  return (
    <header className="flex items-end justify-between gap-4 pb-5 border-b border-ds-hairline/75">
      <div className="min-w-0">
        <h2 className="font-sans m-0 text-[28px] leading-[1.2] font-medium tracking-[-0.014em] text-strong">
          {title}
        </h2>
      </div>
      {actions && <div className="flex items-center gap-2 flex-none pb-0.5">{actions}</div>}
    </header>
  );
}

export interface SettingsGroupProps {
  title?: string;
  action?: ReactNode;
  className?: string;
  ariaLabel?: string;
  searchId?: string;
  children: ReactNode;
}

/** Elevated warm card container with unified 12px radius and calm hairline dividers. */
export function SettingsGroup({
  title,
  action,
  className = "",
  ariaLabel,
  searchId,
  children,
}: SettingsGroupProps) {
  const { ref, highlighted } = useSettingsSearchTarget<HTMLElement>(searchId);
  return (
    <section
      ref={ref}
      data-settings-search-id={searchId}
      data-settings-search-highlighted={highlighted ? "true" : undefined}
      className={`settings-group ${className}`.trim()}
      aria-label={ariaLabel || title || undefined}
    >
      {(title || action) && (
        <div className="flex items-center justify-between gap-3 px-1 mb-3 min-h-[22px]">
          {title ? (
            <h3 className="m-0 text-[13px] leading-[1.35] font-medium text-muted">{title}</h3>
          ) : (
            <span />
          )}
          {action && <div className="flex items-center gap-2 flex-none">{action}</div>}
        </div>
      )}
      <div
        className={`@container rounded-lg border border-ds-card-border bg-[var(--claude-bg-elevated)] shadow-xs divide-y divide-ds-hairline/80 overflow-hidden ${
          highlighted ? "ring-2 ring-inset ring-focus/45" : ""
        }`}
      >
        {children}
      </div>
    </section>
  );
}

export interface SettingsRowProps {
  label: string;
  meta?: ReactNode;
  htmlFor?: string;
  searchId?: string;
  highlighted?: boolean;
  responsiveStack?: boolean;
  className?: string;
  children: ReactNode;
}

/** Single spacious two-column setting row pairing a label + hint with an inline control. */
export function SettingsRow({
  label,
  meta,
  htmlFor,
  searchId,
  highlighted: highlightedProp,
  responsiveStack = false,
  className = "",
  children,
}: SettingsRowProps) {
  const { ref, highlighted: contextHighlighted } = useSettingsSearchTarget(searchId);
  const highlighted = Boolean(highlightedProp ?? contextHighlighted);

  const labelNode = htmlFor ? (
    <label htmlFor={htmlFor} className="block text-[13.5px] font-medium text-strong leading-[1.4]">
      {label}
    </label>
  ) : (
    <span className="block text-[13.5px] font-medium text-strong leading-[1.4]">{label}</span>
  );

  return (
    <div
      ref={ref}
      tabIndex={searchId ? -1 : undefined}
      data-settings-search-id={searchId}
      data-settings-search-highlighted={highlighted ? "true" : undefined}
      className={`settings-row min-h-[58px] px-5 py-3.5 text-sm ${
        responsiveStack
          ? "flex flex-col items-stretch gap-2.5 @[640px]:flex-row @[640px]:items-center @[640px]:justify-between @[640px]:gap-6"
          : "flex items-center justify-between gap-6 max-[560px]:flex-wrap max-[560px]:gap-2.5"
      } ${highlighted ? "bg-hover/65 ring-1 ring-inset ring-focus/35" : ""} ${className}`.trim()}
    >
      <div className="min-w-0 flex-1">
        {labelNode}
        {meta && <div className="mt-0.5 text-xs text-muted leading-[1.5] break-words">{meta}</div>}
      </div>
      <div
        className={`flex items-center gap-2 flex-none min-w-0 max-w-full ${
          responsiveStack
            ? "justify-start @[640px]:justify-end w-full @[640px]:w-auto"
            : "justify-end"
        }`}
      >
        {children}
      </div>
    </div>
  );
}

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
}

export interface SettingsSegmentedProps<T extends string> {
  ariaLabel: string;
  value: T;
  options: ReadonlyArray<SegmentedOption<T>>;
  onChange: (value: T) => void;
  disabled?: boolean;
  className?: string;
}

/** Segmented switcher with concentric 8px/4px geometry, spring pill, and arrow-key navigation. */
export function SettingsSegmented<T extends string>({
  ariaLabel,
  value,
  options,
  onChange,
  disabled = false,
  className = "",
}: SettingsSegmentedProps<T>) {
  const pillGroupId = useId();
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (disabled || options.length <= 1) return;
    let nextIndex = -1;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      nextIndex = (index + 1) % options.length;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      nextIndex = (index - 1 + options.length) % options.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = options.length - 1;
    }
    if (nextIndex < 0) return;
    event.preventDefault();
    const target = options[nextIndex];
    if (target) {
      onChange(target.value);
      buttonRefs.current[nextIndex]?.focus();
    }
  };

  return (
    <LayoutGroup id={pillGroupId}>
      <fieldset
        aria-label={ariaLabel}
        className={`inline-flex items-center m-0 p-1 min-w-0 rounded-md bg-[var(--claude-tab-track-bg)] border border-ds-card-border/80 gap-0.5 ${className}`.trim()}
      >
        {options.map((option, index) => {
          const selected = option.value === value;
          return (
            <button
              key={option.value}
              ref={(node) => {
                buttonRefs.current[index] = node;
              }}
              type="button"
              aria-pressed={selected}
              disabled={disabled}
              onClick={() => onChange(option.value)}
              onKeyDown={(event) => handleKeyDown(event, index)}
              className={`claude-spring-press relative z-0 min-h-[26px] px-3 py-0.5 border-0 rounded-xs text-xs leading-[1.25] whitespace-nowrap cursor-[var(--control-cursor,pointer)] focus-visible:outline-offset-1 disabled:opacity-45 disabled:cursor-default ${
                selected
                  ? "text-[var(--claude-tab-active-fg)] font-medium"
                  : "bg-transparent text-muted hover:not-disabled:text-strong"
              }`}
            >
              {selected && (
                <AnimatedPill
                  layoutId={`segmented-${pillGroupId}`}
                  className="motion-pill--elevated"
                />
              )}
              <span className="relative z-10">{option.label}</span>
            </button>
          );
        })}
      </fieldset>
    </LayoutGroup>
  );
}

export interface SettingsCollapsibleProps {
  title: string;
  badge?: ReactNode;
  searchId?: string;
  defaultOpen?: boolean;
  className?: string;
  children: ReactNode;
}

/** Rounded 12px elevated disclosure card with smooth CSS grid-template-rows transition. */
export function SettingsCollapsible({
  title,
  badge,
  searchId,
  defaultOpen = false,
  className = "",
  children,
}: SettingsCollapsibleProps) {
  const [open, setOpen] = useState(defaultOpen);
  const [hasMounted, setHasMounted] = useState(defaultOpen);
  const contentRef = useRef<HTMLDivElement>(null);
  const { ref, highlighted } = useSettingsSearchTarget<HTMLElement>(searchId);

  useEffect(() => {
    if (highlighted) {
      setHasMounted(true);
      setOpen(true);
    }
  }, [highlighted]);

  useEffect(() => {
    const node = contentRef.current;
    if (!node) return;
    if (open) node.removeAttribute("inert");
    else node.setAttribute("inert", "");
  }, [open]);

  const toggle = () => {
    setOpen((prev) => {
      const next = !prev;
      if (next) setHasMounted(true);
      return next;
    });
  };

  return (
    <section
      ref={ref}
      data-settings-search-id={searchId}
      data-settings-search-highlighted={highlighted ? "true" : undefined}
      className={`rounded-lg border border-ds-card-border bg-[var(--claude-bg-elevated)] shadow-xs overflow-hidden ${
        highlighted ? "ring-2 ring-inset ring-focus/40" : ""
      } ${className}`.trim()}
      aria-label={title}
    >
      <button
        type="button"
        data-no-press="true"
        aria-expanded={open}
        onClick={toggle}
        className="settings-collapsible-trigger w-full flex items-center justify-between gap-3 px-5 min-h-[52px] py-3 border-0 bg-transparent text-[13.5px] font-medium text-strong text-left cursor-[var(--control-cursor,pointer)] hover:bg-hover/55 focus-visible:outline-offset-[-2px] transition-colors duration-[80ms]"
      >
        <span>{title}</span>
        <span className="flex items-center gap-2 text-xs text-muted flex-none">
          {badge}
          <ChevronDown
            size={15}
            strokeWidth={1.65}
            className={`transition-transform duration-200 ${open ? "rotate-180" : ""}`}
            aria-hidden="true"
          />
        </span>
      </button>
      <div
        ref={contentRef}
        className="claude-accordion-panel"
        data-open={open ? "true" : "false"}
        aria-hidden={!open}
      >
        <div className="min-h-0 overflow-hidden">
          {hasMounted && (
            <div
              className={`border-t border-ds-hairline/80 p-5 transition-opacity duration-150 ${
                open ? "opacity-100" : "opacity-0"
              }`}
            >
              {children}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

export interface SettingsMetricItem {
  label: string;
  value: string;
  meta?: string;
}

export interface SettingsMetricGridProps {
  items: readonly SettingsMetricItem[];
}

/** Three-column live telemetry metric strip designed to sit inside a SettingsGroup. */
export function SettingsMetricGrid({ items }: SettingsMetricGridProps) {
  return (
    <div className="grid grid-cols-3 max-[560px]:grid-cols-1 divide-x max-[560px]:divide-x-0 max-[560px]:divide-y divide-ds-hairline/80">
      {items.map((item) => (
        <div key={item.label} className="px-5 py-4 min-w-0">
          <div className="text-xs text-muted">{item.label}</div>
          <div className="mt-1 font-serif text-[19px] leading-tight font-medium text-strong tabular-nums truncate">
            {item.value}
          </div>
          {item.meta && <div className="mt-0.5 text-xs text-muted truncate">{item.meta}</div>}
        </div>
      ))}
    </div>
  );
}

/** Compacts verbose guest version banners while leaving full text available on hover. */
export function formatShortVersion(key: string, raw?: string): string {
  const value = raw?.trim();
  if (!value) return "—";
  switch (key) {
    case "chromium": {
      const match = /^(?:Chromium|Google Chrome)\s+([^\s]+)/i.exec(value);
      return match?.[1] || value;
    }
    case "claude":
      return value.replace(/\s*\(Claude Code\)\s*$/i, "").trim() || value;
    case "code-server": {
      const match = /^(\S+)\s+[0-9a-f]{7,}\s+with\s+Code\s+(\S+)/i.exec(value);
      return match ? `${match[1]} · Code ${match[2]}` : value;
    }
    case "mise":
      return value.split(/\s+/)[0] || value;
    case "git":
      return value.replace(/^git\s+version\s+/i, "").trim() || value;
    case "gh": {
      const match = /^gh\s+version\s+([^\s]+)/i.exec(value);
      return match?.[1] || value;
    }
    default:
      return value;
  }
}

/** Compacts verbose managed-version descriptions for compact table display. */
export function formatShortRequired(raw?: string): string {
  const value = raw?.trim();
  if (!value) return "—";
  if (value === "Debian security repository") return "Debian";
  if (value === "官方最新版（下载时解析）") return "官方最新";
  return value;
}
