"use client";

import { Slider as BaseSlider } from "@base-ui/react/slider";
import { AnimatePresence, motion } from "motion/react";
import * as React from "react";
import { resolveToneTransition, TONE_EXIT_TRANSITION, TONE_SPRING_TACTILE } from "../../motion";
import { useToneFieldContext, useToneFormError } from "./field";
import { useToneLocale, useToneMotionMode } from "./portal";
import { type ToneLocale, toneCn } from "./utils";

export type ToneSliderValue = number | [number, number];

export interface ToneSliderProps<T extends ToneSliderValue = number> {
  /** Single scalar or `[min, max]` dual-thumb range value. */
  value?: T;
  defaultValue?: T;
  onValueChange?: (val: T) => void;
  min?: number;
  max?: number;
  step?: number;
  marks?: ReadonlyArray<number | { value: number; label?: string }>;
  /** Slider axis orientation (default `"horizontal"`). */
  orientation?: "horizontal" | "vertical";
  /** Visual housing: `"default"` bare track or `"capsule"` tactile pill instrument. */
  variant?: "default" | "capsule";
  /** Continuous spectrum gradient on track (`"kelvin"`, `"daylight"`, or CSS gradient). */
  trackGradient?: "none" | "kelvin" | "daylight" | (string & {});
  /** Icon rendered at the low (`min`) end of the capsule. */
  startIcon?: React.ReactNode;
  /** Icon rendered at the high (`max`) end of the capsule. */
  endIcon?: React.ReactNode;
  /** Track length in vertical orientation (px or CSS length, default `168`). */
  length?: number | string;
  tone?: "primary" | "accent";
  label?: string;
  formatValue?: (v: number) => string;
  showValue?: boolean;
  /** Show a floating value bubble above the active thumb(s) while dragging (default `true`). */
  showDragTooltip?: boolean;
  disabled?: boolean;
  id?: string;
  name?: string;
  locale?: ToneLocale;
  "aria-label"?: string;
  "aria-describedby"?: string;
  "aria-labelledby"?: string;
  ref?: React.Ref<HTMLDivElement>;
  className?: string;
}

function resolveSliderGradient(
  trackGradient: ToneSliderProps["trackGradient"],
  isVertical: boolean,
): string | undefined {
  if (!trackGradient || trackGradient === "none") return undefined;
  const dir = isVertical ? "180deg" : "90deg";
  if (trackGradient === "kelvin") {
    return isVertical
      ? `linear-gradient(${dir}, var(--tone-spectrum-cool) 0%, var(--tone-spectrum-mid) 48%, var(--tone-spectrum-warm) 100%)`
      : `linear-gradient(${dir}, var(--tone-spectrum-warm) 0%, var(--tone-spectrum-mid) 50%, var(--tone-spectrum-cool) 100%)`;
  }
  if (trackGradient === "daylight") {
    return isVertical
      ? `linear-gradient(${dir}, var(--tone-spectrum-warm) 0%, var(--tone-spectrum-mid) 100%)`
      : `linear-gradient(${dir}, var(--tone-spectrum-mid) 0%, var(--tone-spectrum-warm) 100%)`;
  }
  return trackGradient;
}

