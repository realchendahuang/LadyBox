"use client";

import { AnimatePresence, motion } from "motion/react";
import * as React from "react";
import {
  resolveToneTransition,
  TONE_DURATIONS,
  TONE_EASE_DRAWER,
  TONE_INSTANT_TRANSITION,
} from "../../motion";
import { useToneLocale, useToneMotionMode } from "./portal";
import { formatToneNumber, type ToneLocale, toneCn } from "./utils";

export interface ToneRollingNumberProps {
  value: number | string;
  prefix?: string;
  suffix?: string;
  prefixClassName?: string;
  suffixClassName?: string;
  decimals?: number;
  asciiMinus?: boolean;
  locale?: ToneLocale;
  compact?: boolean;
  currency?: string;
  percent?: boolean;
  signDisplay?: "auto" | "always" | "exceptZero" | "never";
  /** Direction of digit enter/exit motion: `"auto"` derives from value delta, or force `1` / `-1` / `0`. */
  trend?: "auto" | 1 | -1 | 0;
  /** @deprecated Kept for backwards compatibility. */
  stagger?: boolean;
  fallback?: string;
  className?: string;
}

function extractComparableNumber(value: number | string): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const cleaned = value.replace(/\u2212/g, "-").replace(/[^0-9.+-]/g, "");
  const parsed = Number.parseFloat(cleaned);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Animated tabular numeral readout with unified `formatToneNumber` formatting,
 * typographic minus `−` (`\u2212`), three-state motion parity, and zero external dependencies.
 */
export function ToneRollingNumber({
  value,
  prefix = "",
  suffix = "",
  prefixClassName = "",
  suffixClassName = "",
  decimals,
  asciiMinus = false,
  locale: localeProp,
  compact = false,
  currency,
  percent = false,
  signDisplay = "auto",
  trend = "auto",
  stagger: _stagger,
  fallback = "—",
  className = "",
}: ToneRollingNumberProps) {
  void _stagger;
  const motionMode = useToneMotionMode();
  const isAnimated = motionMode === "normal";
  const locale = useToneLocale(localeProp);

  const prevNumRef = React.useRef<number | null>(extractComparableNumber(value));
  const currentNum = extractComparableNumber(value);
  let direction = 0;
  if (trend === 1 || trend === -1 || trend === 0) {
    direction = trend;
  } else if (
    currentNum !== null &&
    prevNumRef.current !== null &&
    currentNum !== prevNumRef.current
  ) {
    direction = currentNum > prevNumRef.current ? 1 : -1;
  }
  React.useEffect(() => {
    prevNumRef.current = currentNum;
  }, [currentNum]);

  const parts = React.useMemo(() => {
    const rawNumeric =
      typeof value === "string"
        ? value
        : formatToneNumber(value, {
            locale,
            compact,
            decimals,
            currency,
            percent,
            asciiMinus,
            signDisplay,
            fallback,
          });
    if (rawNumeric.startsWith("-") || rawNumeric.startsWith("\u2212")) {
      return {
        sign: asciiMinus ? "-" : "\u2212",
        core: rawNumeric.slice(1),
      };
    }
    if (rawNumeric.startsWith("+")) {
      return {
        sign: "+",
        core: rawNumeric.slice(1),
      };
    }
    return {
      sign: "",
      core: rawNumeric,
    };
  }, [value, decimals, asciiMinus, locale, compact, currency, percent, signDisplay, fallback]);

  const formatted = `${parts.sign}${prefix}${parts.core}${suffix}`;
  const rollTx = resolveToneTransition(
    { duration: TONE_DURATIONS.roll, ease: TONE_EASE_DRAWER },
    motionMode,
    TONE_INSTANT_TRANSITION,
  );
  const yDelta = direction === 0 ? 0 : direction > 0 ? 6 : -6;

  if (!isAnimated) {
    return (
      <span className={toneCn("tone-tabular inline-flex items-baseline", className)}>
        {parts.sign}
        {prefix && <span className={toneCn("inline-block", prefixClassName)}>{prefix}</span>}
        <span>{parts.core}</span>
        {suffix && <span className={toneCn("inline-block", suffixClassName)}>{suffix}</span>}
      </span>
    );
  }

  return (
    <span className={toneCn("tone-tabular inline-flex items-baseline", className)}>
      <span className="sr-only">{formatted}</span>
      {parts.sign && (
        <span aria-hidden="true" className="inline-block">
          {parts.sign}
        </span>
      )}
      {prefix && (
        <span aria-hidden="true" className={toneCn("inline-block", prefixClassName)}>
          {prefix}
        </span>
      )}
      <span aria-hidden="true" className="relative inline-grid overflow-hidden align-baseline">
        <AnimatePresence initial={false} mode="popLayout">
          <motion.span
            key={parts.core}
            initial={{ opacity: 0, y: yDelta }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -yDelta }}
            transition={rollTx}
            className="col-start-1 row-start-1 inline-block"
          >
            {parts.core}
          </motion.span>
        </AnimatePresence>
      </span>
      {suffix && (
        <span aria-hidden="true" className={toneCn("inline-block", suffixClassName)}>
          {suffix}
        </span>
      )}
    </span>
  );
}

export const RollingNumber = ToneRollingNumber;
export type RollingNumberProps = ToneRollingNumberProps;
