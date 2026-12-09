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
import {
  TONE_ICON_STROKE,
  ToneLiquidLens,
  ToneSwitch,
  type ToneSwitchProps,
  triggerToneHaptic,
  triggerToneSound,
  useToneMotionEnabled,
} from "../../components/tone";
import { LayoutGroup, m, TONE_SPRING_SNAPPY } from "../../motion";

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

/** Top-level settings heading row with unified Tone UI v12 sans typography. */
export function SettingsPageHeader({ title, actions }: SettingsPageHeaderProps) {
  return (
    <header className="flex items-end justify-between gap-4 border-b border-[var(--tone-border,var(--dh-border))] pb-5">
      <div className="min-w-0">
        <h2 className="tone-display-heading dh-display-heading m-0 font-sans text-[length:var(--tone-text-2xl,24px)] leading-[1.28] font-semibold tracking-[-0.025em] text-[var(--tone-ink,var(--dh-ink))]">
          {title}
        </h2>
      </div>
      {actions && <div className="flex flex-none items-center gap-2 pb-0.5">{actions}</div>}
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

/** Razor-clean architectural neutral settings card with hairline dividers. */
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
        <div className="mb-3 flex min-h-[22px] items-center justify-between gap-3 px-1">
          {title ? (
            <h3 className="m-0 text-[13px] leading-[1.35] font-medium text-[var(--tone-ink-muted,var(--dh-ink-muted))]">
              {title}
            </h3>
          ) : (
            <span />
          )}
          {action && <div className="flex flex-none items-center gap-2">{action}</div>}
        </div>
      )}
      <div
        className={`tone-card dh-card @container divide-y divide-[var(--tone-border-subtle)] overflow-hidden rounded-[20px] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] ${
          highlighted ? "ring-2 ring-[var(--tone-accent,var(--dh-accent))]/45 ring-inset" : ""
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
    <label
      htmlFor={htmlFor}
      className="block text-[13.5px] leading-[1.4] font-medium text-[var(--tone-ink,var(--dh-ink))]"
    >
      {label}
    </label>
  ) : (
    <span className="block text-[13.5px] leading-[1.4] font-medium text-[var(--tone-ink,var(--dh-ink))]">
      {label}
    </span>
  );

  return (
    <div
      ref={ref}
      tabIndex={searchId ? -1 : undefined}
      data-settings-search-id={searchId}
      data-settings-search-highlighted={highlighted ? "true" : undefined}
      className={`settings-row min-h-[54px] px-5 py-3 text-sm transition-[background-color,box-shadow] duration-[var(--tone-dur-instant,75ms)] ${
        responsiveStack
          ? "flex flex-col items-stretch gap-2.5 @[640px]:flex-row @[640px]:items-center @[640px]:justify-between @[640px]:gap-6"
          : "flex items-center justify-between gap-6 max-[560px]:flex-wrap max-[560px]:gap-2.5"
      } ${highlighted ? "bg-[var(--tone-bg-hover,var(--dh-bg-hover))] ring-1 ring-inset ring-[var(--tone-accent,var(--dh-accent))]/35" : ""} ${className}`.trim()}
    >
      <div className="min-w-0 flex-1">
        {labelNode}
        {meta && (
          <div className="tone-wrap-phrase dh-wrap-phrase mt-0.5 text-xs leading-[1.5] text-[var(--tone-ink-muted,var(--dh-ink-muted))]">
            {meta}
          </div>
        )}
      </div>
      <div
        className={`flex max-w-full min-w-0 flex-none items-center gap-2 ${
          responsiveStack
            ? "w-full justify-start @[640px]:w-auto @[640px]:justify-end"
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
  surface?: "subtle" | "glass";
  tone?: "primary" | "surface";
  className?: string;
}

/** WebGL2 Liquid Glass pill segmented switcher matching canonical ToneSegmentedControl. */
export function SettingsSegmented<T extends string>({
  ariaLabel,
  value,
  options,
  onChange,
  disabled = false,
  surface = "glass",
  tone = "surface",
  className = "",
}: SettingsSegmentedProps<T>) {
  const pillGroupId = useId();
  const [hoveredValue, setHoveredValue] = useState<string | null>(null);
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const selectOption = (next: T) => {
    if (next !== value) {
      triggerToneHaptic("selection");
      triggerToneSound("tick");
    }
    onChange(next);
  };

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
      selectOption(target.value);
      buttonRefs.current[nextIndex]?.focus();
    }
  };

  const motionEnabled = useToneMotionEnabled();
  const useGlassPill = surface === "glass";
  const isSolidTone = tone === "primary";

  const activePillClass = `pointer-events-none absolute inset-0 transition-opacity duration-100 [[data-tone-lens-moving='true']_&]:opacity-0 ${
    useGlassPill ? "rounded-full" : "rounded-[var(--tone-radius-sm,6px)]"
  } ${
    isSolidTone
      ? "bg-[var(--tone-primary)] shadow-[var(--tone-shadow-xs)]"
      : "tone-glass-pill-active"
  }`;

  const buttons = options.map((option, index) => {
    const selected = option.value === value;
    const hovered = hoveredValue === option.value && !selected && !disabled;
    return (
      <button
        key={option.value}
        ref={(node) => {
          buttonRefs.current[index] = node;
        }}
        type="button"
        aria-pressed={selected}
        disabled={disabled}
        onMouseEnter={() => {
          if (!disabled) setHoveredValue(option.value);
        }}
        onClick={() => selectOption(option.value)}
        onKeyDown={(event) => handleKeyDown(event, index)}
        className={`tone-pressable dh-press relative z-0 min-h-[26px] border-0 px-3 py-0.5 ${
          useGlassPill ? "rounded-full" : "rounded-[var(--tone-radius-sm,6px)]"
        } tone-tabular cursor-[var(--control-cursor,pointer)] text-xs leading-[1.25] whitespace-nowrap tabular-nums transition-colors duration-[var(--tone-dur-micro,110ms)] focus-visible:shadow-[var(--tone-shadow-focus,var(--dh-shadow-focus))] focus-visible:outline-none disabled:cursor-default disabled:opacity-45 ${
          selected
            ? isSolidTone
              ? "font-medium text-[var(--tone-ink-on-primary,var(--dh-ink-on-primary))]"
              : "font-medium text-[var(--tone-ink,var(--dh-ink))]"
            : "bg-transparent text-[var(--tone-ink-muted,var(--dh-ink-muted))] hover:not-disabled:text-[var(--tone-ink,var(--dh-ink))]"
        }`}
      >
        {hovered &&
          (motionEnabled ? (
            <m.span
              layoutId={`segmented-hover-${pillGroupId}`}
              transition={TONE_SPRING_SNAPPY}
              aria-hidden="true"
              className={`pointer-events-none absolute inset-0 bg-black/[0.04] dark:bg-white/[0.07] ${
                useGlassPill ? "rounded-full" : "rounded-[var(--tone-radius-sm,6px)]"
              }`}
            />
          ) : (
            <span
              aria-hidden="true"
              className={`pointer-events-none absolute inset-0 bg-black/[0.04] dark:bg-white/[0.07] ${
                useGlassPill ? "rounded-full" : "rounded-[var(--tone-radius-sm,6px)]"
              }`}
            />
          ))}
        {selected &&
          (motionEnabled ? (
            <m.span
              layoutId={`segmented-${pillGroupId}`}
              data-pill-id={`segmented-${pillGroupId}`}
              data-tone-glass-highlight=""
              transition={TONE_SPRING_SNAPPY}
              aria-hidden="true"
              className={activePillClass}
            />
          ) : (
            <span
              data-pill-id={`segmented-${pillGroupId}`}
              data-tone-glass-highlight=""
              aria-hidden="true"
              className={activePillClass}
            />
          ))}
        <span className="relative z-10">{option.label}</span>
      </button>
    );
  });

  return (
    <LayoutGroup id={pillGroupId}>
      <fieldset
        aria-label={ariaLabel}
        data-tone-glass-host=""
        onMouseLeave={() => setHoveredValue(null)}
        className={`relative inline-flex items-center m-0 p-1 min-w-0 gap-0.5 border-0 select-none ${
          useGlassPill ? "rounded-full" : "rounded-[var(--tone-radius-md,8px)]"
        } bg-black/[0.055] dark:bg-white/[0.08] ${className}`.trim()}
      >
        <ToneLiquidLens value={value} disabled={disabled || !motionEnabled} />
        {buttons}
      </fieldset>
    </LayoutGroup>
  );
}

