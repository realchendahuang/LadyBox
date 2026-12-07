import { useSyncExternalStore } from "react";
import { playBoxSound } from "../../features/box-status/boxSound";
import { useReducedMotionActive } from "../../motion";
import { useAppearanceStore } from "../../stores/appearance";

export const TONE_ICON_STROKE = 1.5;

export const TONE_ICON_SIZES = {
  xs: 12,
  sm: 14,
  md: 16,
  lg: 18,
  xl: 20,
} as const;

export type ToneSoundKind = "tick" | "pop" | "toggle-on" | "toggle-off" | "confirm" | "error";

/** Joins class names cleanly while skipping falsy inputs. */
export function toneCn(...inputs: ReadonlyArray<string | false | null | undefined>): string {
  const out: string[] = [];
  for (const item of inputs) {
    if (!item) continue;
    const trimmed = item.trim();
    if (trimmed) out.push(trimmed);
  }
  return out.join(" ");
}

export const cn = toneCn;

export interface ToneNumberFormatOptions {
  locale?: "zh" | "en";
  compact?: boolean;
  decimals?: number;
  percent?: boolean;
  fallback?: string;
  asciiMinus?: boolean;
}

/** Formats tabular telemetry numbers with typographic minus (`−`) and safe fallback (`—`). */
export function formatToneNumber(
  value: number | null | undefined,
  options?: ToneNumberFormatOptions,
): string {
  const fallback = options?.fallback ?? "—";
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return fallback;
  }
  const locale = options?.locale ?? "zh";
  const intlLocale = locale === "zh" ? "zh-CN" : "en-US";
  const abs = Math.abs(value);
  const minus = options?.asciiMinus ? "-" : "\u2212";
  const decimals = options?.decimals;

  let formatted: string;
  if (options?.percent) {
    formatted = new Intl.NumberFormat(
      intlLocale,
      decimals !== undefined
        ? { style: "percent", minimumFractionDigits: decimals, maximumFractionDigits: decimals }
        : { style: "percent", maximumFractionDigits: 2 },
    ).format(abs);
  } else if (options?.compact) {
    let scaled = abs;
    let suffix = "";
    if (locale === "zh") {
      if (abs >= 1e12) {
        scaled = abs / 1e12;
        suffix = "万亿";
      } else if (abs >= 1e8) {
        scaled = abs / 1e8;
        suffix = "亿";
      } else if (abs >= 1e4) {
        scaled = abs / 1e4;
        suffix = "万";
      }
    } else if (abs >= 1e12) {
      scaled = abs / 1e12;
      suffix = "T";
    } else if (abs >= 1e9) {
      scaled = abs / 1e9;
      suffix = "B";
    } else if (abs >= 1e6) {
      scaled = abs / 1e6;
      suffix = "M";
    } else if (abs >= 1e3) {
      scaled = abs / 1e3;
      suffix = "K";
    }
    formatted = `${new Intl.NumberFormat(
      intlLocale,
      decimals !== undefined
        ? { minimumFractionDigits: decimals, maximumFractionDigits: decimals }
        : suffix
          ? { maximumFractionDigits: scaled >= 100 ? 0 : 1 }
          : { maximumFractionDigits: 2 },
    ).format(scaled)}${suffix}`;
  } else {
    formatted = new Intl.NumberFormat(
      intlLocale,
      decimals !== undefined
        ? { minimumFractionDigits: decimals, maximumFractionDigits: decimals }
        : { maximumFractionDigits: 3 },
    ).format(abs);
  }

  return value < 0 && /[1-9]/.test(formatted) ? `${minus}${formatted}` : formatted;
}

/** Triggers optional micro-acoustic feedback strictly gated on LadyBox's opt-in sound setting. */
export function triggerToneSound(kind: ToneSoundKind = "tick"): void {
  const enabled = useAppearanceStore.getState().appearance.soundEffects;
  if (!enabled) return;
  if (kind === "pop" || kind === "confirm") {
    playBoxSound("seal", true);
  } else if (kind === "toggle-on") {
    playBoxSound("lantern", true);
  } else if (kind === "toggle-off" || kind === "error") {
    playBoxSound("tap", true);
  } else {
    playBoxSound("tap", true);
  }
}

/** Safe haptic bridge (no-op on desktop macOS/Electron). */
export function triggerToneHaptic(kind: "selection" | "impact" | "success" = "selection"): void {
  if (typeof navigator === "undefined" || typeof navigator.vibrate !== "function") return;
  try {
    navigator.vibrate(kind === "impact" ? 12 : kind === "success" ? [8, 40, 10] : 6);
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
