"use client";

import * as React from "react";

export interface ToneVisualViewportState {
  keyboardInset: number;
  height: number;
  offsetTop: number;
  isKeyboardOpen: boolean;
}

let toneKeyboardInsetWriterCount = 0;

/**
 * Tracks `window.visualViewport` resize/scroll events to compute soft-keyboard inset
 * and publishes `--tone-keyboard-inset` onto `document.documentElement` (SSR-safe, ref-counted).
 */
export function useToneVisualViewport(options?: {
  enabled?: boolean;
  writeCssVar?: boolean;
}): ToneVisualViewportState {
  const enabled = options?.enabled ?? true;
  const writeCssVar = options?.writeCssVar ?? true;
  const [state, setState] = React.useState<ToneVisualViewportState>({
    keyboardInset: 0,
    height: 0,
    offsetTop: 0,
    isKeyboardOpen: false,
  });

  React.useEffect(() => {
    if (!enabled || typeof window === "undefined") return;
    const vv = window.visualViewport;
    if (!vv) return;

    if (writeCssVar) toneKeyboardInsetWriterCount += 1;

    const sync = () => {
      const rawInset = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
      const keyboardInset = rawInset > 40 ? rawInset : 0;
      const height = Math.round(vv.height);
      const offsetTop = Math.round(vv.offsetTop);
      setState((prev) =>
        prev.keyboardInset === keyboardInset &&
        prev.height === height &&
        prev.offsetTop === offsetTop
          ? prev
          : {
              keyboardInset,
              height,
              offsetTop,
              isKeyboardOpen: keyboardInset > 0,
            },
      );
      if (writeCssVar && typeof document !== "undefined") {
        document.documentElement.style.setProperty("--tone-keyboard-inset", `${keyboardInset}px`);
      }
    };

    sync();
    vv.addEventListener("resize", sync);
    vv.addEventListener("scroll", sync);
    return () => {
      vv.removeEventListener("resize", sync);
      vv.removeEventListener("scroll", sync);
      if (writeCssVar) {
        toneKeyboardInsetWriterCount = Math.max(0, toneKeyboardInsetWriterCount - 1);
        if (toneKeyboardInsetWriterCount === 0 && typeof document !== "undefined") {
          document.documentElement.style.setProperty("--tone-keyboard-inset", "0px");
        }
      }
    };
  }, [enabled, writeCssVar]);

  return state;
}
