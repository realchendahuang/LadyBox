"use client";

import { AlertCircle, AlertTriangle, CheckCircle2, Info, Sparkles, X } from "lucide-react";
import * as React from "react";
import { TONE_ICON_STROKE } from "./icon";
import { useToneLocale } from "./portal";
import { ToneCollapse } from "./presence";
import { type ToneLocale, toneCn } from "./utils";

export type ToneBannerTone =
  | "neutral"
  | "info"
  | "success"
  | "warning"
  | "danger"
  | "destructive"
  | "ai";

export interface ToneBannerProps extends React.HTMLAttributes<HTMLDivElement> {
  tone?: ToneBannerTone;
  title?: string;
  children?: React.ReactNode;
  icon?: React.ReactNode;
  action?: React.ReactNode;
  dismissible?: boolean;
  onDismiss?: () => void;
  sticky?: boolean;
  locale?: ToneLocale;
}

/**
 * Full-width page-level announcement banner with restrained semantic fills, action slot, and dismissible state.
 */
export const ToneBanner = React.forwardRef<HTMLDivElement, ToneBannerProps>(function ToneBanner(
  {
    tone = "neutral",
    title,
    children,
    icon,
    action,
    dismissible = false,
    onDismiss,
    sticky = false,
    locale: localeProp,
    className = "",
    style,
    ...rest
  },
  ref,
) {
  const isZh = useToneLocale(localeProp) === "zh";
  const [dismissed, setDismissed] = React.useState(false);

  const resolvedTone = tone === "danger" ? "destructive" : tone;
  const palette = {
    neutral: {
      surface:
        "border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink-secondary)]",
      titleColor: "var(--tone-ink)",
      defaultIcon: (
        <Info
          size={15}
          strokeWidth={TONE_ICON_STROKE}
          absoluteStrokeWidth
          className="shrink-0 text-[var(--tone-ink-muted)]"
        />
      ),
    },
    info: {
      surface:
        "border-[var(--tone-info-border)] bg-[var(--tone-info-soft)] text-[var(--tone-ink-secondary)]",
      titleColor: "var(--tone-info-ink)",
      defaultIcon: (
        <Info
          size={15}
          strokeWidth={TONE_ICON_STROKE}
          absoluteStrokeWidth
          className="shrink-0 text-[var(--tone-info)]"
        />
      ),
    },
    success: {
      surface:
        "border-[var(--tone-success-border)] bg-[var(--tone-success-soft)] text-[var(--tone-ink-secondary)]",
      titleColor: "var(--tone-success-ink)",
      defaultIcon: (
        <CheckCircle2
          size={15}
          strokeWidth={TONE_ICON_STROKE}
          absoluteStrokeWidth
          className="shrink-0 text-[var(--tone-success)]"
        />
      ),
    },
    warning: {
      surface:
        "border-[var(--tone-warning-border)] bg-[var(--tone-warning-soft)] text-[var(--tone-ink-secondary)]",
      titleColor: "var(--tone-warning-ink)",
      defaultIcon: (
        <AlertTriangle
          size={15}
          strokeWidth={TONE_ICON_STROKE}
          absoluteStrokeWidth
          className="shrink-0 text-[var(--tone-warning)]"
        />
      ),
    },
    destructive: {
      surface:
        "border-[var(--tone-danger-border)] bg-[var(--tone-danger-soft)] text-[var(--tone-ink-secondary)]",
      titleColor: "var(--tone-danger-ink)",
      defaultIcon: (
        <AlertCircle
          size={15}
          strokeWidth={TONE_ICON_STROKE}
          absoluteStrokeWidth
          className="shrink-0 text-[var(--tone-danger)]"
        />
      ),
    },
    ai: {
      surface:
        "border-[var(--tone-ai-border)] bg-[var(--tone-ai-soft)] text-[var(--tone-ink-secondary)]",
      titleColor: "var(--tone-ai-ink)",
      defaultIcon: (
        <Sparkles
          size={15}
          strokeWidth={TONE_ICON_STROKE}
          absoluteStrokeWidth
          className="shrink-0 text-[var(--tone-ai)]"
        />
      ),
    },
  }[resolvedTone];

  const bannerNode = (
    // biome-ignore lint/a11y/useAriaPropsSupportedByRole: dynamic role is always alert or region, both supporting aria-label
    <div
      ref={ref}
      role={resolvedTone === "destructive" ? "alert" : "region"}
      aria-label={title ?? (isZh ? "系统通知横幅" : "Announcement banner")}
      style={{
        fontFamily: "var(--tone-font-sans)",
        ...(sticky && !dismissible ? { zIndex: "var(--tone-z-sticky, 20)" } : {}),
        ...style,
      }}
      className={toneCn(
        "flex w-full min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-2 border-y px-4 py-2.5 text-[length:var(--tone-text-caption)]",
        sticky && !dismissible && "sticky top-0",
        palette.surface,
        className,
      )}
      {...rest}
    >
      <div className="flex min-w-0 flex-1 items-center gap-2.5">
        {icon ?? palette.defaultIcon}
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
          {title && (
            <span style={{ color: palette.titleColor }} className="font-semibold">
              {title}
            </span>
          )}
          {children && <span className="leading-snug">{children}</span>}
        </div>
      </div>

      {(action || dismissible) && (
        <div className="flex shrink-0 items-center gap-2">
          {action}
          {dismissible && (
            <button
              type="button"
              onClick={() => {
                setDismissed(true);
                onDismiss?.();
              }}
              aria-label={isZh ? "关闭横幅" : "Dismiss banner"}
              className="tone-focus tone-touch-target inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-[var(--tone-radius-sm)] text-[var(--tone-ink-muted)] transition-colors hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
            >
              <X size={14} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            </button>
          )}
        </div>
      )}
    </div>
  );

  if (!dismissible) return bannerNode;

  return (
    <ToneCollapse
      open={!dismissed}
      unmountOnExit
      className={sticky ? "sticky top-0 w-full" : "w-full"}
      style={sticky ? { zIndex: "var(--tone-z-sticky, 20)" } : undefined}
    >
      {bannerNode}
    </ToneCollapse>
  );
});

ToneBanner.displayName = "ToneBanner";

export const Banner = ToneBanner;
export type BannerProps = ToneBannerProps;
export type BannerTone = ToneBannerTone;