/** WebGL2 Liquid Glass toggle switch for settings rows and dialogs. */
export function SettingsSwitch(props: ToneSwitchProps) {
  return <ToneSwitch {...props} />;
}

export interface SettingsCollapsibleProps {
  title: string;
  badge?: ReactNode;
  searchId?: string;
  defaultOpen?: boolean;
  className?: string;
  children: ReactNode;
}

/** Opaque disclosure card with smooth CSS grid-template-rows transition. */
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
      className={`tone-card dh-card border border-[var(--tone-border)] rounded-[20px] bg-[var(--tone-bg-surface)] overflow-hidden ${
        highlighted ? "ring-2 ring-inset ring-[var(--tone-accent,var(--dh-accent))]/40" : ""
      } ${className}`.trim()}
      aria-label={title}
    >
      <button
        type="button"
        data-no-press="true"
        aria-expanded={open}
        onClick={toggle}
        className="settings-collapsible-trigger flex min-h-[50px] w-full cursor-[var(--control-cursor,pointer)] items-center justify-between gap-3 border-0 bg-transparent px-5 py-3 text-left text-[13.5px] font-medium text-[var(--tone-ink,var(--dh-ink))] transition-colors duration-[var(--tone-dur-micro,110ms)] hover:bg-[var(--tone-bg-hover)] focus-visible:shadow-[var(--tone-shadow-focus,var(--dh-shadow-focus))] focus-visible:outline-none"
      >
        <span>{title}</span>
        <span className="tone-tabular dh-tabular flex flex-none items-center gap-2 text-xs text-[var(--tone-ink-muted,var(--dh-ink-muted))] tabular-nums">
          {badge}
          <ChevronDown
            size={15}
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
            className={`transition-transform duration-[var(--tone-dur-control,160ms)] ${open ? "rotate-180" : ""}`}
            aria-hidden="true"
          />
        </span>
      </button>
      <div
        ref={contentRef}
        className="dh-accordion-panel"
        data-open={open ? "true" : "false"}
        aria-hidden={!open}
      >
        <div className="min-h-0 overflow-hidden">
          {hasMounted && (
            <div
              className={`border-t border-[var(--tone-border-subtle)] p-5 transition-opacity duration-[var(--tone-dur-control,160ms)] ${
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
    <div className="grid grid-cols-3 divide-x divide-[var(--tone-border-subtle,var(--dh-border-subtle))] max-[560px]:grid-cols-1 max-[560px]:divide-x-0 max-[560px]:divide-y">
      {items.map((item) => (
        <div key={item.label} className="min-w-0 px-5 py-4">
          <div className="text-xs text-[var(--tone-ink-muted,var(--dh-ink-muted))]">
            {item.label}
          </div>
          <div className="tone-tabular dh-tabular mt-1 truncate font-sans text-[21px] leading-tight font-semibold tracking-[-0.02em] text-[var(--tone-ink,var(--dh-ink))] tabular-nums">
            {item.value}
          </div>
          {item.meta && (
            <div className="tone-tabular dh-tabular mt-0.5 truncate text-xs text-[var(--tone-ink-muted,var(--dh-ink-muted))] tabular-nums">
              {item.meta}
            </div>
          )}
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
