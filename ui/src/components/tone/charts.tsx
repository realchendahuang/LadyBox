"use client";

import { AnimatePresence, motion } from "motion/react";
import * as React from "react";
import {
  resolveToneTransition,
  TONE_DURATIONS,
  TONE_EASE_OUT,
  TONE_INSTANT_TRANSITION,
  TONE_REDUCED_TRANSITION,
  TONE_SPRING_GENTLE,
  TONE_STAGGER,
  toneStaggerDelay,
} from "../../motion";
import { useToneLocale, useToneMotionMode } from "./portal";
import { ToneRollingNumber } from "./rolling-number";
import { formatToneNumber, type ToneLocale, toneCn } from "./utils";

const CHART_COLOR_VARS = [
  "var(--tone-chart-1)",
  "var(--tone-chart-2)",
  "var(--tone-chart-3)",
  "var(--tone-chart-4)",
  "var(--tone-chart-5)",
  "var(--tone-chart-6)",
  "var(--tone-chart-7)",
  "var(--tone-chart-8)",
] as const;

function getChartColorVar(i: number, override?: string): string {
  return override ?? CHART_COLOR_VARS[i % CHART_COLOR_VARS.length] ?? "var(--tone-chart-1)";
}

const defaultChartValueFormatter = (v: number) => formatToneNumber(v, { locale: "en" });

/**
 * Pure TypeScript monotone cubic Hermite spline path builder (Fritsch-Carlson),
 * matching `d3.curveMonotoneX` smoothness with zero overshoot and zero external deps.
 */
function buildMonotoneCurvePath(pts: ReadonlyArray<{ x: number; y: number }>): string {
  const n = pts.length;
  const first = pts[0];
  if (n === 0 || !first) return "";
  if (n === 1) return `M ${first.x.toFixed(2)} ${first.y.toFixed(2)}`;
  const second = pts[1];
  if (n === 2 && second) {
    return `M ${first.x.toFixed(2)} ${first.y.toFixed(2)} L ${second.x.toFixed(2)} ${second.y.toFixed(2)}`;
  }

  const dx: number[] = [];
  const slopes: number[] = [];
  for (let i = 0; i < n - 1; i += 1) {
    const cur = pts[i];
    const next = pts[i + 1];
    if (!cur || !next) continue;
    const d = next.x - cur.x;
    dx.push(d);
    slopes.push(d !== 0 ? (next.y - cur.y) / d : 0);
  }

  const m = new Array<number>(n).fill(0);
  m[0] = slopes[0] ?? 0;
  m[n - 1] = slopes[n - 2] ?? 0;
  for (let i = 1; i < n - 1; i += 1) {
    const sPrev = slopes[i - 1] ?? 0;
    const sNext = slopes[i] ?? 0;
    if (sPrev * sNext <= 0) {
      m[i] = 0;
    } else {
      const dPrev = dx[i - 1] ?? 0;
      const dNext = dx[i] ?? 0;
      const common = dPrev + dNext;
      m[i] = (3 * common) / ((common + dNext) / sPrev + (common + dPrev) / sNext);
    }
  }

  let dStr = `M ${first.x.toFixed(2)} ${first.y.toFixed(2)}`;
  for (let i = 0; i < n - 1; i += 1) {
    const p0 = pts[i];
    const p1 = pts[i + 1];
    if (!p0 || !p1) continue;
    const h = (dx[i] ?? 0) / 3;
    const cp1x = p0.x + h;
    const cp1y = p0.y + (m[i] ?? 0) * h;
    const cp2x = p1.x - h;
    const cp2y = p1.y - (m[i + 1] ?? 0) * h;
    dStr += ` C ${cp1x.toFixed(2)} ${cp1y.toFixed(2)}, ${cp2x.toFixed(2)} ${cp2y.toFixed(2)}, ${p1.x.toFixed(2)} ${p1.y.toFixed(2)}`;
  }
  return dStr;
}

/* ==========================================================================
 * 1. ToneSparkline
 * ========================================================================== */

