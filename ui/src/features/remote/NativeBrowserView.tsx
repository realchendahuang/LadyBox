import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { writeClipboard } from "../../api";
import {
  boundsEqual,
  type FailClosedBlockReason,
  getNativeBrowserBridge,
  type NativeBrowserFindOptions,
  type NativeBrowserRect,
  normalizeNativeBounds,
  rectsIntersect,
} from "../../native-browser";
import { useNativeOverlayStore } from "../../stores/native-overlay";
import type { WorkbenchRemoteHandle } from "../../types/workbench";
import { useWindowVisibility } from "../../window-visibility";

export interface NativeBrowserViewProps {
  visible: boolean;
  focused?: boolean;
  masked?: boolean;
  slot?: "main" | "ide-drawer";
  borderRadius?: number;
  tabId?: string;
  zoom?: number;
  onZoomChange?: (zoom: number) => void;
  onLoadingChange?: (loading: boolean) => void;
  onBlockedChange?: (
    blocked: boolean,
    detail?: { reason?: FailClosedBlockReason; url?: string },
  ) => void;
  onStatus: (text: string) => void;
  onFallback: (text: string, message: string) => void;
}

const MIN_VISIBLE_DIMENSION_PX = 16;

const FULL_VIEWPORT_OVERLAY_SELECTOR =
  ".modal-scrim, .tone-modal-scrim, .settings-page, .diagnostic-fallback-viewport";

const FLOATING_OVERLAY_SELECTOR =
  '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-slot="select-content"], .browser-download-panel, .box-control-popover, .inline-select-list';

const COLLIDING_TOAST_SELECTOR = ".workbench-toast, .app-update-error";

const ALL_OVERLAY_SELECTOR = `${FULL_VIEWPORT_OVERLAY_SELECTOR}, ${FLOATING_OVERLAY_SELECTOR}, ${COLLIDING_TOAST_SELECTOR}`;

const OVERLAY_CLASS_HINT_RE =
  /\b(?:modal|scrim|popover|dialog|overlay|dropdown|toast|settings-page|diagnostic-fallback-viewport|browser-download-panel|box-control-popover|inline-select-list|tone-popup-motion|select-content|app-update-error)\b/i;

function isElementVisiblyMounted(node: Element): node is HTMLElement {
  if (!(node instanceof HTMLElement)) return false;
  if (!node.isConnected) return false;
  if (node.hidden) return false;
  if (node.getAttribute("aria-hidden") === "true") return false;
  const style = node.style;
  if (style.display === "none" || style.visibility === "hidden") return false;
  return true;
}

function scanDomOverlays(
  container: HTMLElement | null,
  containerRect: NativeBrowserRect | null,
): { occluded: boolean; knownOverlays: Set<Element> } {
  const knownOverlays = new Set<Element>();
  if (typeof document === "undefined" || !document.body) {
    return { occluded: false, knownOverlays };
  }
  const candidates = document.body.querySelectorAll(ALL_OVERLAY_SELECTOR);
  let occluded = false;
  for (const candidate of candidates) {
    if (container?.contains(candidate)) continue;
    knownOverlays.add(candidate);
    if (occluded) continue;
    if (!isElementVisiblyMounted(candidate)) continue;
    if (candidate.matches(FULL_VIEWPORT_OVERLAY_SELECTOR)) {
      occluded = true;
      continue;
    }
    const rawRect = candidate.getBoundingClientRect();
    const isToast = candidate.matches(COLLIDING_TOAST_SELECTOR);
    if (rawRect.width === 0 && rawRect.height === 0) {
      // Non-toast dialogs/menus mounted before first layout (or in jsdom) still mask conservatively.
      if (!isToast) occluded = true;
      continue;
    }
    if (!containerRect || containerRect.width <= 0 || containerRect.height <= 0) {
      if (!isToast) occluded = true;
      continue;
    }
    const overlayRect: NativeBrowserRect = {
      x: rawRect.left,
      y: rawRect.top,
      width: rawRect.width,
      height: rawRect.height,
    };
    if (rectsIntersect(containerRect, overlayRect, 2)) {
      occluded = true;
    }
  }
  return { occluded, knownOverlays };
}

function nodeMayBeOrContainOverlay(
  node: Node,
  container: HTMLElement | null,
  knownOverlays: ReadonlySet<Element>,
): boolean {
  if (!(node instanceof Element)) return false;
  if (container?.contains(node)) return false;
  if (knownOverlays.has(node) || node.matches(ALL_OVERLAY_SELECTOR)) return true;
  if (node.childElementCount > 0 && node.querySelector(ALL_OVERLAY_SELECTOR) !== null) return true;
  return false;
}

