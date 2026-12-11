"use client";

import { useSyncExternalStore } from "react";
import { playBoxSound } from "../../features/box-status/boxSound";
import { useReducedMotionActive } from "../../motion";
import { useAppearanceStore } from "../../stores/appearance";

export const TONE_ICON_STROKE = 1.5;

export const TONE_ICON_SIZES = {
  xs: 12,
  sm: 14,
  md: 16,
  lg: 20,
  xl: 24,
} as const;

export type ToneLocale = "zh" | "en";

export type ToneSoundKind = "tick" | "toggle-on" | "toggle-off" | "confirm" | "error" | "pop";

export interface ToneSoundOptions {
  /** Override global opt-in flag for an explicit user-triggered preview. */
  force?: boolean;
  /** Allow playback even when global `toneSoundEnabled` is `false`. */
  allowGlobal?: boolean;
  /** Explicitly bypass the 25ms polyphony cooldown gate (defaults to `Boolean(force)`). */
  bypassCooldown?: boolean;
  /** Scalar volume multiplier (0..1, default 1). */
  volume?: number;
}

export type ToneHapticKind =
  | "selection"
  | "impact"
  | "impact-light"
  | "impact-medium"
  | "success"
  | "warning"
  | "error";

/** Joins class names cleanly while skipping falsy inputs. */
export function toneCn(
  ...inputs: ReadonlyArray<string | number | false | null | undefined>
): string {
  const out: string[] = [];
  for (const item of inputs) {
    if (item === false || item === null || item === undefined || item === "") continue;
    const str = String(item).trim();
    if (str) out.push(str);
  }
  return out.join(" ");
}

export const cn = toneCn;

export interface ToneNumberFormatOptions {
  locale?: ToneLocale;
  compact?: boolean;
  decimals?: number;
  currency?: string;
  percent?: boolean;
  fallback?: string;
  asciiMinus?: boolean;
  signDisplay?: "auto" | "always" | "exceptZero" | "never";
}

const currencySymbolCache = new Map<string, string>();
const numberFormatCache = new Map<string, Intl.NumberFormat>();

function resolveCurrencySymbol(intlLocale: string, currency: string): string {
  const cacheKey = `${intlLocale}|${currency}`;
  const cached = currencySymbolCache.get(cacheKey);
  if (cached !== undefined) return cached;

  let symbol: string;
  try {
    const part = new Intl.NumberFormat(intlLocale, {
      style: "currency",
      currency,
      currencyDisplay: "narrowSymbol",
    })
      .formatToParts(0)
      .find((p) => p.type === "currency");
    symbol = part?.value ?? currency;
  } catch {
    symbol = `${currency} `;
  }
  if (currencySymbolCache.size >= 64) {
    const oldest = currencySymbolCache.keys().next().value;
    if (oldest !== undefined) currencySymbolCache.delete(oldest);
  }
  currencySymbolCache.set(cacheKey, symbol);
  return symbol;
}

function getCachedNumberFormat(
  intlLocale: string,
  opts: Intl.NumberFormatOptions,
): Intl.NumberFormat {
  const key = `${intlLocale}|${opts.style ?? "decimal"}|${opts.currency ?? ""}|${opts.currencyDisplay ?? ""}|${opts.minimumFractionDigits ?? ""}|${opts.maximumFractionDigits ?? ""}`;
  const hit = numberFormatCache.get(key);
  if (hit) return hit;
  const fmt = new Intl.NumberFormat(intlLocale, opts);
  if (numberFormatCache.size >= 128) {
    const oldest = numberFormatCache.keys().next().value;
    if (oldest !== undefined) numberFormatCache.delete(oldest);
  }
  numberFormatCache.set(key, fmt);
  return fmt;
}

/**
 * Precision tabular number formatter:
 * - Emits true typographic minus `−` (`\u2212`) by default (opt into ASCII `-` via `asciiMinus: true`)
 * - Deterministic localized compact notation (`万`/`亿`/`万亿` in zh, `K`/`M`/`B`/`T` in en) with rounding carry-over
 * - Optional `signDisplay` (`"auto" | "always" | "exceptZero" | "never"`)
 * - Safe em-dash `—` fallback for `null`, `undefined`, `NaN`, or `±Infinity`
 */
