import { ChevronDown } from "lucide-react";
import { createContext, type ReactNode, useContext, useEffect, useRef, useState } from "react";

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

/** Top-level heading row matching ZCode's operational settings hierarchy. */
export function SettingsPageHeader({ title, actions }: SettingsPageHeaderProps) {
  return (
    <header className="flex items-center justify-between gap-3 mb-6">
      <h2 className="m-0 text-[24px] leading-[1.25] font-semibold tracking-[-0.02em] text-strong">
        {title}
      </h2>
      {actions && <div className="flex items-center gap-2 flex-none">{actions}</div>}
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

/** Grouped card container with crisp ZCode 12px radius and hairline dividers. */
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
        <div className="flex items-center justify-between gap-2 px-0.5 mb-2.5 min-h-[22px]">
          {title ? (
            <h3 className="m-0 text-[15px] leading-[1.35] font-semibold text-strong">{title}</h3>
          ) : (
            <span />
          )}
          {action && <div className="flex items-center gap-2 flex-none">{action}</div>}
        </div>
      )}
      <div
        className={`rounded-xl border border-ds-card-border bg-ds-card divide-y divide-ds-hairline overflow-hidden ${
          highlighted ? "ring-1 ring-inset ring-strong/25" : ""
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
  className?: string;
  children: ReactNode;
}

/** Single two-column setting row pairing a concise label with an inline control. */
export function SettingsRow({
  label,
  meta,
  htmlFor,
  searchId,
  highlighted: highlightedProp,
  className = "",
  children,
}: SettingsRowProps) {
  const { ref, highlighted: contextHighlighted } = useSettingsSearchTarget(searchId);
  const highlighted = Boolean(highlightedProp ?? contextHighlighted);

  const labelNode = htmlFor ? (
    <label htmlFor={htmlFor} className="block text-sm font-medium text-strong leading-[1.35]">
      {label}
    </label>
  ) : (
    <span className="block text-sm font-medium text-strong leading-[1.35]">{label}</span>
  );

  return (
    <div
      ref={ref}
      tabIndex={searchId ? -1 : undefined}
      data-settings-search-id={searchId}
      data-settings-search-highlighted={highlighted ? "true" : undefined}
      className={`settings-row flex items-center justify-between gap-4 min-h-[48px] px-4 py-3 text-sm max-[560px]:flex-wrap max-[560px]:gap-2 ${
        highlighted ? "bg-hover ring-1 ring-inset ring-strong/20" : ""
      } ${className}`.trim()}
    >
      <div className="min-w-0 flex-1">
        {labelNode}
        {meta && <div className="mt-0.5 text-xs text-muted leading-[1.35] break-words">{meta}</div>}
      </div>
      <div className="flex items-center justify-end gap-2 flex-none min-w-0 max-w-full">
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

/** Compact ZCode segmented switcher for mutually exclusive options. */
export function SettingsSegmented<T extends string>({
  ariaLabel,
  value,
  options,
  onChange,
  disabled = false,
  className = "",
}: SettingsSegmentedProps<T>) {
  return (
    <fieldset
      aria-label={ariaLabel}
      className={`inline-flex items-center m-0 p-0.5 min-w-0 rounded-md bg-ds-control-bg border border-ds-card-border gap-0.5 ${className}`.trim()}
    >
      {options.map((option) => {
        const selected = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={selected}
            disabled={disabled}
            onClick={() => onChange(option.value)}
            className={`min-h-[24px] px-2.5 py-0.5 border-0 rounded-sm text-xs leading-[1.25] whitespace-nowrap cursor-[var(--control-cursor,pointer)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-strong/30 disabled:opacity-45 disabled:cursor-default ${
              selected
                ? "bg-paper text-strong font-medium shadow-xs"
                : "bg-transparent text-muted hover:not-disabled:text-strong"
            }`}
          >
            {option.label}
          </button>
        );
      })}
    </fieldset>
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

/** Rounded 12px disclosure card for secondary configuration groups. */
export function SettingsCollapsible({
  title,
  badge,
  searchId,
  defaultOpen = false,
  className = "",
  children,
}: SettingsCollapsibleProps) {
  const [open, setOpen] = useState(defaultOpen);
  const { ref, highlighted } = useSettingsSearchTarget<HTMLElement>(searchId);

  useEffect(() => {
    if (highlighted) setOpen(true);
  }, [highlighted]);

  return (
    <section
      ref={ref}
      data-settings-search-id={searchId}
      data-settings-search-highlighted={highlighted ? "true" : undefined}
      className={`rounded-xl border border-ds-card-border bg-ds-card overflow-hidden ${
        highlighted ? "ring-1 ring-inset ring-strong/20" : ""
      } ${className}`.trim()}
      aria-label={title}
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        className="w-full flex items-center justify-between gap-3 px-4 min-h-[44px] py-2 border-0 bg-transparent text-sm font-medium text-strong text-left cursor-[var(--control-cursor,pointer)] hover:bg-hover/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-strong/25"
      >
        <span>{title}</span>
        <span className="flex items-center gap-2 text-xs text-muted flex-none">
          {badge}
          <ChevronDown
            size={14}
            className={`transition-transform duration-150 ${open ? "rotate-180" : ""}`}
            aria-hidden="true"
          />
        </span>
      </button>
      {open && <div className="border-t border-ds-hairline p-4">{children}</div>}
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
    <div className="grid grid-cols-3 max-[560px]:grid-cols-1 divide-x max-[560px]:divide-x-0 max-[560px]:divide-y divide-ds-hairline">
      {items.map((item) => (
        <div key={item.label} className="px-4 py-3 min-w-0">
          <div className="text-xs text-muted">{item.label}</div>
          <div className="mt-1 text-base font-semibold text-strong tabular-nums truncate">
            {item.value}
          </div>
          {item.meta && <div className="mt-0.5 text-2xs text-muted truncate">{item.meta}</div>}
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