export interface ToneSparklineProps {
  data: ReadonlyArray<number>;
  width?: number;
  height?: number;
  colorVar?: string;
  variant?: "line" | "area" | "bars";
  showEndDot?: boolean;
  /** Enable pointer/keyboard hover crosshair with floating tabular value readout (default `false`). */
  interactive?: boolean;
  /** Optional x-axis labels paired with `data` for interactive readout. */
  labels?: ReadonlyArray<string>;
  /** Custom formatter for interactive readout values. */
  valueFormatter?: (value: number) => string;
  /** Optional horizontal baseline / reference value drawn as a subtle dashed hairline. */
  referenceValue?: number;
  /** Enable entrance draw/grow animation (default `true`; set `false` inside dense KPI grids). */
  animate?: boolean;
  ariaLabel?: string;
  className?: string;
}

export function ToneSparkline({
  data,
  width = 84,
  height = 28,
  colorVar = "var(--tone-chart-1)",
  variant = "area",
  showEndDot = true,
  interactive = false,
  labels,
  valueFormatter = defaultChartValueFormatter,
  referenceValue,
  animate = true,
  ariaLabel = "Trend sparkline",
  className = "",
}: ToneSparklineProps) {
  const uid = React.useId().replace(/:/g, "");
  const motionMode = useToneMotionMode();
  const reduced = motionMode !== "normal";
  const [hoverIdx, setHoverIdx] = React.useState<number | null>(null);

  const finiteEntries = React.useMemo(
    () =>
      data.map((v, i) => ({ v, label: labels?.[i] })).filter((entry) => Number.isFinite(entry.v)),
    [data, labels],
  );

  if (finiteEntries.length === 0) return null;

  const safeData = finiteEntries.map((e) => e.v);
  const safeLabels = labels ? finiteEntries.map((e) => e.label) : undefined;

  const domain =
    referenceValue !== undefined && Number.isFinite(referenceValue)
      ? [...safeData, referenceValue]
      : safeData;
  let minVal = domain[0] ?? 0;
  let maxVal = domain[0] ?? 0;
  for (let i = 1; i < domain.length; i += 1) {
    const v = domain[i] ?? minVal;
    if (v < minVal) minVal = v;
    if (v > maxVal) maxVal = v;
  }
  const isFlat = maxVal === minVal;
  const span = maxVal - minVal || 1;
  const pad = 4;
  const innerW = Math.max(8, width - pad * 2);
  const innerH = Math.max(8, height - pad * 2);

  const getYForValue = (v: number) =>
    isFlat ? pad + innerH / 2 : pad + innerH - ((v - minVal) / span) * innerH;

  const refY =
    referenceValue !== undefined && Number.isFinite(referenceValue)
      ? getYForValue(referenceValue)
      : null;

  const gap = 2;
  const barW = Math.max(2, (innerW - gap * (safeData.length - 1)) / safeData.length);
  const pts = safeData.map((v, i) => ({
    x:
      variant === "bars"
        ? pad + i * (barW + gap) + barW / 2
        : pad + (safeData.length <= 1 ? innerW / 2 : (i / (safeData.length - 1)) * innerW),
    y: getYForValue(v),
  }));

  const activeIdx =
    interactive && hoverIdx !== null && hoverIdx < safeData.length ? hoverIdx : null;
  const activePt = activeIdx !== null ? pts[activeIdx] : null;

  let content: React.ReactNode;
  if (variant === "bars") {
    content = safeData.map((v, i) => {
      const h = Math.max(3, (isFlat ? 0.5 : (v - minVal) / span) * innerH);
      const isHighlighted = activeIdx === i;
      const isDimmed = activeIdx !== null && activeIdx !== i;
      const barX = pad + i * (barW + gap);
      return (
        <motion.rect
          key={`bar-${pts[i]?.x ?? barX}`}
          x={barX}
          y={height - pad - h}
          width={barW}
          height={h}
          rx={1.25}
          fill={isHighlighted || i === safeData.length - 1 ? colorVar : "var(--tone-chart-3)"}
          initial={reduced || !animate ? undefined : { scaleY: 0 }}
          animate={{ scaleY: 1, opacity: isDimmed ? 0.4 : 1 }}
          style={{ transformOrigin: "bottom" }}
          transition={
            motionMode === "instant"
              ? TONE_INSTANT_TRANSITION
              : motionMode === "reduced"
                ? {
                    scaleY: TONE_INSTANT_TRANSITION,
                    opacity: TONE_REDUCED_TRANSITION,
                  }
                : {
                    scaleY: animate
                      ? {
                          duration: TONE_DURATIONS.spring,
                          delay: toneStaggerDelay(i, TONE_STAGGER.tight, TONE_STAGGER.maxTotal),
                          ease: TONE_EASE_OUT,
                        }
                      : TONE_INSTANT_TRANSITION,
                    opacity: {
                      duration: TONE_DURATIONS.micro,
                      delay: 0,
                      ease: TONE_EASE_OUT,
                    },
                  }
          }
        />
      );
    });
  } else {
    const linePath = buildMonotoneCurvePath(pts);
    const firstPt = pts[0] ?? { x: pad, y: height - pad };
    const lastPt = pts[pts.length - 1] ?? firstPt;
    const areaPath = `${linePath} L ${lastPt.x.toFixed(2)} ${height - pad} L ${firstPt.x.toFixed(2)} ${height - pad} Z`;
    const shouldRenderDot = (showEndDot || pts.length === 1) && activeIdx === null;
    content = (
      <>
        {variant === "area" && pts.length > 1 && (
          <>
            <defs>
              <linearGradient id={`tone-spark-${uid}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={colorVar} stopOpacity={0.18} />
                <stop offset="100%" stopColor={colorVar} stopOpacity={0} />
              </linearGradient>
            </defs>
            <path d={areaPath} fill={`url(#tone-spark-${uid})`} />
          </>
        )}
        {pts.length > 1 && (
          <motion.path
            d={linePath}
            fill="none"
            stroke={colorVar}
            strokeWidth={1.6}
            strokeLinecap="round"
            strokeLinejoin="round"
            initial={reduced || !animate ? { pathLength: 1 } : { pathLength: 0 }}
            animate={{ pathLength: 1 }}
            transition={
              reduced || !animate
                ? TONE_INSTANT_TRANSITION
                : { duration: TONE_DURATIONS.roll, ease: TONE_EASE_OUT }
            }
          />
        )}
        {shouldRenderDot && (
          <g>
            {!reduced && (
              <motion.circle
                cx={lastPt.x}
                cy={lastPt.y}
                r={4.5}
                fill={colorVar}
                initial={{ opacity: 0.35, scale: 0.7 }}
                animate={{ opacity: [0.35, 0, 0.35], scale: [0.7, 1.55, 0.7] }}
                transition={{ duration: 2.2, repeat: Number.POSITIVE_INFINITY, ease: "easeInOut" }}
                style={{ transformOrigin: `${lastPt.x}px ${lastPt.y}px` }}
              />
            )}
            <circle
              cx={lastPt.x}
              cy={lastPt.y}
              r={2.4}
              fill={colorVar}
              stroke="var(--tone-bg-surface)"
              strokeWidth={1.2}
            />
          </g>
        )}
      </>
    );
  }

  const referenceHairline =
    refY !== null ? (
      <line
        x1={pad}
        y1={refY}
        x2={width - pad}
        y2={refY}
        stroke="var(--tone-border-strong)"
        strokeWidth={1}
        strokeDasharray="2 2"
      />
    ) : null;

  if (!interactive) {
    return (
      <svg
        width={width}
        height={height}
        viewBox={`0 0 ${width} ${height}`}
        className={toneCn("shrink-0 overflow-visible", className)}
        role="img"
        aria-label={ariaLabel}
      >
        {referenceHairline}
        {content}
      </svg>
    );
  }

  const onPointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const relX = (e.clientX - rect.left) * (rect.width > 0 ? width / rect.width : 1) - pad;
    if (relX < -4 || relX > innerW + 4) return setHoverIdx(null);
    const ratio = Math.max(0, Math.min(1, relX / innerW));
    const idx =
      safeData.length <= 1
        ? 0
        : variant === "bars"
          ? Math.min(safeData.length - 1, Math.floor(ratio * safeData.length))
          : Math.round(ratio * (safeData.length - 1));
    setHoverIdx(Math.max(0, Math.min(safeData.length - 1, idx)));
  };

  const onKeyDown = (e: React.KeyboardEvent<SVGSVGElement>) => {
    const n = safeData.length;
    if (!n) return;
    if (e.key === "ArrowRight") {
      e.preventDefault();
      setHoverIdx((p) => (p === null ? 0 : Math.min(n - 1, p + 1)));
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      setHoverIdx((p) => (p === null ? n - 1 : Math.max(0, p - 1)));
    } else if (e.key === "Escape") {
      e.preventDefault();
      setHoverIdx(null);
    }
  };

  const activeLabel = activeIdx !== null ? safeLabels?.[activeIdx] : undefined;
  const activeValue = activeIdx !== null ? safeData[activeIdx] : undefined;
  const activeValueText = activeValue !== undefined ? valueFormatter(activeValue) : "";

  return (
    <span className={toneCn("relative inline-flex shrink-0 items-center select-none", className)}>
      <span className="sr-only" aria-live="polite" aria-atomic="true">
        {activeIdx !== null
          ? activeLabel
            ? `${activeLabel}: ${activeValueText}`
            : activeValueText
          : ""}
      </span>
      <svg
        width={width}
        height={height}
        viewBox={`0 0 ${width} ${height}`}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: interactive sparkline supports keyboard scrubbing
        tabIndex={0}
        onPointerMove={onPointerMove}
        onPointerLeave={() => setHoverIdx(null)}
        onFocus={() => setHoverIdx((p) => (p === null ? safeData.length - 1 : p))}
        onBlur={() => setHoverIdx(null)}
        onKeyDown={onKeyDown}
        className="tone-focus block shrink-0 cursor-crosshair overflow-visible rounded-[var(--tone-radius-sm)]"
        role="img"
        aria-label={ariaLabel}
      >
        {referenceHairline}
        {content}
        {activePt && (
          <g className="pointer-events-none">
            <line
              x1={activePt.x}
              y1={2}
              x2={activePt.x}
              y2={height - 2}
              stroke="var(--tone-border-strong)"
              strokeWidth={1}
              strokeDasharray="2 2"
            />
            {variant !== "bars" && (
              <circle
                cx={activePt.x}
                cy={activePt.y}
                r={2.8}
                fill="var(--tone-bg-surface)"
                stroke={colorVar}
                strokeWidth={1.6}
              />
            )}
          </g>
        )}
      </svg>
      <AnimatePresence>
        {activePt && activeIdx !== null && (
          <motion.span
            key="spark-tip"
            initial={reduced ? { opacity: 0 } : { opacity: 0, y: 2 }}
            animate={{ opacity: 1, y: 0 }}
            exit={
              reduced
                ? {
                    opacity: 0,
                    transition: resolveToneTransition(TONE_REDUCED_TRANSITION, motionMode),
                  }
                : {
                    opacity: 0,
                    y: 2,
                    transition: { duration: TONE_DURATIONS.instant, ease: TONE_EASE_OUT },
                  }
            }
            transition={resolveToneTransition(
              { duration: TONE_DURATIONS.micro, ease: TONE_EASE_OUT },
              motionMode,
            )}
            style={
              activePt.x > width * 0.5
                ? { right: Math.max(0, width - activePt.x + 6) }
                : { left: Math.max(0, activePt.x + 6) }
            }
            className="tone-tabular tone-glass-floating pointer-events-none absolute top-1/2 z-20 -translate-y-1/2 rounded-[var(--tone-radius-sm)] border px-2 py-0.5 text-[length:var(--tone-text-sm)] leading-tight whitespace-nowrap text-[var(--tone-ink)]"
          >
            {activeLabel && (
              <span className="mr-1 text-[var(--tone-ink-muted)]">{activeLabel}</span>
            )}
            <span className="font-semibold">{activeValueText}</span>
          </motion.span>
        )}
      </AnimatePresence>
    </span>
  );
}

/* ==========================================================================
 * 2. ToneBreakdownBar
 * ========================================================================== */

export interface ToneBreakdownSegment {
  id: string;
  label: string;
  value: number;
  colorVar?: string;
  /** Optional concise secondary annotation shown in the legend */
  detail?: string;
}

export interface ToneBreakdownBarProps {
  segments: ReadonlyArray<ToneBreakdownSegment>;
  /** Optional target total for milestone progress (defaults to sum of positive segment values) */
  total?: number;
  /** Optional header title rendered above the segmented track */
  title?: React.ReactNode;
  /** Display formatted total (or `sum / total` in milestone mode) at top-right (default `true`) */
  showTotal?: boolean;
  /** Bar track height in px (default `10`) */
  height?: number;
  /** Display compact interactive dot-legend below the bar (default `true`) */
  showLegend?: boolean;
  /** Display percentage share beside each legend item (default `true`) */
  showPercent?: boolean;
  valueFormatter?: (value: number) => string;
  /** Controlled active/selected segment id */
  activeId?: string | null;
  onActiveChange?: (id: string | null) => void;
  onSelect?: (segment: ToneBreakdownSegment) => void;
  ariaLabel?: string;
  emptyLabel?: string;
  locale?: ToneLocale;
  className?: string;
}

export function ToneBreakdownBar({
  segments,
  total,
  title,
  showTotal = true,
  height = 10,
  showLegend = true,
  showPercent = true,
  valueFormatter,
  activeId: controlledActiveId,
  onActiveChange,
  onSelect,
  ariaLabel,
  emptyLabel,
  locale: localeProp,
  className = "",
}: ToneBreakdownBarProps) {
  const activeLocale = useToneLocale(localeProp);
  const isZh = activeLocale === "zh";
  const motionMode = useToneMotionMode();
  const reduced = motionMode !== "normal";

  const [hoveredId, setHoveredId] = React.useState<string | null>(null);
  const [uncontrolledActiveId, setUncontrolledActiveId] = React.useState<string | null>(null);
  const segmentRefs = React.useRef<Array<HTMLButtonElement | null>>([]);

  const selectedId = controlledActiveId !== undefined ? controlledActiveId : uncontrolledActiveId;
  const highlightedId = hoveredId ?? selectedId;

  const fmt = React.useCallback(
    (v: number) =>
      valueFormatter ? valueFormatter(v) : formatToneNumber(v, { locale: activeLocale }),
    [valueFormatter, activeLocale],
  );

  const normalized = React.useMemo(
    () =>
      segments.map((seg, idx) => ({
        ...seg,
        safeValue: Number.isFinite(seg.value) ? Math.max(0, seg.value) : 0,
        color: getChartColorVar(idx, seg.colorVar),
      })),
    [segments],
  );

  const sum = normalized.reduce((acc, s) => acc + s.safeValue, 0);
  const hasMilestoneTarget = total !== undefined && Number.isFinite(total) && total > sum;
  const denominator = hasMilestoneTarget ? total : sum;

  if (!normalized.length || denominator <= 0) {
    return (
      <div
        role="img"
        aria-label={ariaLabel ?? (isZh ? "占比条形图" : "Breakdown bar")}
        className={toneCn(
          "flex min-h-[68px] w-full items-center justify-center rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-4 py-3 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]",
          className,
        )}
      >
        {emptyLabel ?? (isZh ? "暂无数据" : "No data")}
      </div>
    );
  }

  const interactiveSegments = normalized.filter((s) => s.safeValue > 0);
  const activeSegment =
    highlightedId !== null ? (normalized.find((s) => s.id === highlightedId) ?? null) : null;

  const setActive = (nextId: string | null) => {
    if (controlledActiveId === undefined) {
      setUncontrolledActiveId(nextId);
    }
    onActiveChange?.(nextId);
  };

  const handleSegmentClick = (seg: (typeof normalized)[number]) => {
    const next = selectedId === seg.id ? null : seg.id;
    setActive(next);
    onSelect?.(seg);
  };

  const handleSegmentKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, idx: number) => {
    const n = interactiveSegments.length;
    if (!n) return;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") {
      e.preventDefault();
      const next = (idx + 1) % n;
      setActive(interactiveSegments[next]?.id ?? null);
      segmentRefs.current[next]?.focus();
    } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
      e.preventDefault();
      const prev = (idx - 1 + n) % n;
      setActive(interactiveSegments[prev]?.id ?? null);
      segmentRefs.current[prev]?.focus();
    } else if (e.key === "Home") {
      e.preventDefault();
      setActive(interactiveSegments[0]?.id ?? null);
      segmentRefs.current[0]?.focus();
    } else if (e.key === "End") {
      e.preventDefault();
      setActive(interactiveSegments[n - 1]?.id ?? null);
      segmentRefs.current[n - 1]?.focus();
    } else if (e.key === "Escape") {
      e.preventDefault();
      setHoveredId(null);
      setActive(null);
    }
  };

  const formatShare = (v: number) => {
    const ratio = denominator > 0 ? v / denominator : 0;
    return formatToneNumber(ratio, {
      locale: activeLocale,
      percent: true,
      decimals: ratio > 0 && ratio < 0.1 ? 1 : 0,
    });
  };

  const showHeader = Boolean(title || showTotal || activeSegment);

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: clears hover highlight when pointer leaves chart container
    <div className={toneCn("w-full space-y-3", className)} onMouseLeave={() => setHoveredId(null)}>
      {showHeader && (
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div
            style={{ fontSize: "var(--tone-text-caption)" }}
            className="min-w-0 font-medium text-[var(--tone-ink)]"
          >
            {title}
          </div>

          <div
            aria-live="polite"
            style={{ fontSize: "var(--tone-text-sm)", fontFamily: "var(--tone-font-sans)" }}
            className="tone-tabular flex items-center gap-2 text-[var(--tone-ink-muted)]"
          >
            {activeSegment ? (
              <>
                <span
                  aria-hidden="true"
                  style={{ backgroundColor: activeSegment.color }}
                  className="inline-block h-2 w-2 shrink-0 rounded-full"
                />
                <span className="font-medium text-[var(--tone-ink)]">{activeSegment.label}</span>
                <span>{fmt(activeSegment.safeValue)}</span>
                <span className="text-[var(--tone-ink-faint)]">
                  {formatShare(activeSegment.safeValue)}
                </span>
              </>
            ) : (
              showTotal && (
                <span className="font-medium text-[var(--tone-ink-secondary)]">
                  {hasMilestoneTarget
                    ? `${fmt(sum)} / ${fmt(denominator)} (${formatShare(sum)})`
                    : fmt(sum)}
                </span>
              )
            )}
          </div>
        </div>
      )}

      {/* biome-ignore lint/a11y/useSemanticElements: visual chart segment group, not a form fieldset */}
      <div
        role="group"
        aria-label={ariaLabel ?? (isZh ? "分段占比条" : "Segmented breakdown bar")}
        style={{ height }}
        className="flex w-full items-stretch gap-[2px] overflow-hidden rounded-[var(--tone-radius-pill)] bg-[var(--tone-bg-muted)]"
      >
        {interactiveSegments.map((seg, idx) => {
          const widthPct = (seg.safeValue / denominator) * 100;
          const isSelected = selectedId === seg.id;
          const isDimmed = highlightedId !== null && highlightedId !== seg.id;
          const shareText = formatShare(seg.safeValue);
          return (
            <motion.button
              key={seg.id}
              ref={(el) => {
                segmentRefs.current[idx] = el;
              }}
              type="button"
              aria-pressed={isSelected}
              aria-label={`${seg.label}: ${fmt(seg.safeValue)} (${shareText})`}
              onMouseEnter={() => setHoveredId(seg.id)}
              onFocus={() => setHoveredId(seg.id)}
              onBlur={() => setHoveredId((cur) => (cur === seg.id ? null : cur))}
              onClick={() => handleSegmentClick(seg)}
              onKeyDown={(e) => handleSegmentKeyDown(e, idx)}
              initial={reduced ? undefined : { scaleX: 0 }}
              animate={{ scaleX: 1, opacity: isDimmed ? 0.32 : 1 }}
              transition={
                motionMode === "instant"
                  ? TONE_INSTANT_TRANSITION
                  : motionMode === "reduced"
                    ? {
                        scaleX: TONE_INSTANT_TRANSITION,
                        opacity: TONE_REDUCED_TRANSITION,
                      }
                    : {
                        scaleX: {
                          duration: TONE_DURATIONS.spring,
                          delay: toneStaggerDelay(idx, TONE_STAGGER.tight, TONE_STAGGER.maxTotal),
                          ease: TONE_EASE_OUT,
                        },
                        opacity: {
                          duration: TONE_DURATIONS.micro,
                          delay: 0,
                          ease: TONE_EASE_OUT,
                        },
                      }
              }
              style={{
                width: `${widthPct}%`,
                backgroundColor: seg.color,
                transformOrigin: "left center",
              }}
              className="tone-focus h-full min-w-[4px] shrink-0 cursor-pointer border-0 p-0 first:rounded-l-[var(--tone-radius-pill)] last:rounded-r-[var(--tone-radius-pill)]"
            />
          );
        })}
      </div>

      {showLegend && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
          {normalized.map((seg) => {
            const isSelected = selectedId === seg.id;
            const isHighlighted = highlightedId === seg.id;
            const isDimmed = highlightedId !== null && !isHighlighted;
            return (
              <button
                key={seg.id}
                type="button"
                aria-pressed={isSelected}
                onMouseEnter={() => setHoveredId(seg.id)}
                onMouseLeave={() => setHoveredId((cur) => (cur === seg.id ? null : cur))}
                onFocus={() => setHoveredId(seg.id)}
                onBlur={() => setHoveredId((cur) => (cur === seg.id ? null : cur))}
                onClick={() => handleSegmentClick(seg)}
                style={{ fontSize: "var(--tone-text-sm)", fontFamily: "var(--tone-font-sans)" }}
                className={toneCn(
                  "tone-focus tone-tap-highlight-none inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--tone-radius-md)] px-2 py-1 transition-colors",
                  isSelected
                    ? "bg-[var(--tone-bg-selected)] text-[var(--tone-ink)]"
                    : "text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)]",
                  isDimmed ? "opacity-55" : "opacity-100",
                )}
              >
                <span
                  aria-hidden="true"
                  style={{ backgroundColor: seg.color }}
                  className="inline-block h-2 w-2 shrink-0 rounded-full"
                />
                <span className="font-medium text-[var(--tone-ink)]">{seg.label}</span>
                <span className="tone-tabular text-[var(--tone-ink-muted)]">
                  {fmt(seg.safeValue)}
                </span>
                {showPercent && (
                  <span className="tone-tabular text-[var(--tone-ink-faint)]">
                    {seg.detail ?? formatShare(seg.safeValue)}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

/* ==========================================================================
 * 3. ToneRadialGauge (Semi / Full Circle Radial Gauge)
 * ========================================================================== */

export interface ToneRadialGaugeThreshold {
  value: number;
  colorVar: string;
}

export interface ToneRadialGaugeProps {
  value: number;
  min?: number;
  max?: number;
  variant?: "semi" | "full";
  size?: number;
  thickness?: number;
  label?: string;
  sublabel?: string;
  valueFormatter?: (value: number) => string;
  colorVar?: string;
  thresholds?: ReadonlyArray<ToneRadialGaugeThreshold>;
  showBounds?: boolean;
  ariaLabel?: string;
  className?: string;
}

export function ToneRadialGauge({
  value,
  min = 0,
  max = 100,
  variant = "semi",
  size = 180,
  thickness = 14,
  label,
  sublabel,
  valueFormatter,
  colorVar = "var(--tone-chart-1)",
  thresholds,
  showBounds,
  ariaLabel,
  className = "",
}: ToneRadialGaugeProps) {
  const motionMode = useToneMotionMode();
  const reduced = motionMode !== "normal";
  const safeVal = Number.isFinite(value) ? value : min;
  const clamped = Math.max(min, Math.min(max, safeVal));
  const span = max - min || 1;
  const ratio = Math.max(0, Math.min(1, (clamped - min) / span));

  const resolvedColor = React.useMemo(() => {
    if (!thresholds || thresholds.length === 0) return colorVar;
    const sorted = [...thresholds].sort((a, b) => a.value - b.value);
    let picked = sorted[0]?.colorVar ?? colorVar;
    for (const t of sorted) {
      if (clamped >= t.value) picked = t.colorVar;
    }
    return picked;
  }, [thresholds, clamped, colorVar]);

  const formattedValue = valueFormatter
    ? valueFormatter(clamped)
    : formatToneNumber(clamped, { locale: "en" });

  const shouldShowBounds = showBounds ?? variant === "semi";

  if (variant === "full") {
    const r = (size - thickness - 6) / 2;
    const c = size / 2;
    const circ = 2 * Math.PI * r;
    const targetOffset = circ * (1 - ratio);

    return (
      // biome-ignore lint/a11y/useSemanticElements: custom SVG radial gauge cannot use native <meter>
      <div
        role="meter"
        aria-valuenow={clamped}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-label={ariaLabel ?? label ?? "Radial gauge"}
        className={toneCn("relative inline-flex flex-col items-center justify-center", className)}
        style={{ width: size, height: size }}
      >
        <svg
          width={size}
          height={size}
          viewBox={`0 0 ${size} ${size}`}
          className="-rotate-90 overflow-visible"
          aria-hidden="true"
        >
          <circle
            cx={c}
            cy={c}
            r={r}
            fill="none"
            stroke="var(--tone-bg-muted)"
            strokeWidth={thickness}
          />
          <motion.circle
            cx={c}
            cy={c}
            r={r}
            fill="none"
            stroke={resolvedColor}
            strokeWidth={thickness}
            strokeLinecap="round"
            strokeDasharray={circ}
            initial={reduced ? { strokeDashoffset: targetOffset } : { strokeDashoffset: circ }}
            animate={{ strokeDashoffset: targetOffset }}
            transition={reduced ? TONE_INSTANT_TRANSITION : TONE_SPRING_GENTLE}
          />
        </svg>
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center px-4 text-center">
          <span className="tone-tabular text-[length:var(--tone-text-2xl)] leading-none font-semibold tracking-[-0.025em] text-[var(--tone-ink)]">
            <ToneRollingNumber value={formattedValue} />
          </span>
          {label && (
            <span className="mt-1.5 max-w-full truncate text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink-secondary)]">
              {label}
            </span>
          )}
          {sublabel && (
            <span className="mt-0.5 max-w-full truncate text-[length:var(--tone-text-sm)] text-[var(--tone-ink-faint)]">
              {sublabel}
            </span>
          )}
        </div>
      </div>
    );
  }

  const r = (size - thickness - 8) / 2;
  const cx = size / 2;
  const cy = r + thickness / 2 + 4;
  const svgHeight = Math.ceil(cy + thickness / 2 + (shouldShowBounds ? 18 : 6));
  const arcPath = `M ${(cx - r).toFixed(2)} ${cy.toFixed(2)} A ${r.toFixed(2)} ${r.toFixed(2)} 0 0 1 ${(cx + r).toFixed(2)} ${cy.toFixed(2)}`;
  const semiLen = Math.PI * r;
  const targetOffset = semiLen * (1 - ratio);

  return (
    // biome-ignore lint/a11y/useSemanticElements: custom SVG semi-circular radial gauge cannot use native <meter>
    <div
      role="meter"
      aria-valuenow={clamped}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-label={ariaLabel ?? label ?? "Semi-circular radial gauge"}
      className={toneCn("relative inline-flex flex-col items-center", className)}
      style={{ width: size }}
    >
      <svg
        width={size}
        height={svgHeight}
        viewBox={`0 0 ${size} ${svgHeight}`}
        className="block overflow-visible"
        aria-hidden="true"
      >
        <path
          d={arcPath}
          fill="none"
          stroke="var(--tone-bg-muted)"
          strokeWidth={thickness}
          strokeLinecap="round"
        />
        <motion.path
          d={arcPath}
          fill="none"
          stroke={resolvedColor}
          strokeWidth={thickness}
          strokeLinecap="round"
          strokeDasharray={semiLen}
          initial={reduced ? { strokeDashoffset: targetOffset } : { strokeDashoffset: semiLen }}
          animate={{ strokeDashoffset: targetOffset }}
          transition={reduced ? TONE_INSTANT_TRANSITION : TONE_SPRING_GENTLE}
        />
        {shouldShowBounds && (
          <>
            <text
              x={cx - r}
              y={svgHeight - 2}
              textAnchor="middle"
              fill="var(--tone-ink-faint)"
              fontSize="12"
              className="tone-tabular"
            >
              {formatToneNumber(min, { locale: "en" })}
            </text>
            <text
              x={cx + r}
              y={svgHeight - 2}
              textAnchor="middle"
              fill="var(--tone-ink-faint)"
              fontSize="12"
              className="tone-tabular"
            >
              {formatToneNumber(max, { locale: "en" })}
            </text>
          </>
        )}
      </svg>
      <div
        style={{ bottom: shouldShowBounds ? 16 : 4 }}
        className="pointer-events-none absolute inset-x-4 flex flex-col items-center text-center"
      >
        <span className="tone-tabular text-[length:var(--tone-text-2xl)] leading-none font-semibold tracking-[-0.025em] text-[var(--tone-ink)]">
          <ToneRollingNumber value={formattedValue} />
        </span>
        {label && (
          <span className="mt-1 max-w-full truncate text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink-secondary)]">
            {label}
          </span>
        )}
        {sublabel && (
          <span className="mt-0.5 max-w-full truncate text-[length:var(--tone-text-sm)] text-[var(--tone-ink-faint)]">
            {sublabel}
          </span>
        )}
      </div>
    </div>
  );
}

export const Sparkline = ToneSparkline;
export const BreakdownBar = ToneBreakdownBar;
export const RadialGauge = ToneRadialGauge;
export type SparklineProps = ToneSparklineProps;
export type BreakdownSegment = ToneBreakdownSegment;
export type BreakdownBarProps = ToneBreakdownBarProps;
export type RadialGaugeThreshold = ToneRadialGaugeThreshold;
export type RadialGaugeProps = ToneRadialGaugeProps;