export function formatToneNumber(
  value: number | null | undefined,
  options?: ToneNumberFormatOptions,
): string {
  const fallback = options?.fallback ?? "—";
  if (
    value === null ||
    value === undefined ||
    typeof value !== "number" ||
    !Number.isFinite(value)
  ) {
    return fallback;
  }

  const locale = options?.locale ?? "zh";
  const intlLocale = locale === "zh" ? "zh-CN" : "en-US";
  const isNegative = value < 0;
  const abs = Math.abs(value);
  const minus = options?.asciiMinus ? "-" : "\u2212";
  const decimals = options?.decimals;
  const signDisplay = options?.signDisplay ?? "auto";

  let formatted: string;

  if (options?.percent) {
    const pctOpts: Intl.NumberFormatOptions =
      decimals !== undefined
        ? { style: "percent", minimumFractionDigits: decimals, maximumFractionDigits: decimals }
        : { style: "percent", maximumFractionDigits: 2 };
    formatted = getCachedNumberFormat(intlLocale, pctOpts).format(abs);
  } else if (options?.compact) {
    const tiers: ReadonlyArray<{ threshold: number; suffix: string }> =
      locale === "zh"
        ? [
            { threshold: 1, suffix: "" },
            { threshold: 1e4, suffix: "万" },
            { threshold: 1e8, suffix: "亿" },
            { threshold: 1e12, suffix: "万亿" },
          ]
        : [
            { threshold: 1, suffix: "" },
            { threshold: 1e3, suffix: "K" },
            { threshold: 1e6, suffix: "M" },
            { threshold: 1e9, suffix: "B" },
            { threshold: 1e12, suffix: "T" },
          ];

    let tierIdx = 0;
    for (let i = tiers.length - 1; i > 0; i -= 1) {
      const tier = tiers[i];
      if (tier && abs >= tier.threshold) {
        tierIdx = i;
        break;
      }
    }

    let currentTier = tiers[tierIdx] ?? { threshold: 1, suffix: "" };
    let scaled = abs / currentTier.threshold;
    let maxFrac =
      decimals !== undefined ? decimals : currentTier.suffix ? (scaled >= 100 ? 0 : 1) : 2;

    while (tierIdx < tiers.length - 1) {
      const nextTier = tiers[tierIdx + 1];
      if (!nextTier) break;
      const nextRatio = nextTier.threshold / currentTier.threshold;
      const factor = 10 ** maxFrac;
      const rounded = Math.round((scaled + Number.EPSILON) * factor) / factor;
      if (rounded >= nextRatio) {
        tierIdx += 1;
        currentTier = nextTier;
        scaled = abs / currentTier.threshold;
        maxFrac = decimals !== undefined ? decimals : scaled >= 100 ? 0 : 1;
      } else {
        break;
      }
    }

    const numOpts: Intl.NumberFormatOptions =
      decimals !== undefined
        ? { minimumFractionDigits: decimals, maximumFractionDigits: decimals }
        : { maximumFractionDigits: maxFrac };
    const body = `${getCachedNumberFormat(intlLocale, numOpts).format(scaled)}${currentTier.suffix}`;
    formatted = options.currency
      ? `${resolveCurrencySymbol(intlLocale, options.currency)}${body}`
      : body;
  } else if (options?.currency) {
    try {
      const curOpts: Intl.NumberFormatOptions = {
        style: "currency",
        currency: options.currency,
        currencyDisplay: "narrowSymbol",
        ...(decimals !== undefined
          ? { minimumFractionDigits: decimals, maximumFractionDigits: decimals }
          : {}),
      };
      formatted = getCachedNumberFormat(intlLocale, curOpts).format(abs);
    } catch {
      const numOpts: Intl.NumberFormatOptions =
        decimals !== undefined
          ? { minimumFractionDigits: decimals, maximumFractionDigits: decimals }
          : { maximumFractionDigits: 2 };
      formatted = `${options.currency} ${getCachedNumberFormat(intlLocale, numOpts).format(abs)}`;
    }
  } else {
    const numOpts: Intl.NumberFormatOptions =
      decimals !== undefined
        ? { minimumFractionDigits: decimals, maximumFractionDigits: decimals }
        : { maximumFractionDigits: 3 };
    formatted = getCachedNumberFormat(intlLocale, numOpts).format(abs);
  }

  const isNonZero = /[1-9]/.test(formatted);
  if (signDisplay === "never") return formatted;
  if (isNegative && isNonZero) return `${minus}${formatted}`;
  if (!isNegative && (signDisplay === "always" || (signDisplay === "exceptZero" && isNonZero))) {
    return `+${formatted}`;
  }
  return formatted;
}

