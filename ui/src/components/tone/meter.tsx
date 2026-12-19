"use client";

import { Meter as BaseMeter } from "@base-ui/react/meter";
import * as React from "react";
import { useReducedMotion, useToneLocale } from "./portal";
import { ToneRollingNumber } from "./rolling-number";
import { type ToneLocale, toneCn } from "./utils";

export type ToneMeterTone = "neutral" | "accent" | "success" | "warning" | "danger" | "auto";

export interface ToneMeterThreshold {
  /** Scalar value along `[min, max]` where the precision threshold tick is placed. */
  value: number;
  tone?: Exclude<ToneMeterTone, "auto">;
  label?: string;
}

export interface ToneMeterProps {
  value: number;
  min?: number;
  max?: number;
  label?: string;
  showValue?: boolean;
  format?: Intl.NumberFormatOptions;
  formatValue?: (value: number, percent: number) => string;
  tone?: ToneMeterTone;
  size?: "sm" | "md";
  /** Optional discrete segment count (2–24) creating etched hardware-gauge tick slots along the track. */
  segments?: number;
  /** Optional threshold ticks (e.g. warning at 70%, hard quota at 90%) rendered with precision markers. */
  thresholds?: ReadonlyArray<ToneMeterThreshold>;
  ariaLabel?: string;
  "aria-label"?: string;
  locale?: ToneLocale;
  className?: string;
}

export const ToneMeter = React.forwardRef<HTMLDivElement, ToneMeterProps>(function ToneMeter(
  {
    value,
    min = 0,
    max = 100,
    label,
    showValue = true,
    format,
    formatValue,
    tone = "neutral",
    size = "md",
    segments,
    thresholds,
    ariaLabel,
    "aria-label": ariaLabelAttr,
    locale: localeProp,
    className = "",
  },
  ref,
) {
  const locale = useToneLocale(localeProp);
  const isZh = locale === "zh";
  const reduced = useReducedMotion();
  const safeSpan = max > min ? max - min : 100;
  const clamped = Math.min(max, Math.max(min, value));
  const pct = Math.round(((clamped - min) / safeSpan) * 100);

  const resolvedTone: Exclude<ToneMeterTone, "auto"> =
    tone === "auto" ? (pct >= 90 ? "danger" : pct >= 70 ? "warning" : "success") : tone;

  const fillVar: Record<Exclude<ToneMeterTone, "auto">, string> = {
    neutral: "var(--tone-primary)",
    accent: "var(--tone-accent)",
    success: "var(--tone-success)",
    warning: "var(--tone-warning)",
    danger: "var(--tone-danger)",
  };

  const trackHeight = size === "sm" ? "h-1.5" : "h-2";
  const segmentCount =
    segments !== undefined && Number.isFinite(segments)
      ? Math.max(2, Math.min(24, Math.round(segments)))
      : 0;
  const normalizedThresholds = React.useMemo(
    () =>
      (thresholds ?? [])
        .map((t) => ({
          ...t,
          pct: Math.min(100, Math.max(0, ((t.value - min) / safeSpan) * 100)),
        }))
        .filter((t) => t.pct > 0 && t.pct < 100),
    [thresholds, min, safeSpan],
  );
  const labeledThresholds = normalizedThresholds.filter((t) => Boolean(t.label));

  return (
    <BaseMeter.Root
      ref={ref}
      data-slot="meter"
      data-tone={resolvedTone}
      value={clamped}
      min={min}
      max={max}
      format={format}
      aria-label={!label ? (ariaLabelAttr ?? ariaLabel ?? (isZh ? "仪表" : "Meter")) : undefined}
      style={{ fontFamily: "var(--tone-font-sans)" }}
      className={toneCn("w-full min-w-0 space-y-1.5", className)}
    >
      {(label || showValue) && (
        <div className="flex items-center justify-between gap-2 text-[length:var(--tone-text-sm)]">
          {label ? (
            <BaseMeter.Label className="truncate font-medium text-[var(--tone-ink)]">
              {label}
            </BaseMeter.Label>
          ) : (
            <span />
          )}
          {showValue &&
            (formatValue ? (
              <span className="tone-tabular shrink-0 font-medium text-[var(--tone-ink-muted)]">
                {formatValue(clamped, pct)}
              </span>
            ) : format ? (
              <BaseMeter.Value className="tone-tabular shrink-0 font-medium text-[var(--tone-ink-muted)]" />
            ) : (
              <span className="inline-flex shrink-0 items-center font-medium text-[var(--tone-ink-muted)]">
                <BaseMeter.Value className="sr-only" />
                <ToneRollingNumber value={pct} suffix="%" decimals={0} />
              </span>
            ))}
        </div>
      )}
      <div className="relative w-full">
        <BaseMeter.Track
          className={toneCn(
            "relative w-full overflow-hidden rounded-[var(--tone-radius-pill)] bg-[var(--tone-bg-muted)]",
            segmentCount > 0 && "rounded-[var(--tone-radius-sm)]",
            trackHeight,
          )}
        >
          <BaseMeter.Indicator
            style={{ backgroundColor: fillVar[resolvedTone] }}
            className={toneCn(
              "h-full",
              !reduced &&
                "transition-[width,background-color] duration-[var(--tone-dur-panel)] ease-[var(--tone-ease-out)]",
              segmentCount > 0
                ? "rounded-[var(--tone-radius-sm)]"
                : "rounded-[var(--tone-radius-pill)]",
            )}
          />
          {segmentCount > 0 && (
            <div aria-hidden="true" className="pointer-events-none absolute inset-0">
              {Array.from(
                { length: segmentCount - 1 },
                (_, i) => ((i + 1) / segmentCount) * 100,
              ).map((leftPct) => (
                <span
                  key={`seg-${leftPct}`}
                  style={{ left: `${leftPct}%` }}
                  className="absolute inset-y-0 w-[2px] -translate-x-1/2 bg-[var(--tone-bg-surface)]"
                />
              ))}
            </div>
          )}
        </BaseMeter.Track>
        {normalizedThresholds.length > 0 && (
          <div aria-hidden="true" className="pointer-events-none absolute inset-0">
            {normalizedThresholds.map((t) => (
              <span
                key={`thresh-${t.value}-${t.pct}-${t.label ?? ""}`}
                title={t.label}
                style={{
                  left: `${t.pct}%`,
                  backgroundColor: fillVar[t.tone ?? "neutral"],
                }}
                className="absolute -inset-y-[2px] w-[1.5px] -translate-x-1/2 rounded-full ring-1 ring-[var(--tone-bg-surface)]"
              />
            ))}
          </div>
        )}
      </div>
      {labeledThresholds.length > 0 && (
        <div className="flex flex-wrap items-center justify-end gap-3 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-faint)]">
          {labeledThresholds.map((t) => (
            <span
              key={`lbl-${t.value}-${t.pct}-${t.label ?? ""}`}
              className="tone-tabular inline-flex items-center gap-1"
            >
              <span
                aria-hidden="true"
                style={{ backgroundColor: fillVar[t.tone ?? "neutral"] }}
                className="h-2.5 w-[1.5px] shrink-0 rounded-full"
              />
              <span>{t.label}</span>
            </span>
          ))}
        </div>
      )}
    </BaseMeter.Root>
  );
});

ToneMeter.displayName = "ToneMeter";

export const Meter = ToneMeter;
export type MeterProps = ToneMeterProps;
export type MeterTone = ToneMeterTone;
export type MeterThreshold = ToneMeterThreshold;
