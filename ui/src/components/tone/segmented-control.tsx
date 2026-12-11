"use client";

import { LayoutGroup, motion } from "motion/react";
import * as React from "react";
import { resolveToneTransition, TONE_PRESS, TONE_SPRING_SNAPPY } from "../../motion";
import { triggerToneHaptic, useToneLocale, useToneMotionMode } from "./portal";
import { type ToneLocale, toneCn, triggerToneSound } from "./utils";

export interface ToneSegmentedOption<T extends string> {
  value: T;
  label: React.ReactNode;
  icon?: React.ReactNode;
  disabled?: boolean;
}

export interface ToneSegmentedControlProps<T extends string> {
  ref?: React.Ref<HTMLDivElement>;
  options: ReadonlyArray<ToneSegmentedOption<T>>;
  value?: T;
  defaultValue?: T;
  onChange?: (value: T) => void;
  size?: "sm" | "md";
  /** @deprecated Retained as a no-op for backward compatibility. */
  surface?: "default" | "glass";
  appearance?: "surface" | "solid";
  /** Corner geometry: concentric continuous corners (`default`) or full pill (`pill`). */
  rounded?: "default" | "pill";
  fullWidth?: boolean;
  /** @deprecated Retained as a no-op for backward compatibility. */
  frost?: number;
  /** @deprecated Retained as a no-op for backward compatibility. */
  glassTone?: "auto" | "light" | "dark";
  haptic?: boolean;
  sound?: boolean;
  ariaLabel?: string;
  "aria-label"?: string;
  locale?: ToneLocale;
  className?: string;
}

