"use client";

import { motion } from "motion/react";
import * as React from "react";
import {
  resolveToneTransition,
  TONE_DURATIONS,
  TONE_EASE_OUT,
  TONE_INSTANT_TRANSITION,
} from "../../motion";
import { ToneCard, type ToneCardVariant } from "./card";
import { useToneLocale, useToneMotionMode } from "./portal";
import { ToneRollingNumber } from "./rolling-number";
import { ToneSkeleton } from "./skeleton";
import { formatToneNumber, type ToneLocale, toneCn } from "./utils";

export interface ToneKpiCardTarget {
  current: number;
  goal: number;
  label?: string;
  showPercent?: boolean;
}

export interface ToneKpiCardSecondaryMetric {
  label: string;
  value: React.ReactNode;
}

export interface ToneKpiCardProps {
  label: string;
  value: number | string;
  prefix?: string;
  suffix?: string;
  decimals?: number;
  delta?: string;
  deltaTone?: "success" | "danger" | "neutral";
  /** Optional concise comparison subtitle (e.g. `"vs last 30d"`). */
  comparison?: string;
  /** Optional mini trend values rendered as a precision SVG sparkline. */
  sparkline?: ReadonlyArray<number>;
  /** Optional opt-in <= 220ms draw animation for the KPI sparkline (default `false`). */
  sparklineAnimate?: boolean;
  icon?: React.ReactNode;
  /** Optional status slot rendered in the top-right header (e.g. a `ToneBadge`). */
  status?: React.ReactNode;
  /** Optional goal progress bar (4px precision track + tabular target readout). */
  target?: ToneKpiCardTarget;
  /** Optional secondary comparison metric row rendered beneath the primary KPI. */
  secondaryMetric?: ToneKpiCardSecondaryMetric;
  /** Optional footer slot rendered beneath a hairline divider. */
  footer?: React.ReactNode;
  /** Optional click drill-down handler. */
  onClick?: () => void;
  /** Optional navigation drill-down link. */
  href?: string;
  /** Visual emphasis: `"default"` dashboard card or `"hero"` telemetry readout. */
  appearance?: "default" | "hero";
  /** Optional card surface variant. */
  variant?: ToneCardVariant;
  /** @deprecated Legacy optical layer prop retained as a no-op. */
  live?: boolean;
  /** @deprecated Legacy optical layer prop retained as a no-op. */
  backdropRef?: React.RefObject<HTMLElement | null>;
  animateNumber?: boolean;
  loading?: boolean;
  locale?: ToneLocale;
  className?: string;
}