let toneSoundOverride: boolean | null = null;
let toneLastSoundMs = 0;
const toneSoundListeners = new Set<(enabled: boolean) => void>();
const TONE_SOUND_COOLDOWN_MS = 25;

/** Returns whether optional Tone UI micro-acoustics are enabled (wired to LadyBox appearance store). */
export function isToneSoundEnabled(): boolean {
  if (toneSoundOverride !== null) return toneSoundOverride;
  return Boolean(useAppearanceStore.getState().appearance.soundEffects);
}

/** Toggles Tone UI micro-acoustics override. */
export function setToneSoundEnabled(enabled: boolean): void {
  if (toneSoundOverride === enabled) return;
  toneSoundOverride = enabled;
  for (const listener of toneSoundListeners) {
    listener(enabled);
  }
}

/** Subscribes to `toneSoundEnabled` changes. */
export function subscribeToneSoundEnabled(listener: (enabled: boolean) => void): () => void {
  toneSoundListeners.add(listener);
  return () => {
    toneSoundListeners.delete(listener);
  };
}

/** Triggers optional micro-acoustic feedback gated on LadyBox's opt-in sound setting. */
export function triggerToneSound(
  kind: ToneSoundKind = "tick",
  options?: ToneSoundOptions,
): boolean {
  const allowed = options?.force || options?.allowGlobal || isToneSoundEnabled();
  if (!allowed) return false;
  if (typeof document !== "undefined") {
    if (document.documentElement.getAttribute("data-tone-motion") === "instant") return false;
    if (document.documentElement.dataset.windowVisible === "false") return false;
  }
  const bypassCooldown = options?.bypassCooldown ?? Boolean(options?.force);
  const nowMs = typeof performance !== "undefined" ? performance.now() : Date.now();
  if (!bypassCooldown && nowMs - toneLastSoundMs < TONE_SOUND_COOLDOWN_MS) {
    return false;
  }
  toneLastSoundMs = nowMs;

  if (kind === "pop" || kind === "confirm") {
    playBoxSound("seal", true);
  } else if (kind === "toggle-on") {
    playBoxSound("lantern", true);
  } else {
    playBoxSound("tap", true);
  }
  return true;
}

const TONE_HAPTIC_PATTERNS: Record<ToneHapticKind, number | number[]> = {
  selection: 6,
  impact: 12,
  "impact-light": 10,
  "impact-medium": 18,
  success: [10, 40, 14],
  warning: [16, 45, 16],
  error: [22, 40, 22, 40, 28],
};

/** Safe haptic bridge (no-op on desktop macOS/Electron). */
export function triggerToneHaptic(kind: ToneHapticKind = "selection"): void {
  if (typeof navigator === "undefined" || typeof navigator.vibrate !== "function") return;
  try {
    if (
      typeof document !== "undefined" &&
      document.documentElement.getAttribute("data-tone-motion") === "instant"
    ) {
      return;
    }
    navigator.vibrate(TONE_HAPTIC_PATTERNS[kind] ?? TONE_HAPTIC_PATTERNS.selection);
  } catch {
    // Ignore unsupported environments.
  }
}

function subscribeWindowVisibility(onStoreChange: () => void): () => void {
  if (typeof document === "undefined") return () => {};
  const handler = () => onStoreChange();
  document.addEventListener("visibilitychange", handler);
  let observer: MutationObserver | null = null;
  if (typeof MutationObserver !== "undefined" && document.documentElement) {
    observer = new MutationObserver(handler);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-window-visible"],
    });
  }
  return () => {
    document.removeEventListener("visibilitychange", handler);
    observer?.disconnect();
  };
}

function getWindowVisibilitySnapshot(): boolean {
  if (typeof document === "undefined") return true;
  if (document.documentElement?.dataset.windowVisible === "false") return false;
  return document.visibilityState !== "hidden";
}

/** Reactive background zero-power visibility signal (`document.visibilityState` & `data-window-visible`). */
export function useWindowVisible(): boolean {
  return useSyncExternalStore(subscribeWindowVisibility, getWindowVisibilitySnapshot, () => true);
}

/** True only when the window is visible AND reduced motion is inactive (`AGENTS.md` §2). */
export function useToneMotionEnabled(): boolean {
  const reduced = useReducedMotionActive();
  const visible = useWindowVisible();
  return visible && !reduced;
}
