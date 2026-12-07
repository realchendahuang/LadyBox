import { useId, useLayoutEffect } from "react";
import { create } from "zustand";
import { boundsEqual, getNativeBrowserBridge, type NativeBrowserRect } from "../native-browser";

export interface NativeOverlayStoreState {
  masks: Record<string, true>;
  maskCount: number;
  activeBrowserBounds: NativeBrowserRect | null;
  acquireMask: (token: string) => void;
  releaseMask: (token: string) => void;
  setActiveBrowserBounds: (bounds: NativeBrowserRect | null) => void;
  reset: () => void;
}

const TOAST_MIN_LEFT_SPACE_PX = 280;

function syncToastInsetCssVar(bounds: NativeBrowserRect | null): void {
  if (typeof globalThis.document === "undefined" || typeof globalThis.window === "undefined") {
    return;
  }
  const root = globalThis.document.documentElement;
  if (!bounds || bounds.width <= 0 || bounds.height <= 0) {
    root.style.removeProperty("--dh-native-browser-toast-inset-right");
    return;
  }
  const viewportWidth = globalThis.window.innerWidth || 0;
  // Only shift the bottom-right toast left when the native browser sits near the right edge
  // and leaves comfortable horizontal room on the left so the toast never gets squeezed or occluded.
  const distanceFromRight = Math.max(0, viewportWidth - (bounds.x + bounds.width));
  if (distanceFromRight <= 48 && bounds.x >= TOAST_MIN_LEFT_SPACE_PX) {
    const insetRight = Math.max(0, Math.round(viewportWidth - bounds.x));
    root.style.setProperty("--dh-native-browser-toast-inset-right", `${insetRight}px`);
  } else {
    root.style.removeProperty("--dh-native-browser-toast-inset-right");
  }
}

export const useNativeOverlayStore = create<NativeOverlayStoreState>()((set, get) => ({
  masks: {},
  maskCount: 0,
  activeBrowserBounds: null,

  acquireMask: (token) => {
    const prev = get();
    if (prev.masks[token]) return;
    const nextMasks = { ...prev.masks, [token]: true as const };
    const nextCount = Object.keys(nextMasks).length;
    set({ masks: nextMasks, maskCount: nextCount });
    if (prev.maskCount === 0) {
      // Return native OS focus to the main renderer immediately when the first overlay opens
      // so Escape and modal keyboard traps work reliably even if the webpage held focus.
      try {
        void getNativeBrowserBridge()?.blur();
      } catch {
        // Ignore bridge errors during teardown.
      }
    }
  },

  releaseMask: (token) => {
    const prev = get();
    if (!prev.masks[token]) return;
    const { [token]: _removed, ...rest } = prev.masks;
    set({ masks: rest, maskCount: Object.keys(rest).length });
  },

  setActiveBrowserBounds: (bounds) => {
    const prev = get().activeBrowserBounds;
    if (boundsEqual(prev, bounds)) return;
    set({ activeBrowserBounds: bounds ? { ...bounds } : null });
    syncToastInsetCssVar(bounds);
  },

  reset: () => {
    set({ masks: {}, maskCount: 0, activeBrowserBounds: null });
    syncToastInsetCssVar(null);
  },
}));

/** Synchronous accessor for non-React DOM utilities such as IconHints tooltip positioning. */
export function getActiveNativeBrowserBounds(): NativeBrowserRect | null {
  return useNativeOverlayStore.getState().activeBrowserBounds;
}

/**
 * Registers an active React overlay (Modal, Popover, Menu, Dropdown, Command Palette)
 * before paint (`useLayoutEffect`) so any embedded Electron `WebContentsView` immediately
 * masks behind a static snapshot and never occludes interactive chrome.
 */
export function useNativeOverlayMask(active: boolean, explicitId?: string): void {
  const generatedId = useId();
  const token = explicitId || `overlay:${generatedId}`;

  useLayoutEffect(() => {
    if (!active) return undefined;
    const store = useNativeOverlayStore.getState();
    store.acquireMask(token);
    return () => {
      useNativeOverlayStore.getState().releaseMask(token);
    };
  }, [active, token]);
}