function isOverlayRelevantMutation(
  mutation: MutationRecord,
  container: HTMLElement | null,
  knownOverlays: ReadonlySet<Element>,
): boolean {
  if (container && (mutation.target === container || container.contains(mutation.target))) {
    return false;
  }
  if (mutation.type === "childList") {
    if (mutation.target === document.body) {
      for (const node of mutation.addedNodes) {
        if (node instanceof Element && !container?.contains(node)) return true;
      }
      for (const node of mutation.removedNodes) {
        if (node instanceof Element && !container?.contains(node)) return true;
      }
      return false;
    }
    for (const node of mutation.addedNodes) {
      if (nodeMayBeOrContainOverlay(node, container, knownOverlays)) return true;
    }
    for (const node of mutation.removedNodes) {
      if (nodeMayBeOrContainOverlay(node, container, knownOverlays)) return true;
    }
    return false;
  }
  if (mutation.type === "attributes") {
    const target = mutation.target;
    if (!(target instanceof Element)) return false;
    if (knownOverlays.has(target) || target.matches(ALL_OVERLAY_SELECTOR)) return true;
    if (
      mutation.attributeName === "class" &&
      typeof target.className === "string" &&
      OVERLAY_CLASS_HINT_RE.test(target.className)
    ) {
      return true;
    }
    if (knownOverlays.size > 0 && target !== document.body && target !== document.documentElement) {
      for (const overlay of knownOverlays) {
        if (target.contains(overlay)) return true;
      }
    }
    return false;
  }
  return false;
}

/**
 * Electron host-embedded Chromium viewport (`WebContentsView`) synchronized to a React layout slot.
 * Guarantees zero overlay occlusion via dual-layer masking (explicit React overlay store + DOM
 * rect-intersection safety net) with monotonic sequence gating and 0-flicker snapshot transitions.
 */
