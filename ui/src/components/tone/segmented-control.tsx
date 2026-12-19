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
  title?: string;
  disabled?: boolean;
}

export interface ToneSegmentedControlProps<T extends string> {
  ref?: React.Ref<HTMLDivElement>;
  options: ReadonlyArray<ToneSegmentedOption<T>>;
  value?: T;
  defaultValue?: T;
  onChange?: (value: T) => void;
  size?: "sm" | "md";
  disabled?: boolean;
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
  disabled: groupDisabled = false,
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
  const isPill = rounded !== "default";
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

  const enabledIndices = options
    .map((o, i) => (groupDisabled || o.disabled ? -1 : i))
    .filter((i) => i >= 0);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, idx: number) => {
    if (groupDisabled || enabledIndices.length === 0) return;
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
      if (target && !groupDisabled && !target.disabled) {
        selectValue(target.value);
        tabRefs.current[nextIdx]?.focus();
      }
    }
  };

  const hasActive = options.some((o) => o.value === value && !groupDisabled && !o.disabled);
  const firstEnabledIdx = enabledIndices[0] ?? 0;

  const radioButtons = options.map((opt, idx) => {
    const itemDisabled = groupDisabled || Boolean(opt.disabled);
    const active = opt.value === value;
    const hovered = hoveredVal === opt.value && !active && !itemDisabled;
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
        title={opt.title}
        data-slot="segmented-item"
        data-state={active ? "checked" : "unchecked"}
        data-motion-pill="true"
        tabIndex={itemDisabled ? -1 : isFocusable ? 0 : -1}
        disabled={itemDisabled}
        aria-checked={active}
        onMouseEnter={() => {
          if (!itemDisabled) setHoveredVal(opt.value);
        }}
        onPointerDown={(e) => {
          if (!itemDisabled && e.button === 0) setPressedVal(opt.value);
        }}
        onKeyDown={(e) => handleKeyDown(e, idx)}
        onClick={() => {
          if (!itemDisabled) selectValue(opt.value);
        }}
        className={toneCn(
          "tone-segmented-item tone-focus relative inline-flex items-center justify-center gap-1.5 font-medium whitespace-nowrap transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)]",
          itemRadiusClass,
          fullWidth && "min-w-0 flex-1",
          active
            ? isSolid
              ? "text-[var(--tone-ink-on-primary)]"
              : "text-[var(--tone-ink)]"
            : "text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]",
          itemDisabled ? "cursor-not-allowed opacity-45" : "cursor-pointer",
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
                : "tone-segmented-pill",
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
        data-slot="segmented-control"
        aria-label={resolvedAriaLabel}
        onMouseLeave={() => setHoveredVal(null)}
        style={{ fontFamily: "var(--tone-font-sans)" }}
        className={toneCn(
          "tone-segmented relative max-w-full items-center gap-1 overflow-visible bg-transparent p-0.5 select-none",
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