export function ToneSlider<T extends ToneSliderValue = number>({
  value: controlledValue,
  defaultValue,
  onValueChange,
  min = 0,
  max = 100,
  step = 1,
  marks,
  orientation = "horizontal",
  variant = "default",
  trackGradient = "none",
  startIcon,
  endIcon,
  length = 168,
  tone = "accent",
  label,
  formatValue,
  showValue = true,
  showDragTooltip = true,
  disabled: disabledProp,
  id: idProp,
  name,
  locale: localeProp,
  "aria-label": ariaLabel,
  "aria-describedby": ariaDescribedbyProp,
  "aria-labelledby": ariaLabelledbyProp,
  ref,
  className = "",
}: ToneSliderProps<T>) {
  const isZh = useToneLocale(localeProp) === "zh";
  const fieldCtx = useToneFieldContext();
  const motionMode = useToneMotionMode();
  const reduced = motionMode !== "normal";
  const tooltipEnterTx = resolveToneTransition(TONE_SPRING_TACTILE, motionMode);
  const tooltipExitTx = resolveToneTransition(TONE_EXIT_TRANSITION, motionMode);
  const resolvedLabelledBy =
    ariaLabelledbyProp ?? (!label && !ariaLabel ? fieldCtx?.labelId : undefined);
  const resolvedAriaLabel =
    ariaLabel ??
    label ??
    (resolvedLabelledBy || fieldCtx?.hasLabel ? undefined : isZh ? "滑块" : "Slider");
  const resolvedName = name ?? fieldCtx?.name;
  const formError = useToneFormError(resolvedName);
  const autoId = React.useId();
  const sliderId = idProp ?? fieldCtx?.controlId ?? autoId;
  const effectiveDisabled = Boolean(disabledProp ?? fieldCtx?.disabled);
  const hasError = Boolean(fieldCtx?.invalid) || Boolean(!fieldCtx && formError);
  const describedBy =
    [ariaDescribedbyProp, fieldCtx?.descriptionId, fieldCtx?.errorId].filter(Boolean).join(" ") ||
    undefined;

  const isRange = Array.isArray(controlledValue) || Array.isArray(defaultValue);
  const fallbackDefault = (
    isRange ? [min, Math.round((min + max) / 2)] : Math.round((min + max) / 2)
  ) as T;
  const [uncontrolledValue, setUncontrolledValue] = React.useState<T>(
    defaultValue !== undefined ? defaultValue : fallbackDefault,
  );
  const [draggingIdx, setDraggingIdx] = React.useState<number | null>(null);

  React.useEffect(() => {
    if (draggingIdx === null) return;
    const stop = () => setDraggingIdx(null);
    window.addEventListener("pointerup", stop, { passive: true });
    window.addEventListener("pointercancel", stop, { passive: true });
    window.addEventListener("blur", stop);
    return () => {
      window.removeEventListener("pointerup", stop);
      window.removeEventListener("pointercancel", stop);
      window.removeEventListener("blur", stop);
    };
  }, [draggingIdx]);

  const isControlled = controlledValue !== undefined;
  const currentValue = (isControlled ? controlledValue : uncontrolledValue) as T;
  const numericValues = Array.isArray(currentValue) ? currentValue : [currentValue as number];
  const isVertical = orientation === "vertical";
  const isCapsule = variant === "capsule";
  const gradientBg = resolveSliderGradient(trackGradient, isVertical);

  const fmt = (v: number) => (formatValue ? formatValue(v) : String(v));
  const formattedDisplay = Array.isArray(currentValue)
    ? `${fmt(currentValue[0])} – ${fmt(currentValue[1])}`
    : fmt(currentValue as number);

  const handleChange = (nextRaw: number | readonly number[]) => {
    const nextVal = (
      isRange
        ? Array.isArray(nextRaw)
          ? [nextRaw[0] ?? min, nextRaw[1] ?? max]
          : [min, nextRaw]
        : Array.isArray(nextRaw)
          ? (nextRaw[0] ?? min)
          : nextRaw
    ) as T;
    if (!isControlled) setUncontrolledValue(nextVal);
    onValueChange?.(nextVal);
  };

  const fillColor = hasError
    ? "var(--tone-danger-solid)"
    : tone === "primary"
      ? "var(--tone-primary)"
      : "var(--tone-accent)";

  const lengthStyle = isVertical
    ? { height: typeof length === "number" ? `${length}px` : length }
    : undefined;

  const sliderBody = (
    <BaseSlider.Root
      ref={ref}
      id={sliderId}
      name={resolvedName}
      min={min}
      max={max}
      step={step}
      orientation={orientation}
      disabled={effectiveDisabled}
      data-tone={tone}
      value={isRange ? numericValues : numericValues[0]}
      onValueChange={handleChange}
      aria-label={resolvedAriaLabel}
      aria-describedby={describedBy}
      aria-labelledby={resolvedLabelledBy}
      className={toneCn(
        "relative flex touch-none select-none",
        isVertical ? "flex-col items-center justify-center" : "w-full items-center",
        effectiveDisabled && "cursor-not-allowed opacity-45",
      )}
    >
      <BaseSlider.Control
        style={lengthStyle}
        className={toneCn(
          "relative flex items-center justify-center",
          isVertical ? "w-8 flex-col" : "h-7 w-full",
          effectiveDisabled ? "cursor-not-allowed" : "cursor-pointer",
        )}
      >
        <BaseSlider.Track
          style={{
            background: gradientBg ?? "var(--tone-switch-track)",
          }}
          className={toneCn(
            "relative overflow-hidden rounded-full shadow-[var(--tone-input-trough)]",
            isVertical ? "h-full w-[8px]" : "h-[8px] w-full",
          )}
        >
          {!gradientBg && (
            <BaseSlider.Indicator
              style={{ backgroundColor: fillColor }}
              className="rounded-full transition-[background-color] duration-[var(--tone-dur-micro)]"
            />
          )}
        </BaseSlider.Track>

        {numericValues
          .map((val, idx) => ({
            id: isRange ? (idx === 0 ? "min" : idx === 1 ? "max" : `thumb-${idx}`) : "single",
            val,
            idx,
          }))
          .map(({ id: thumbId, val, idx }) => {
            const isDragging = draggingIdx === idx;
            const thumbAriaLabel = isRange
              ? `${ariaLabel ?? label ?? (isZh ? "区间" : "Range")} ${
                  idx === 0 ? (isZh ? "最小值" : "min") : isZh ? "最大值" : "max"
                }`
              : (ariaLabel ??
                label ??
                (resolvedLabelledBy || fieldCtx?.hasLabel
                  ? undefined
                  : isZh
                    ? "滑块手柄"
                    : "Slider thumb"));
            return (
              <BaseSlider.Thumb
                key={thumbId}
                index={idx}
                aria-label={thumbAriaLabel}
                aria-labelledby={!isRange ? resolvedLabelledBy : undefined}
                aria-describedby={describedBy}
                onPointerDown={() => setDraggingIdx(idx)}
                onPointerUp={() => setDraggingIdx(null)}
                onPointerCancel={() => setDraggingIdx(null)}
                onBlur={() => setDraggingIdx(null)}
                className={toneCn(
                  "tone-slider-thumb tone-focus relative flex items-center justify-center rounded-full border border-[var(--tone-control-thumb-border)] bg-[var(--tone-control-thumb,var(--tone-bg-surface))]",
                  "shadow-[var(--tone-control-thumb-shadow)]",
                  isVertical ? "h-[28px] w-[20px]" : "h-[20px] w-[28px]",
                  isDragging && "shadow-[var(--tone-shadow-md)]",
                )}
              >
                <AnimatePresence>
                  {showDragTooltip && isDragging && (
                    <motion.span
                      key="tone-slider-tooltip"
                      aria-hidden="true"
                      initial={
                        reduced
                          ? { opacity: 0 }
                          : isVertical
                            ? { opacity: 0, scale: 0.84, x: 4 }
                            : { opacity: 0, scale: 0.84, y: 4 }
                      }
                      animate={{ opacity: 1, scale: 1, x: 0, y: 0 }}
                      exit={
                        reduced
                          ? { opacity: 0, transition: tooltipExitTx }
                          : isVertical
                            ? { opacity: 0, scale: 0.88, x: 3, transition: tooltipExitTx }
                            : { opacity: 0, scale: 0.88, y: 3, transition: tooltipExitTx }
                      }
                      transition={tooltipEnterTx}
                      className={toneCn(
                        "tone-tabular tone-glass-floating pointer-events-none absolute z-20 rounded-[var(--tone-radius-sm)] border px-2 py-0.5 font-mono text-[length:var(--tone-text-sm)] font-medium whitespace-nowrap text-[var(--tone-ink)]",
                        isVertical ? "right-[calc(100%+8px)]" : "bottom-[calc(100%+8px)]",
                      )}
                    >
                      {fmt(val)}
                    </motion.span>
                  )}
                </AnimatePresence>
              </BaseSlider.Thumb>
            );
          })}
      </BaseSlider.Control>
    </BaseSlider.Root>
  );

  const span = max > min ? max - min : 1;
  const renderedMarks =
    marks && marks.length > 0 && !isVertical ? (
      <div className="relative mt-1 h-5 w-full text-[length:var(--tone-text-sm)] text-[var(--tone-ink-faint)]">
        {marks.map((m) => {
          const val = typeof m === "number" ? m : m.value;
          const lbl = typeof m === "number" ? String(m) : (m.label ?? String(m.value));
          const pct = Math.min(100, Math.max(0, ((val - min) / span) * 100));
          const alignClass =
            pct <= 0.5 ? "translate-x-0" : pct >= 99.5 ? "-translate-x-full" : "-translate-x-1/2";
          return (
            <span
              key={val}
              style={{ left: `${pct}%` }}
              className={toneCn(
                "tone-tabular absolute top-0 font-mono whitespace-nowrap",
                alignClass,
              )}
            >
              {lbl}
            </span>
          );
        })}
      </div>
    ) : null;

  if (isCapsule) {
    return (
      <div
        data-tone={tone}
        className={toneCn(
          "inline-flex items-center gap-2.5 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] shadow-[var(--tone-shadow-xs)]",
          isVertical ? "flex-col px-2.5 py-3" : "w-full px-3.5 py-2",
          className,
        )}
      >
        {isVertical ? endIcon : startIcon}
        <div className={isVertical ? "flex items-center justify-center" : "min-w-0 flex-1"}>
          {sliderBody}
        </div>
        {showValue && (
          <span className="tone-tabular font-mono text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink-muted)]">
            {formattedDisplay}
          </span>
        )}
        {isVertical ? startIcon : endIcon}
      </div>
    );
  }

  return (
    <div
      className={toneCn(
        "flex flex-col gap-1.5",
        isVertical ? "inline-flex items-center" : "w-full",
        className,
      )}
    >
      {(label || (showValue && !isVertical)) && (
        <div className="flex items-center justify-between gap-2 text-[length:var(--tone-text-caption)]">
          {label ? (
            <label htmlFor={sliderId} className="font-medium text-[var(--tone-ink)]">
              {label}
            </label>
          ) : (
            <span />
          )}
          {showValue && (
            <span className="tone-tabular font-mono text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
              {formattedDisplay}
            </span>
          )}
        </div>
      )}
      {sliderBody}
      {renderedMarks}
    </div>
  );
}

export const Slider = ToneSlider;
export type SliderValue = ToneSliderValue;
export type SliderProps<T extends ToneSliderValue = number> = ToneSliderProps<T>;