export const NativeBrowserView = forwardRef<WorkbenchRemoteHandle, NativeBrowserViewProps>(
  function NativeBrowserView(
    {
      visible,
      focused = true,
      masked = false,
      slot = "ide-drawer",
      borderRadius = 0,
      tabId,
      zoom = 1,
      onZoomChange,
      onLoadingChange,
      onBlockedChange,
      onStatus,
      onFallback,
    },
    ref,
  ) {
    const windowVisible = useWindowVisibility();
    const explicitMaskCount = useNativeOverlayStore((state) => state.maskCount);

    const containerRef = useRef<HTMLDivElement>(null);
    const [snapshotUrl, setSnapshotUrl] = useState<string | null>(null);
    const [domOccluded, setDomOccluded] = useState(false);
    const [boundsReady, setBoundsReady] = useState(false);

    const lastSentBoundsRef = useRef<NativeBrowserRect | null>(null);
    const lastSentMetaRef = useRef<{ slot: string; borderRadius: number } | null>(null);
    const boundsRafRef = useRef<number | null>(null);
    const unmaskClearRafRef = useRef<number | null>(null);
    const domCheckRafRef = useRef<number | null>(null);
    const maskSeqRef = useRef(0);
    const nativeVisibleRef = useRef(false);
    const nativeMaskedRef = useRef(false);
    const callbacksRef = useRef({
      onZoomChange,
      onLoadingChange,
      onBlockedChange,
      onStatus,
      onFallback,
    });
    callbacksRef.current = {
      onZoomChange,
      onLoadingChange,
      onBlockedChange,
      onStatus,
      onFallback,
    };

    const effectiveMasked = Boolean(masked || explicitMaskCount > 0 || domOccluded);
    const wantsVisible = Boolean(visible && windowVisible);
    const activeVisible = Boolean(wantsVisible && boundsReady);
    const stateRef = useRef({
      wantsVisible,
      effectiveMasked,
      slot,
      borderRadius,
    });
    stateRef.current = {
      wantsVisible,
      effectiveMasked,
      slot,
      borderRadius,
    };

    const cancelSnapshotClear = useCallback(() => {
      if (unmaskClearRafRef.current !== null) {
        cancelAnimationFrame(unmaskClearRafRef.current);
        unmaskClearRafRef.current = null;
      }
    }, []);

    const measureBounds = useCallback((): NativeBrowserRect | null => {
      const node = containerRef.current;
      if (!node?.isConnected) return null;
      return normalizeNativeBounds(node.getBoundingClientRect());
    }, []);

    const syncBoundsNow = useCallback(
      (force = false): NativeBrowserRect | null => {
        const bridge = getNativeBrowserBridge();
        const rect = measureBounds();
        const valid = Boolean(
          rect && rect.width >= MIN_VISIBLE_DIMENSION_PX && rect.height >= MIN_VISIBLE_DIMENSION_PX,
        );
        setBoundsReady(valid);
        if (!rect || !valid) {
          if (!valid) {
            lastSentBoundsRef.current = null;
            useNativeOverlayStore.getState().setActiveBrowserBounds(null);
          }
          return null;
        }
        const {
          slot: currentSlot,
          borderRadius: currentRadius,
          wantsVisible: isWanted,
          effectiveMasked: isMasked,
        } = stateRef.current;
        const metaChanged =
          !lastSentMetaRef.current ||
          lastSentMetaRef.current.slot !== currentSlot ||
          lastSentMetaRef.current.borderRadius !== currentRadius;
        if (force || metaChanged || !boundsEqual(lastSentBoundsRef.current, rect)) {
          lastSentBoundsRef.current = rect;
          lastSentMetaRef.current = { slot: currentSlot, borderRadius: currentRadius };
          if (bridge) {
            try {
              void bridge.setBounds({
                ...rect,
                slot: currentSlot,
                borderRadius: currentRadius,
              });
            } catch {
              // Ignore IPC failures when bridge disconnects.
            }
          }
        }
        if (isWanted && !isMasked) {
          useNativeOverlayStore.getState().setActiveBrowserBounds(rect);
        }
        return rect;
      },
      [measureBounds],
    );

    const scheduleBoundsSync = useCallback(
      (force = false) => {
        if (force) {
          if (boundsRafRef.current !== null) {
            cancelAnimationFrame(boundsRafRef.current);
            boundsRafRef.current = null;
          }
          syncBoundsNow(true);
          return;
        }
        if (boundsRafRef.current !== null) return;
        boundsRafRef.current = requestAnimationFrame(() => {
          boundsRafRef.current = null;
          syncBoundsNow(false);
        });
      },
      [syncBoundsNow],
    );

    // Imperative handle compatible with WorkbenchRemoteHandle (shared by keyboard/focus/drawer actions).
    useImperativeHandle(
      ref,
      () => ({
        focus: () => {
          const bridge = getNativeBrowserBridge();
          if (bridge && nativeVisibleRef.current && !nativeMaskedRef.current) {
            void bridge.focus();
          }
        },
        // Native WebContentsView handles standard Cmd+C/V/X/A/Z directly when focused.
        edit: () => false,
        copy: () => undefined,
        receiveCopy: () => undefined,
        paste: () => undefined,
        pasteText: (text: string) => {
          void writeClipboard(text)
            .then(() => {
              callbacksRef.current.onStatus("已复制到剪贴板，可在网页中按 ⌘V 粘贴");
            })
            .catch(() => {
              callbacksRef.current.onFallback(text, "未能写入剪贴板，请手动复制。");
            });
        },
        transfer: () => callbacksRef.current.onFallback("", "可在此使用本机复制、粘贴。"),
        syncSize: () => scheduleBoundsSync(true),
        openDevTools: () => {
          void getNativeBrowserBridge()?.openDevTools();
        },
        findInPage: (text: string, opts?: NativeBrowserFindOptions) => {
          void getNativeBrowserBridge()?.findInPage(text, opts);
        },
        stopFindInPage: () => {
          void getNativeBrowserBridge()?.stopFindInPage();
        },
      }),
      [scheduleBoundsSync],
    );

    // Subscribe to bridge state notifications (zoom, loading, fail-closed-blocked).
    useEffect(() => {
      const bridge = getNativeBrowserBridge();
      if (!bridge?.onStateChange) return undefined;
      return bridge.onStateChange((event) => {
        if (
          event.type === "zoom" &&
          typeof event.zoom === "number" &&
          Number.isFinite(event.zoom)
        ) {
          callbacksRef.current.onZoomChange?.(event.zoom);
        } else if (event.type === "loading" && typeof event.loading === "boolean") {
          callbacksRef.current.onLoadingChange?.(event.loading);
        } else if (event.type === "fail-closed-blocked") {
          const isBlocked = event.blocked !== false;
          if (event.reason !== undefined || event.url !== undefined) {
            callbacksRef.current.onBlockedChange?.(isBlocked, {
              reason: event.reason,
              url: event.url,
            });
          } else {
            callbacksRef.current.onBlockedChange?.(isBlocked);
          }
        }
      });
    }, []);

    // Note: intentionally do NOT reset fail-closed blocked state on tab switches;
    // a closed gate or proxy fault applies across the isolated browser session and
    // clears only when Electron emits `{ type: "fail-closed-blocked", blocked: false }`
    // or the user explicitly dismisses a transient scheme/host-port block.
    void tabId;

    // Keep native zoom synchronized with drawer zoom controls.
    useEffect(() => {
      if (!wantsVisible) return;
      const bridge = getNativeBrowserBridge();
      if (!bridge) return;
      try {
        void bridge.setZoom(zoom);
      } catch {
        // Ignore bridge errors.
      }
    }, [wantsVisible, zoom]);

    // Track container geometry continuously across resize, sidebar collapse, drawer drag, and DPR shifts.
    useLayoutEffect(() => {
      const node = containerRef.current;
      if (!node || !wantsVisible) {
        setBoundsReady(false);
        return undefined;
      }
      syncBoundsNow(true);
      const observer =
        typeof ResizeObserver !== "undefined"
          ? new ResizeObserver(() => scheduleBoundsSync(false))
          : null;
      observer?.observe(node);
      if (document.documentElement) observer?.observe(document.documentElement);
      const onResize = () => scheduleBoundsSync(false);
      window.addEventListener("resize", onResize);
      window.addEventListener("scroll", onResize, true);
      return () => {
        observer?.disconnect();
        window.removeEventListener("resize", onResize);
        window.removeEventListener("scroll", onResize, true);
        if (boundsRafRef.current !== null) {
          cancelAnimationFrame(boundsRafRef.current);
          boundsRafRef.current = null;
        }
      };
    }, [wantsVisible, scheduleBoundsSync, syncBoundsNow]);

    // Layer-2 DOM safety-net observer: detects any portaled dialog/menu/listbox/scrim overlapping the slot.
    useLayoutEffect(() => {
      if (!wantsVisible || typeof MutationObserver === "undefined" || !document.body) {
        setDomOccluded(false);
        return undefined;
      }
      let knownOverlays = new Set<Element>();
      const checkOverlays = () => {
        const rect = lastSentBoundsRef.current ?? measureBounds();
        const scan = scanDomOverlays(containerRef.current, rect);
        knownOverlays = scan.knownOverlays;
        setDomOccluded(scan.occluded);
      };
      const scheduleCheck = (mutations: MutationRecord[]) => {
        if (domCheckRafRef.current !== null) return;
        const container = containerRef.current;
        if (
          !mutations.some((mutation) =>
            isOverlayRelevantMutation(mutation, container, knownOverlays),
          )
        ) {
          return;
        }
        domCheckRafRef.current = requestAnimationFrame(() => {
          domCheckRafRef.current = null;
          checkOverlays();
        });
      };
      checkOverlays();
      const observer = new MutationObserver(scheduleCheck);
      observer.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["role", "class", "hidden", "aria-hidden", "style"],
      });
      return () => {
        observer.disconnect();
        if (domCheckRafRef.current !== null) {
          cancelAnimationFrame(domCheckRafRef.current);
          domCheckRafRef.current = null;
        }
      };
    }, [wantsVisible, measureBounds]);

    // Re-sync native bounds immediately when slot or borderRadius metadata changes.
    useEffect(() => {
      if (!wantsVisible) return;
      void slot;
      void borderRadius;
      scheduleBoundsSync(true);
    }, [wantsVisible, slot, borderRadius, scheduleBoundsSync]);

    // Core visibility + monotonic-sequence masking state machine.
    useLayoutEffect(() => {
      const bridge = getNativeBrowserBridge();
      if (!bridge) return undefined;

      let disposed = false;

      if (!activeVisible) {
        maskSeqRef.current += 1;
        cancelSnapshotClear();
        setSnapshotUrl(null);
        useNativeOverlayStore.getState().setActiveBrowserBounds(null);
        // Hide FIRST so clearing masked state can never flash the native view for a frame.
        if (nativeVisibleRef.current || nativeMaskedRef.current) {
          nativeVisibleRef.current = false;
          try {
            void bridge.setVisible(false);
          } catch {
            // Ignore bridge errors.
          }
        }
        if (nativeMaskedRef.current) {
          nativeMaskedRef.current = false;
          try {
            void Promise.resolve(bridge.setMasked(false)).catch(() => {});
          } catch {
            // Ignore bridge errors.
          }
        }
        return undefined;
      }

      const currentRect = syncBoundsNow(true);

      if (effectiveMasked) {
        const seq = ++maskSeqRef.current;
        cancelSnapshotClear();
        useNativeOverlayStore.getState().setActiveBrowserBounds(null);
        const wasVisible = nativeVisibleRef.current;
        const alreadyMasked = nativeMaskedRef.current;
        nativeMaskedRef.current = true;
        // Return focus immediately to main renderer so Escape / modal keyboard traps work.
        try {
          void bridge.blur();
        } catch {
          // Ignore focus transfer failures.
        }
        if (!alreadyMasked) {
          void Promise.resolve(bridge.setMasked(true, { captureSnapshot: wasVisible }))
            .then((result) => {
              if (disposed || maskSeqRef.current !== seq) return;
              if (result?.ok && typeof result.snapshot === "string" && result.snapshot) {
                setSnapshotUrl(result.snapshot);
              }
            })
            .catch(() => {});
        }
        return () => {
          disposed = true;
        };
      }

      // Unmasked & active: ensure latest bounds, unmask/show, then drop snapshot on next frame (0 flicker).
      const seq = ++maskSeqRef.current;
      const wasMasked = nativeMaskedRef.current;
      nativeMaskedRef.current = false;
      nativeVisibleRef.current = true;
      if (currentRect) {
        useNativeOverlayStore.getState().setActiveBrowserBounds(currentRect);
      }

      const scheduleSnapshotClear = () => {
        cancelSnapshotClear();
        if (typeof requestAnimationFrame === "function") {
          unmaskClearRafRef.current = requestAnimationFrame(() => {
            unmaskClearRafRef.current = null;
            if (!disposed && maskSeqRef.current === seq) {
              setSnapshotUrl(null);
            }
          });
        } else {
          setSnapshotUrl(null);
        }
      };

      const revealPromise = wasMasked
        ? Promise.resolve(bridge.setMasked(false)).then(() => bridge.setVisible(true))
        : Promise.resolve(bridge.setVisible(true));

      void revealPromise
        .then(() => {
          if (disposed || maskSeqRef.current !== seq) return;
          scheduleSnapshotClear();
        })
        .catch(() => {
          if (!disposed && maskSeqRef.current === seq) {
            setSnapshotUrl(null);
          }
        });

      return () => {
        disposed = true;
      };
    }, [activeVisible, cancelSnapshotClear, effectiveMasked, syncBoundsNow]);

    // Sync initial focus when explicitly focused and unmasked.
    useEffect(() => {
      if (!activeVisible || effectiveMasked || !focused) return undefined;
      const bridge = getNativeBrowserBridge();
      if (!bridge) return undefined;
      const timer = setTimeout(() => {
        if (
          nativeVisibleRef.current &&
          !nativeMaskedRef.current &&
          !document.activeElement?.closest(".chrome, input, textarea, [role='dialog']")
        ) {
          void bridge.focus();
        }
      }, 60);
      return () => clearTimeout(timer);
    }, [activeVisible, effectiveMasked, focused]);

    // Always detach native WebContentsView cleanly on unmount.
    useEffect(() => {
      return () => {
        maskSeqRef.current += 1;
        cancelSnapshotClear();
        if (boundsRafRef.current !== null) {
          cancelAnimationFrame(boundsRafRef.current);
          boundsRafRef.current = null;
        }
        if (domCheckRafRef.current !== null) {
          cancelAnimationFrame(domCheckRafRef.current);
          domCheckRafRef.current = null;
        }
        useNativeOverlayStore.getState().setActiveBrowserBounds(null);
        const bridge = getNativeBrowserBridge();
        if (bridge) {
          try {
            void bridge.setVisible(false);
            if (nativeMaskedRef.current) {
              void Promise.resolve(bridge.setMasked(false)).catch(() => {});
            }
          } catch {
            // Ignore teardown errors.
          }
        }
        nativeVisibleRef.current = false;
        nativeMaskedRef.current = false;
      };
    }, [cancelSnapshotClear]);

    return (
      <div
        ref={containerRef}
        data-testid="native-browser-view"
        data-visible={String(activeVisible)}
        data-masked={String(effectiveMasked)}
        data-slot={slot}
        className={`native-browser-view absolute inset-0 overflow-hidden bg-[var(--tone-bg)] ${
          visible ? "" : "concealed pointer-events-none invisible -z-10"
        }`}
      >
        {snapshotUrl && (
          <img
            src={snapshotUrl}
            alt=""
            aria-hidden="true"
            draggable={false}
            data-testid="native-browser-snapshot"
            className="pointer-events-none absolute inset-0 h-full w-full object-fill select-none"
          />
        )}
      </div>
    );
  },
);