export function ToneKpiCard({
  label,
  value,
  prefix,
  suffix,
  decimals,
  delta,
  deltaTone = "success",
  comparison,
  sparkline,
  sparklineAnimate = false,
  icon,
  status,
  target,
  secondaryMetric,
  footer,
  onClick,
  href,
  appearance = "default",
  variant = "default",
  live = false,
  backdropRef,
  animateNumber = true,
  loading = false,
  locale: localeProp,
  className = "",
}: ToneKpiCardProps) {
  const isZh = useToneLocale(localeProp) === "zh";
  const sparkId = React.useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const motionMode = useToneMotionMode();
  const reduced = motionMode !== "normal";

  const deltaBadgeClass =
    deltaTone === "success"
      ? "border-[var(--tone-success-border)] bg-[var(--tone-success-soft)] text-[var(--tone-success-ink)]"
      : deltaTone === "danger"
        ? "border-[var(--tone-danger-border)] bg-[var(--tone-danger-soft)] text-[var(--tone-danger-ink)]"
        : "border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink-muted)]";

  const sparkStroke =
    deltaTone === "success"
      ? "var(--tone-success)"
      : deltaTone === "danger"
        ? "var(--tone-danger)"
        : "var(--tone-accent)";

  const sparkGeometry = React.useMemo(() => {
    if (!sparkline || sparkline.length < 2) return null;
    const min = Math.min(...sparkline);
    const max = Math.max(...sparkline);
    const span = max - min || 1;
    const w = 96;
    const h = 28;
    const pad = 2;
    const pts = sparkline.map((v, i) => {
      const x = pad + (i / (sparkline.length - 1)) * (w - pad * 2);
      const y = h - pad - ((v - min) / span) * (h - pad * 2);
      return { x, y, coord: `${x.toFixed(1)},${y.toFixed(1)}` };
    });
    const linePath = `M ${pts.map((p) => p.coord).join(" L ")}`;
    const areaPath = `${linePath} L ${(w - pad).toFixed(1)},${h} L ${pad},${h} Z`;
    const lastPt = pts[pts.length - 1];
    if (!lastPt) return null;
    return { w, h, linePath, areaPath, lastPt };
  }, [sparkline]);

  const targetMetrics = React.useMemo(() => {
    if (!target) return null;
    const safeCurrent = Number.isFinite(target.current) ? target.current : 0;
    const safeGoal = Number.isFinite(target.goal) && target.goal > 0 ? target.goal : 0;
    const rawPct = safeGoal > 0 ? (safeCurrent / safeGoal) * 100 : 0;
    const clampedPct = Math.max(0, Math.min(100, rawPct));
    const reached = safeGoal > 0 && safeCurrent >= safeGoal;
    return {
      current: safeCurrent,
      goal: safeGoal,
      rawPct,
      clampedPct,
      reached,
      showPercent: target.showPercent ?? true,
    };
  }, [target]);

  if (loading) {
    return (
      <ToneCard className={toneCn("space-y-3 p-[var(--tone-card-p)]", className)}>
        <div className="flex items-center justify-between gap-2">
          <ToneSkeleton className="h-3.5 w-24 rounded-[var(--tone-radius-sm)]" />
          <ToneSkeleton className="h-4 w-4 rounded-[var(--tone-radius-sm)]" />
        </div>
        <div className="flex items-baseline justify-between gap-2">
          <ToneSkeleton className="h-7 w-28 rounded-[var(--tone-radius-sm)]" />
          <ToneSkeleton className="h-5 w-14 rounded-[var(--tone-radius-sm)]" />
        </div>
        {target && <ToneSkeleton className="h-1 w-full rounded-[var(--tone-radius-pill)]" />}
        {(secondaryMetric || footer) && (
          <ToneSkeleton className="h-3.5 w-3/4 rounded-[var(--tone-radius-sm)]" />
        )}
      </ToneCard>
    );
  }

  const isInteractive = Boolean(href || onClick);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!onClick || e.target !== e.currentTarget) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onClick();
    }
  };

  const innerContent = (
    <>
      <div className="flex items-center justify-between gap-2">
        <span className="truncate text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink-muted)]">
          {label}
        </span>
        {(status || icon || isInteractive) && (
          <div className="flex shrink-0 items-center gap-1.5">
            {status}
            {icon && <span className="shrink-0 text-[var(--tone-ink-faint)]">{icon}</span>}
            {isInteractive && (
              <svg
                width="13"
                height="13"
                viewBox="0 0 16 16"
                fill="none"
                aria-hidden="true"
                className={toneCn(
                  "shrink-0 text-[var(--tone-ink-faint)] group-hover/kpi:text-[var(--tone-ink)] group-focus-visible/kpi:text-[var(--tone-ink)]",
                  !reduced &&
                    "transition-transform duration-[var(--tone-dur-micro)] group-hover/kpi:translate-x-0.5 group-hover/kpi:-translate-y-0.5",
                )}
              >
                <path
                  d="M4.5 11.5L11.5 4.5M6 4.5H11.5V10"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            )}
          </div>
        )}
      </div>

      <div
        style={{ fontFamily: "var(--tone-font-sans)" }}
        className="tone-tabular mt-2 flex items-end justify-between gap-3"
      >
        <div className="min-w-0">
          <span
            className={toneCn(
              "block leading-none text-[var(--tone-ink)]",
              appearance === "hero"
                ? "tone-telemetry-num text-[clamp(2.25rem,1.9rem+1.4vw,3.25rem)]"
                : "text-[length:var(--tone-text-2xl)] font-semibold tracking-[-0.025em]",
            )}
          >
            {animateNumber ? (
              <ToneRollingNumber
                value={value}
                prefix={prefix}
                suffix={suffix}
                decimals={decimals}
              />
            ) : (
              `${prefix ?? ""}${value}${suffix ?? ""}`
            )}
          </span>
          {(delta || comparison) && (
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              {delta && (
                <span
                  className={toneCn(
                    "tone-tabular inline-flex items-center rounded-[var(--tone-radius-sm)] border px-1.5 py-0.5 text-[length:var(--tone-text-xs)] leading-none font-medium",
                    deltaBadgeClass,
                  )}
                >
                  {delta}
                </span>
              )}
              {comparison && (
                <span className="text-[length:var(--tone-text-sm)] text-[var(--tone-ink-faint)]">
                  {comparison}
                </span>
              )}
            </div>
          )}
        </div>

        {sparkGeometry && (
          <svg
            width={sparkGeometry.w}
            height={sparkGeometry.h}
            viewBox={`0 0 ${sparkGeometry.w} ${sparkGeometry.h}`}
            fill="none"
            aria-hidden="true"
            className="shrink-0 overflow-visible"
          >
            <defs>
              <linearGradient id={`kpi-sp-${sparkId}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={sparkStroke} stopOpacity="0.24" />
                <stop offset="100%" stopColor={sparkStroke} stopOpacity="0" />
              </linearGradient>
            </defs>
            <path d={sparkGeometry.areaPath} fill={`url(#kpi-sp-${sparkId})`} />
            <motion.path
              d={sparkGeometry.linePath}
              stroke={sparkStroke}
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
              initial={sparklineAnimate && !reduced ? { pathLength: 0 } : { pathLength: 1 }}
              animate={{ pathLength: 1 }}
              transition={
                sparklineAnimate
                  ? resolveToneTransition(
                      { duration: TONE_DURATIONS.surface, ease: TONE_EASE_OUT },
                      motionMode,
                      TONE_INSTANT_TRANSITION,
                    )
                  : TONE_INSTANT_TRANSITION
              }
            />
            <circle
              cx={sparkGeometry.lastPt.x}
              cy={sparkGeometry.lastPt.y}
              r={2.2}
              fill={sparkStroke}
              stroke="var(--tone-bg-surface)"
              strokeWidth={1.2}
            />
          </svg>
        )}
      </div>

      {targetMetrics && (
        <div className="mt-3 space-y-1.5">
          <div className="tone-tabular flex items-baseline justify-between gap-2 text-[length:var(--tone-text-sm)]">
            <span className="truncate text-[var(--tone-ink-muted)]">
              {target?.label ??
                `${formatToneNumber(targetMetrics.current, { locale: "en" })} / ${formatToneNumber(targetMetrics.goal, { locale: "en" })}`}
            </span>
            <span className="shrink-0 font-medium text-[var(--tone-ink-secondary)]">
              {target?.label && (
                <span className="mr-1.5 text-[var(--tone-ink-faint)]">
                  {formatToneNumber(targetMetrics.current, { locale: "en" })} /{" "}
                  {formatToneNumber(targetMetrics.goal, { locale: "en" })}
                </span>
              )}
              {targetMetrics.showPercent && (
                <span
                  className={
                    targetMetrics.reached
                      ? "font-semibold text-[var(--tone-success-ink)]"
                      : "font-semibold text-[var(--tone-ink)]"
                  }
                >
                  {Math.round(targetMetrics.rawPct)}%
                </span>
              )}
            </span>
          </div>
          <div
            role="progressbar"
            aria-valuenow={Math.round(targetMetrics.clampedPct)}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-label={target?.label ?? (isZh ? `${label} 进度` : `${label} progress`)}
            className="h-1 w-full overflow-hidden rounded-[var(--tone-radius-pill)] bg-[var(--tone-switch-track)]"
          >
            <div
              style={{
                transform: `scaleX(${targetMetrics.clampedPct / 100})`,
                transformOrigin: "left center",
                backgroundColor: targetMetrics.reached
                  ? "var(--tone-success)"
                  : "var(--tone-primary)",
              }}
              className={toneCn(
                "h-full w-full rounded-[var(--tone-radius-pill)]",
                !reduced &&
                  "transition-transform duration-[var(--tone-dur-surface)] ease-[var(--tone-ease-out)]",
              )}
            />
          </div>
        </div>
      )}

      {secondaryMetric && (
        <div className="mt-3 flex items-baseline justify-between gap-2 border-t border-[var(--tone-border-subtle)] pt-2.5 text-[length:var(--tone-text-sm)]">
          <span className="truncate text-[var(--tone-ink-muted)]">{secondaryMetric.label}</span>
          <span className="tone-tabular shrink-0 font-medium text-[var(--tone-ink-secondary)]">
            {secondaryMetric.value}
          </span>
        </div>
      )}

      {footer && (
        <div className="mt-3 border-t border-[var(--tone-border-subtle)] pt-2.5 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
          {footer}
        </div>
      )}
    </>
  );

  if (href) {
    return (
      <a
        href={href}
        onClick={onClick}
        className={toneCn(
          "group/kpi tone-focus tone-hover-card block min-w-0 cursor-pointer rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-[var(--tone-card-p)] text-[var(--tone-ink)] no-underline",
          className,
        )}
      >
        {innerContent}
      </a>
    );
  }

  if (onClick) {
    return (
      <ToneCard
        variant={variant}
        live={live}
        backdropRef={backdropRef}
        interactive
        role="button"
        tabIndex={0}
        onClick={onClick}
        onKeyDown={handleKeyDown}
        className={toneCn("group/kpi tone-focus p-[var(--tone-card-p)]", className)}
      >
        {innerContent}
      </ToneCard>
    );
  }

  return (
    <ToneCard
      variant={variant}
      live={live}
      backdropRef={backdropRef}
      className={toneCn("p-[var(--tone-card-p)]", className)}
    >
      {innerContent}
    </ToneCard>
  );
}

export const KpiCard = ToneKpiCard;
export type KpiCardProps = ToneKpiCardProps;
export type KpiCardTarget = ToneKpiCardTarget;
export type KpiCardSecondaryMetric = ToneKpiCardSecondaryMetric;
