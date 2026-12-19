import {
  createContext,
  memo,
  type ReactNode,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  ToneCollapsible,
  ToneSegmentedControl,
  ToneSwitch,
  type ToneSwitchProps,
} from "../../components/tone";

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
  actions?: ReactNode;
}

/** Top-level settings heading row with unified Tone UI sans typography. */
export const SettingsPageHeader = memo(function SettingsPageHeader({
  title,
  actions,
}: SettingsPageHeaderProps) {
  return (
    <header className="flex items-end justify-between gap-4 border-b border-[var(--tone-border)] pb-5">
      <div className="min-w-0">
        <h2 className="tone-display-heading m-0 font-sans text-[length:var(--tone-text-2xl)] leading-[1.28] font-semibold text-[var(--tone-ink)]">
          {title}
        </h2>
      </div>
      {actions && <div className="flex flex-none items-center gap-2 pb-0.5">{actions}</div>}
    </header>
  );
});

export interface SettingsGroupProps {
  title?: string;
  action?: ReactNode;
  className?: string;
  ariaLabel?: string;
  searchId?: string;
  children: ReactNode;
}

/** Razor-clean architectural neutral settings card with hairline dividers. */
export const SettingsGroup = memo(function SettingsGroup({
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
      className={`tone-settings-section ${className}`.trim()}
      aria-label={ariaLabel || title || undefined}
    >
      {(title || action) && (
        <div className="mb-3 flex min-h-[22px] items-center justify-between gap-3 px-1">
          {title ? (
            <h3 className="m-0 text-[length:var(--tone-text-caption)] leading-[1.35] font-medium text-[var(--tone-ink-muted)]">
              {title}
            </h3>
          ) : (
            <span />
          )}
          {action && <div className="flex flex-none items-center gap-2">{action}</div>}
        </div>
      )}
      <div
        className={`tone-card @container divide-y divide-[var(--tone-border-subtle)] overflow-hidden rounded-[var(--tone-radius-xl)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] ${
          highlighted ? "ring-2 ring-[var(--tone-accent)]/45 ring-inset" : ""
        }`}
      >
        {children}
      </div>
    </section>
  );
});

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
export const SettingsRow = memo(function SettingsRow({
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
      className="block text-[13.5px] leading-[1.4] font-medium text-[var(--tone-ink)]"
    >
      {label}
    </label>
  ) : (
    <span className="block text-[13.5px] leading-[1.4] font-medium text-[var(--tone-ink)]">
      {label}
    </span>
  );

  return (
    <div
      ref={ref}
      tabIndex={searchId ? -1 : undefined}
      data-settings-search-id={searchId}
      data-settings-search-highlighted={highlighted ? "true" : undefined}
      className={`min-h-[54px] px-5 py-3 text-sm transition-[background-color,box-shadow] duration-[var(--tone-dur-instant)] ${
        responsiveStack
          ? "flex flex-col items-stretch gap-2.5 @[640px]:flex-row @[640px]:items-center @[640px]:justify-between @[640px]:gap-6"
          : "flex items-center justify-between gap-6 max-[560px]:flex-wrap max-[560px]:gap-2.5"
      } ${highlighted ? "bg-[var(--tone-bg-hover)] ring-1 ring-inset ring-[var(--tone-accent)]/35" : ""} ${className}`.trim()}
    >
      <div className="min-w-0 flex-1">
        {labelNode}
        {meta && (
          <div className="tone-wrap-phrase mt-0.5 text-[length:var(--tone-text-sm)] leading-[1.5] text-[var(--tone-ink-muted)]">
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
});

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
  /** @deprecated Retained as a no-op; ToneSegmentedControl follows the single-opinion Tone UI charter. */
  surface?: "subtle" | "glass";
  /** @deprecated Retained as a no-op; ToneSegmentedControl follows the single-opinion Tone UI charter. */
  tone?: "primary" | "surface";
  className?: string;
}

/** Settings segmented switcher delegated directly to ToneSegmentedControl. */
export function SettingsSegmented<T extends string>({
  ariaLabel,
  value,
  options,
  onChange,
  disabled = false,
  surface: _surface,
  tone: _tone,
  className = "",
}: SettingsSegmentedProps<T>) {
  void _surface;
  void _tone;
  return (
    <ToneSegmentedControl
      ariaLabel={ariaLabel}
      value={value}
      options={options}
      onChange={onChange}
      disabled={disabled}
      className={className}
    />
  );
}

/** Tone UI v1.3 toggle switch for settings rows and dialogs. */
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

/** Opaque disclosure card backed by ToneCollapsible (@base-ui/react/collapsible). */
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
  const { ref, highlighted } = useSettingsSearchTarget<HTMLElement>(searchId);

  useEffect(() => {
    if (highlighted) {
      setHasMounted(true);
      setOpen(true);
    }
  }, [highlighted]);

  return (
    <section
      ref={ref}
      data-settings-search-id={searchId}
      data-settings-search-highlighted={highlighted ? "true" : undefined}
      className={`tone-card overflow-hidden rounded-[var(--tone-radius-xl)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] ${
        highlighted ? "ring-2 ring-[var(--tone-accent)]/40 ring-inset" : ""
      } ${className}`.trim()}
      aria-label={title}
    >
      <ToneCollapsible
        variant="flush"
        open={open}
        onOpenChange={(next) => {
          if (next) setHasMounted(true);
          setOpen(next);
        }}
        triggerClassName="min-h-[50px] rounded-none px-5 py-3 text-[13.5px] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
        panelClassName="p-0"
        trigger={
          <span className="flex items-center justify-between gap-3">
            <span>{title}</span>
            {badge && (
              <span className="tone-tabular flex flex-none items-center gap-2 text-xs text-[var(--tone-ink-muted)] tabular-nums">
                {badge}
              </span>
            )}
          </span>
        }
      >
        {hasMounted ? (
          <div className="border-t border-[var(--tone-border-subtle)] px-2.5 pt-4 pb-2.5">
            {children}
          </div>
        ) : null}
      </ToneCollapsible>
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
export const SettingsMetricGrid = memo(function SettingsMetricGrid({
  items,
}: SettingsMetricGridProps) {
  return (
    <div className="grid grid-cols-3 divide-x divide-[var(--tone-border-subtle)] max-[560px]:grid-cols-1 max-[560px]:divide-x-0 max-[560px]:divide-y">
      {items.map((item) => (
        <div key={item.label} className="min-w-0 px-5 py-4">
          <div className="text-xs text-[var(--tone-ink-muted)]">{item.label}</div>
          <div className="tone-tabular mt-1 truncate font-sans text-[21px] leading-tight font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)] tabular-nums">
            {item.value}
          </div>
          {item.meta && (
            <div className="tone-tabular mt-0.5 truncate text-xs text-[var(--tone-ink-muted)] tabular-nums">
              {item.meta}
            </div>
          )}
        </div>
      ))}
    </div>
  );
});

/** Compacts verbose guest version banners while leaving full text available on hover. */
export function formatShortVersion(key: string, raw?: string): string {
  const value = raw?.trim();
  if (!value) return "";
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
  if (!value) return "";
  if (value === "Debian security repository") return "Debian";
  if (value === "官方最新版（下载时解析）") return "官方最新";
  return value;
}
