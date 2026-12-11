"use client";

import { motion } from "motion/react";
import * as React from "react";
import {
  resolveToneTransition,
  TONE_DURATIONS,
  TONE_EASE_DRAWER,
  TONE_INSTANT_TRANSITION,
} from "../../motion";
import { useToneLocale, useToneMotionMode } from "./portal";
import { ToneRollingNumber } from "./rolling-number";
import { type ToneLocale, toneCn } from "./utils";

export type ToneProgressRingSize = "xs" | "sm" | "md" | "lg";

export type ToneProgressRingTone = "default" | "accent" | "success" | "warning" | "danger" | "auto";

export interface ToneProgressRingProps extends React.HTMLAttributes<HTMLDivElement> {
  /** Current progress value (ignored when `indeterminate` is `true`). */
  value?: number;
  /** Maximum value (default `100`). */
  max?: number;
  /** Render a continuous indeterminate orbit spinner. */
  indeterminate?: boolean;
  /** Optical size preset (default `"md"`). */
  size?: ToneProgressRingSize;
  /**
   * Semantic stroke tone (default `"default"`).
   * `"auto"` maps `< 40%` to danger, `40%–74%` to warning, and `>= 75%` to success.
   */
  tone?: ToneProgressRingTone;
  /** Optional custom stroke width in px (defaults to optical 1.5px–proportional preset). */
  strokeWidth?: number;
  /** Show center percentage readout (best on `"md"` / `"lg"`). */
  showValue?: boolean;
  /** Custom formatter for center readout when `showValue` is enabled. */
  formatValue?: (pct: number, value: number, max: number) => React.ReactNode;
  /** Accessible label for screen readers (also displayed as fallback aria-label). */
  label?: string;
  /** Optional custom center content (overrides `showValue` percentage readout). */
  children?: React.ReactNode;
  trackClassName?: string;
  locale?: ToneLocale;
}

const PROGRESS_RING_METRICS: Record<
  ToneProgressRingSize,
  { px: number; stroke: number; labelClass: string }
> = {
  xs: { px: 16, stroke: 1.5, labelClass: "text-[length:var(--tone-text-xs)]" },
  sm: { px: 24, stroke: 1.5, labelClass: "text-[length:var(--tone-text-xs)]" },
  md: { px: 42, stroke: 2, labelClass: "text-[length:var(--tone-text-sm)]" },
  lg: { px: 64, stroke: 2.5, labelClass: "text-[length:var(--tone-text-caption)]" },
};

function resolveProgressRingStrokeColor(tone: ToneProgressRingTone, pct: number): string {
  if (tone === "auto") {
    if (pct >= 75) return "var(--tone-success)";
    if (pct >= 40) return "var(--tone-warning)";
    return "var(--tone-danger)";
  }
  switch (tone) {
    case "accent":
      return "var(--tone-accent)";
    case "success":
      return "var(--tone-success)";
    case "warning":
      return "var(--tone-warning)";
    case "danger":
      return "var(--tone-danger)";
    default:
      return "var(--tone-primary)";
  }
}

export const ToneProgressRing = React.forwardRef<HTMLDivElement, ToneProgressRingProps>(
  function ToneProgressRing(
    {
      value = 0,
      max = 100,
      indeterminate = false,
      size = "md",
      tone = "default",
      strokeWidth: strokeWidthProp,
      showValue = false,
      formatValue,
      label,
      children,
      trackClassName = "",
      locale: localeProp,
      className = "",
      style,
      ...rest
    },
    ref,
  ) {
    const isZh = useToneLocale(localeProp) === "zh";
    const motionMode = useToneMotionMode();
    const reduced = motionMode !== "normal";
    const ringTx = resolveToneTransition(
      { duration: TONE_DURATIONS.roll, ease: TONE_EASE_DRAWER },
      motionMode,
      TONE_INSTANT_TRANSITION,
    );

    const safeMax = Number.isFinite(max) && max > 0 ? max : 100;
    const clampedValue = Number.isFinite(value) ? Math.min(safeMax, Math.max(0, value)) : 0;
    const pct = (clampedValue / safeMax) * 100;
    const roundedPct = Math.round(pct);

    const metric = PROGRESS_RING_METRICS[size];
    const px = metric.px;
    const stroke = strokeWidthProp ?? metric.stroke;
    const radius = Math.max(1, (px - stroke) / 2);
    const circumference = 2 * Math.PI * radius;
    const targetOffset = indeterminate ? circumference * 0.72 : circumference * (1 - pct / 100);

    const strokeColor = resolveProgressRingStrokeColor(tone, pct);
    const centerNode =
      children !== undefined ? (
        children
      ) : showValue && !indeterminate ? (
        formatValue ? (
          formatValue(pct, clampedValue, safeMax)
        ) : (
          <ToneRollingNumber value={roundedPct} suffix="%" decimals={0} locale={localeProp} />
        )
      ) : null;

    return (
      <div
        ref={ref}
        role="progressbar"
        aria-label={label ?? (isZh ? "进度" : "Progress")}
        aria-valuemin={0}
        aria-valuemax={safeMax}
        aria-valuenow={indeterminate ? undefined : clampedValue}
        aria-valuetext={indeterminate ? (isZh ? "进行中" : "In progress") : `${roundedPct}%`}
        style={{
          width: px,
          height: px,
          fontFamily: "var(--tone-font-sans)",
          ...style,
        }}
        className={toneCn(
          "relative inline-flex shrink-0 items-center justify-center select-none",
          className,
        )}
        {...rest}
      >
        <svg
          width={px}
          height={px}
          viewBox={`0 0 ${px} ${px}`}
          fill="none"
          aria-hidden="true"
          className={toneCn("block", indeterminate && !reduced && "tone-spinner")}
        >
          <circle
            cx={px / 2}
            cy={px / 2}
            r={radius}
            stroke="var(--tone-bg-muted)"
            strokeWidth={stroke}
            className={trackClassName}
          />
          {indeterminate ? (
            <circle
              cx={px / 2}
              cy={px / 2}
              r={radius}
              stroke={strokeColor}
              strokeWidth={stroke}
              strokeLinecap="round"
              strokeDasharray={circumference}
              strokeDashoffset={targetOffset}
              transform={`rotate(-90 ${px / 2} ${px / 2})`}
            />
          ) : (
            <motion.circle
              cx={px / 2}
              cy={px / 2}
              r={radius}
              stroke={strokeColor}
              strokeWidth={stroke}
              strokeLinecap="round"
              strokeDasharray={circumference}
              initial={reduced ? false : { strokeDashoffset: circumference }}
              animate={{ strokeDashoffset: targetOffset }}
              transition={ringTx}
              className="transition-[stroke] duration-[var(--tone-dur-sheet)]"
              transform={`rotate(-90 ${px / 2} ${px / 2})`}
            />
          )}
        </svg>
        {centerNode !== null && (
          <span
            className={toneCn(
              "tone-tabular pointer-events-none absolute inset-0 flex items-center justify-center leading-none font-semibold text-[var(--tone-ink)]",
              metric.labelClass,
            )}
          >
            {centerNode}
          </span>
        )}
      </div>
    );
  },
);

ToneProgressRing.displayName = "ToneProgressRing";

export const ProgressRing = ToneProgressRing;
export type ProgressRingSize = ToneProgressRingSize;
export type ProgressRingTone = ToneProgressRingTone;
export type ProgressRingProps = ToneProgressRingProps;