export function ToneSegmentedControl<T extends string>({
  ref,
  options,
  value: controlledValue,
  defaultValue,
  onChange,
  size = "sm",
  surface = "glass",
  appearance = "surface",
  rounded,
  fullWidth = false,
  frost: _frost,
  glassTone: _glassTone = "auto",
  haptic = true,
  sound = true,
  ariaLabel,
  "aria-label": ariaLabelAttr,
  locale: localeProp,
  className = "",
}: ToneSegmentedControlProps<T>) {
  void _frost;
  void _glassTone;
  void surface;
  const locale = useToneLocale(localeProp);
  const isZh = locale === "zh";
  const resolvedAriaLabel = ariaLabelAttr ?? ariaLabel ?? (isZh ? "分段控制" : "Segmented control");
  const segId = React.useId();
  const motionMode = useToneMotionMode();
  const reduced = motionMode !== "normal";
  const isSolid = appearance === "solid";
  const isPill = rounded === "pill";
  const trackRadiusClass = isPill
    ? "rounded-[var(--tone-radius-pill)]"
    : "rounded-[var(--tone-radius-md)]";
  const itemRadiusClass = isPill
    ? "rounded-[var(--tone-radius-pill)]"
    : "rounded-[var(--tone-radius-sm)]";

  const isControlled = controlledValue !== undefined;
  const [uncontrolledValue, setUncontrolledValue] = React.useState<T | undefined>(
    () => defaultValue ?? options[0]?.value,
  );
  const value = isControlled ? controlledValue : (uncontrolledValue ?? options[0]?.value);

  const [hoveredVal, setHoveredVal] = React.useState<string | null>(null);
  const [pressedVal, setPressedVal] = React.useState<string | null>(null);
  const tabRefs = React.useRef<Array<HTMLButtonElement | null>>([]);
  React.useEffect(() => {
    if (pressedVal === null) return;
    const clear = () => setPressedVal(null);
    window.addEventListener("pointerup", clear, { passive: true });
    window.addEventListener("pointercancel", clear, { passive: true });
    return () => {
      window.removeEventListener("pointerup", clear);
      window.removeEventListener("pointercancel", clear);
    };
  }, [pressedVal]);

  const selectValue = (nextVal: T) => {
    if (nextVal !== value) {
      if (haptic) triggerToneHaptic("selection");
      if (sound) triggerToneSound("tick");
    }
    if (!isControlled) setUncontrolledValue(nextVal);
    onChange?.(nextVal);
  };

  const springTx = resolveToneTransition(TONE_SPRING_SNAPPY, motionMode);
  const padClass =
    size === "sm"
      ? "h-[calc(var(--tone-control-h-sm)-8px)] px-3 text-[length:var(--tone-text-sm)]"
      : "h-[calc(var(--tone-control-h-md)-8px)] px-3.5 text-[length:var(--tone-text-caption)]";

  const enabledIndices = options.map((o, i) => (o.disabled ? -1 : i)).filter((i) => i >= 0);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, idx: number) => {
    if (enabledIndices.length === 0) return;
    let nextIdx: number | null = null;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") {
      const pos = enabledIndices.indexOf(idx);
      nextIdx = enabledIndices[(pos + 1) % enabledIndices.length] ?? null;
    } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
      const pos = enabledIndices.indexOf(idx);
      nextIdx = enabledIndices[(pos - 1 + enabledIndices.length) % enabledIndices.length] ?? null;
    } else if (e.key === "Home") {
      nextIdx = enabledIndices[0] ?? null;
    } else if (e.key === "End") {
      nextIdx = enabledIndices[enabledIndices.length - 1] ?? null;
    }
    if (nextIdx !== null) {
      e.preventDefault();
      const target = options[nextIdx];
      if (target && !target.disabled) {
        selectValue(target.value);
        tabRefs.current[nextIdx]?.focus();
      }
    }
  };

  const hasActive = options.some((o) => o.value === value && !o.disabled);
  const firstEnabledIdx = enabledIndices[0] ?? 0;

  const radioButtons = options.map((opt, idx) => {
    const active = opt.value === value;
    const hovered = hoveredVal === opt.value && !active && !opt.disabled;
    const isFocusable = active || (!hasActive && idx === firstEnabledIdx);
    return (
      // biome-ignore lint/a11y/useSemanticElements: segmented control uses custom button radios with spring pill indicator
      <button
        key={opt.value}
        ref={(el) => {
          tabRefs.current[idx] = el;
        }}
        type="button"
        role="radio"
        tabIndex={opt.disabled ? -1 : isFocusable ? 0 : -1}
        disabled={opt.disabled}
        aria-checked={active}
        onMouseEnter={() => {
          if (!opt.disabled) setHoveredVal(opt.value);
        }}
        onPointerDown={(e) => {
          if (!opt.disabled && e.button === 0) setPressedVal(opt.value);
        }}
        onKeyDown={(e) => handleKeyDown(e, idx)}
        onClick={() => {
          if (!opt.disabled) selectValue(opt.value);
        }}
        className={toneCn(
          "tone-focus relative inline-flex items-center justify-center gap-1.5 font-medium whitespace-nowrap transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)]",
          itemRadiusClass,
          fullWidth && "min-w-0 flex-1",
          active
            ? isSolid
              ? "text-[var(--tone-ink-on-primary)]"
              : "text-[var(--tone-ink)]"
            : "text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]",
          opt.disabled ? "cursor-not-allowed opacity-45" : "cursor-pointer",
          padClass,
        )}
      >
        {hovered && (
          <motion.span
            layoutId={`${segId}-hover`}
            layoutDependency={hoveredVal}
            transition={springTx}
            className={toneCn(
              "pointer-events-none absolute inset-0 bg-[var(--tone-bg-hover)]",
              itemRadiusClass,
            )}
          />
        )}
        {active && (
          <motion.span
            layoutId={`${segId}-active`}
            layoutDependency={value}
            transition={springTx}
            aria-hidden="true"
            className={toneCn(
              "pointer-events-none absolute inset-0",
              itemRadiusClass,
              isSolid
                ? "bg-[var(--tone-primary)] shadow-[var(--tone-shadow-xs)]"
                : "tone-glass-pill-active bg-[var(--tone-control-thumb)]",
            )}
          />
        )}
        <span
          style={{
            transform:
              !reduced && pressedVal === opt.value ? `scale(${TONE_PRESS.control})` : undefined,
          }}
          className={toneCn(
            "relative z-20 inline-flex items-center gap-1.5 transition-transform",
            pressedVal === opt.value
              ? "duration-[var(--tone-dur-press-in)] ease-[var(--tone-ease-out)]"
              : "duration-[var(--tone-dur-press-out)] ease-[var(--tone-ease-press-release)]",
          )}
        >
          {opt.icon}
          <span>{opt.label}</span>
        </span>
      </button>
    );
  });

  return (
    <LayoutGroup id={segId}>
      <div
        ref={ref}
        role="radiogroup"
        aria-label={resolvedAriaLabel}
        onMouseLeave={() => setHoveredVal(null)}
        style={{ fontFamily: "var(--tone-font-sans)" }}
        className={toneCn(
          "relative max-w-full items-center gap-0.5 overflow-visible bg-[var(--tone-control-track)] p-1 select-none",
          trackRadiusClass,
          fullWidth ? "flex w-full" : "inline-flex",
          className,
        )}
      >
        {radioButtons}
      </div>
    </LayoutGroup>
  );
}

export const SegmentedControl = ToneSegmentedControl;
export type SegmentedOption<T extends string> = ToneSegmentedOption<T>;
export type SegmentedControlProps<T extends string> = ToneSegmentedControlProps<T>;
