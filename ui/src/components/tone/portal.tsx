"use client";

import { DirectionProvider as BaseDirectionProvider } from "@base-ui/react/direction-provider";
import type { Transition } from "motion/react";
import * as React from "react";
import { createPortal } from "react-dom";
import {
  isReducedMotionActive,
  resolveToneTransition,
  type ToneMotionMode,
  useReducedMotionActive,
} from "../../motion";
import { type ToneHapticKind, triggerToneHaptic } from "./utils";

export { triggerToneHaptic, type ToneHapticKind };

const TONE_LOCALE_CONTEXT_KEY = Symbol.for("tone-ui.locale-context");
const ToneLocaleContext: React.Context<"zh" | "en"> = (() => {
  const store = globalThis as Record<PropertyKey, unknown>;
  const existing = store[TONE_LOCALE_CONTEXT_KEY] as React.Context<"zh" | "en"> | undefined;
  if (existing) return existing;
  const created = React.createContext<"zh" | "en">("zh");
  store[TONE_LOCALE_CONTEXT_KEY] = created;
  return created;
})();

/**
 * Provides default UI locale (`"zh"` or `"en"`) and optional Base UI writing direction
 * (`"ltr"` | `"rtl"`) to all Tone UI primitives.
 */
export function ToneLocaleProvider({
  locale = "zh",
  dir = "ltr",
  children,
}: {
  locale?: "zh" | "en";
  dir?: "ltr" | "rtl";
  children: React.ReactNode;
}) {
  return (
    <BaseDirectionProvider direction={dir}>
      <ToneLocaleContext.Provider value={locale}>{children}</ToneLocaleContext.Provider>
    </BaseDirectionProvider>
  );
}

/**
 * Reads the active Tone UI locale from `ToneLocaleProvider` (defaults to `"zh"`),
 * with optional explicit prop override.
 */
export function useToneLocale(override?: "zh" | "en"): "zh" | "en" {
  const ctx = React.useContext(ToneLocaleContext);
  return override ?? ctx;
}

/** SSR-safe isomorphic layout effect. */
export const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? React.useLayoutEffect : React.useEffect;

/** Canonical Tone UI responsive breakpoints (px). */
export const TONE_BREAKPOINTS = {
  sm: 640,
  md: 768,
  lg: 1024,
  xl: 1280,
  "2xl": 1536,
} as const;

export type ToneBreakpointKey = keyof typeof TONE_BREAKPOINTS;

const getServerMediaQuerySnapshot = () => false;

/** SSR-safe CSS media query observer powered by `useSyncExternalStore`. */
export function useToneMediaQuery(query: string): boolean {
  const subscribe = React.useCallback(
    (onStoreChange: () => void) => {
      if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
        return () => {};
      }
      const mq = window.matchMedia(query);
      if (typeof mq.addEventListener === "function") {
        mq.addEventListener("change", onStoreChange);
        return () => mq.removeEventListener("change", onStoreChange);
      }
      mq.addListener(onStoreChange);
      return () => mq.removeListener(onStoreChange);
    },
    [query],
  );

  const getSnapshot = React.useCallback(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return false;
    }
    return window.matchMedia(query).matches;
  }, [query]);

  return React.useSyncExternalStore(subscribe, getSnapshot, getServerMediaQuerySnapshot);
}

/** Viewport mobile breakpoint hook. Defaults to `< 768px` (`TONE_BREAKPOINTS.md`). */
export function useToneIsMobile(breakpointPx: number = TONE_BREAKPOINTS.md): boolean {
  const maxWidth = Math.max(0, Math.floor(breakpointPx) - 1);
  return useToneMediaQuery(`(max-width: ${maxWidth}px)`);
}

/** Container-aware responsive width observer via `ResizeObserver`. */
export function useToneContainerBelow(
  thresholdPx = 560,
  enabled = true,
): {
  containerRef: (node: HTMLElement | null) => void;
  isCompact: boolean;
} {
  const [el, setEl] = React.useState<HTMLElement | null>(null);
  const [isCompact, setIsCompact] = React.useState(false);

  const containerRef = React.useCallback((node: HTMLElement | null) => {
    setEl(node);
  }, []);

  useIsomorphicLayoutEffect(() => {
    if (!enabled || !el) {
      setIsCompact(false);
      return;
    }
    const update = (w: number) => {
      if (w <= 0) return;
      const next = w < thresholdPx;
      setIsCompact((prev) => (prev === next ? prev : next));
    };
    update(el.getBoundingClientRect().width);
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const inlineSize = entry.borderBoxSize?.[0]?.inlineSize ?? entry.contentRect.width;
      update(inlineSize);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [el, enabled, thresholdPx]);

  return { containerRef, isCompact };
}

/** Synchronously checks whether `<html data-tone-motion="instant">` is active. */
export function isToneInstantMotion(): boolean {
  return (
    typeof document !== "undefined" &&
    document.documentElement.getAttribute("data-tone-motion") === "instant"
  );
}

/** Synchronously checks whether reduced or instant motion is active. */
export function isToneMotionReduced(): boolean {
  if (isToneInstantMotion()) return true;
  return isReducedMotionActive("user");
}

const TONE_INHERITED_DATA_ATTRS = [
  "data-tone-surface",
  "data-tone-glass-clarity",
  "data-tone-mode",
  "data-tone-density",
  "data-tone-font-size",
  "data-tone-motion",
] as const;

const TONE_SCOPE_ROOT_DATA_ATTRS = [
  "data-tn-brand",
  "data-tn-mode",
  "data-theme",
  "data-mode",
  "data-tone-mode",
] as const;

const TONE_SCOPE_ROOT_CLASSES = ["dark", "tn-prose-cjk"] as const;

const TONE_THEME_ATTR_FILTER: string[] = Array.from(
  new Set([...TONE_INHERITED_DATA_ATTRS, ...TONE_SCOPE_ROOT_DATA_ATTRS, "class"]),
);
const TONE_THEME_ROOT_ATTR_FILTER: string[] = [...TONE_THEME_ATTR_FILTER, "style"];

let toneThemeObserver: MutationObserver | null = null;
const toneThemeSubscribers = new Set<() => void>();
const toneThemeObservedCounts = new Map<HTMLElement, number>();
let toneThemeFlushScheduled = false;

function flushToneThemeSubscribers() {
  toneThemeFlushScheduled = false;
  for (const fn of toneThemeSubscribers) fn();
}

function scheduleToneThemeFlush() {
  if (toneThemeFlushScheduled || toneThemeSubscribers.size === 0) return;
  toneThemeFlushScheduled = true;
  if (typeof queueMicrotask === "function") {
    queueMicrotask(flushToneThemeSubscribers);
  } else {
    void Promise.resolve().then(flushToneThemeSubscribers);
  }
}

function rebuildToneThemeObserver() {
  if (toneThemeObserver) {
    toneThemeObserver.disconnect();
    toneThemeObserver = null;
  }
  if (
    typeof MutationObserver === "undefined" ||
    toneThemeSubscribers.size === 0 ||
    toneThemeObservedCounts.size === 0
  ) {
    return;
  }
  toneThemeObserver = new MutationObserver(scheduleToneThemeFlush);
  for (const node of toneThemeObservedCounts.keys()) {
    if (!node.isConnected) continue;
    const isRootLike =
      node === document.documentElement ||
      node === document.body ||
      node.hasAttribute("data-tn-brand") ||
      node.hasAttribute("data-tone-portal-root");
    toneThemeObserver.observe(node, {
      attributes: true,
      attributeFilter: isRootLike ? TONE_THEME_ROOT_ATTR_FILTER : TONE_THEME_ATTR_FILTER,
    });
  }
}

function isToneThemeScopeElement(el: HTMLElement): boolean {
  for (const attr of TONE_INHERITED_DATA_ATTRS) {
    if (el.hasAttribute(attr)) return true;
  }
  for (const attr of TONE_SCOPE_ROOT_DATA_ATTRS) {
    if (el.hasAttribute(attr)) return true;
  }
  if (el.hasAttribute("data-tone-portal-root")) return true;
  for (const cls of TONE_SCOPE_ROOT_CLASSES) {
    if (el.classList.contains(cls)) return true;
  }
  return false;
}

function subscribeToneThemeScope(source: HTMLElement | null, onChange: () => void): () => void {
  if (typeof MutationObserver === "undefined" || typeof document === "undefined" || !source) {
    return () => {};
  }

  const targets = new Set<HTMLElement>([document.documentElement, document.body]);
  let el: HTMLElement | null = source;
  while (el && el !== document.body && el !== document.documentElement) {
    if (isToneThemeScopeElement(el)) {
      targets.add(el);
    }
    if (el.hasAttribute("data-tn-brand")) break;
    el = el.parentElement;
  }

  let needsRebuild = !toneThemeObserver;
  for (const node of targets) {
    const prev = toneThemeObservedCounts.get(node) ?? 0;
    toneThemeObservedCounts.set(node, prev + 1);
    if (prev === 0) needsRebuild = true;
  }
  toneThemeSubscribers.add(onChange);
  if (needsRebuild) rebuildToneThemeObserver();

  return () => {
    toneThemeSubscribers.delete(onChange);
    let shrunk = false;
    for (const node of targets) {
      const next = (toneThemeObservedCounts.get(node) ?? 1) - 1;
      if (next <= 0) {
        toneThemeObservedCounts.delete(node);
        shrunk = true;
      } else {
        toneThemeObservedCounts.set(node, next);
      }
    }
    if (toneThemeSubscribers.size === 0 || shrunk) {
      rebuildToneThemeObserver();
    }
  };
}

interface ToneInheritedThemeState {
  attrs: Record<string, string>;
  inlineVars: Record<string, string>;
  scopeAttrs: Record<string, string>;
  scopeClassName: string;
}

function isSameStringRecord(a: Record<string, string>, b: Record<string, string>): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

function collectInheritedThemeState(
  source: HTMLElement | null,
  target?: HTMLElement | null,
): ToneInheritedThemeState {
  const attrs: Record<string, string> = {};
  const inlineVars: Record<string, string> = {};
  const scopeAttrs: Record<string, string> = {};
  const scopeClasses = new Set<string>();
  if (!source) return { attrs, inlineVars, scopeAttrs, scopeClassName: "" };

  let el: HTMLElement | null = source;
  let explicitLightScope = false;
  while (el && el !== document.body && el !== document.documentElement) {
    for (const attr of TONE_INHERITED_DATA_ATTRS) {
      if (!(attr in attrs)) {
        const val = el.getAttribute(attr);
        if (val !== null) attrs[attr] = val;
      }
    }
    if (!target || !el.contains(target)) {
      for (const attr of TONE_SCOPE_ROOT_DATA_ATTRS) {
        if (!(attr in scopeAttrs)) {
          const val = el.getAttribute(attr);
          if (val !== null) {
            scopeAttrs[attr] = val;
            if (
              (attr === "data-theme" || attr === "data-tone-mode" || attr === "data-tn-mode") &&
              val === "light"
            ) {
              explicitLightScope = true;
            }
          }
        }
      }
      for (const cls of TONE_SCOPE_ROOT_CLASSES) {
        if (cls === "dark" && explicitLightScope) continue;
        if (el.classList.contains(cls)) scopeClasses.add(cls);
      }
    }
    if (el.style && el.style.length > 0) {
      for (let i = 0; i < el.style.length; i += 1) {
        const prop = el.style[i];
        if (prop?.startsWith("--tone-") && !(prop in inlineVars)) {
          inlineVars[prop] = el.style.getPropertyValue(prop);
        }
      }
    }
    if (el.hasAttribute("data-tn-brand")) break;
    el = el.parentElement;
  }
  return {
    attrs,
    inlineVars,
    scopeAttrs,
    scopeClassName: Array.from(scopeClasses).join(" "),
  };
}

function resolvePortalContainer(
  explicit?: HTMLElement | null,
  ctx?: HTMLElement | null,
  anchor?: HTMLElement | null,
  viewport = false,
): HTMLElement | null {
  if (typeof document === "undefined") return null;
  if (explicit) return explicit;
  if (ctx) return ctx;
  if (viewport) return document.body;
  if (anchor) {
    const customRoot = anchor.closest<HTMLElement>("[data-tone-portal-root]");
    if (customRoot) return customRoot;
    const brandRoot = anchor.closest<HTMLElement>("[data-tn-brand]");
    if (brandRoot) return brandRoot;
  }
  return document.body;
}

export const TonePortalContext = React.createContext<HTMLElement | null>(null);
const TonePortalInlineContext = React.createContext<boolean>(false);
export const TonePortalOriginContext =
  React.createContext<React.RefObject<HTMLSpanElement | null> | null>(null);

/** Optional portal root provider for scoped previews, shadow roots, or inline test rendering. */
export function TonePortalProvider({
  container = null,
  inline = false,
  children,
}: {
  container?: HTMLElement | null;
  inline?: boolean;
  children: React.ReactNode;
}) {
  return (
    <TonePortalContext.Provider value={container}>
      <TonePortalInlineContext.Provider value={inline}>{children}</TonePortalInlineContext.Provider>
    </TonePortalContext.Provider>
  );
}

/** Resolves Base UI portal container and captures inherited Tone theme attributes/variables. */
export function useToneBasePortal(anchorRef?: React.RefObject<HTMLElement | null>) {
  const ctxContainer = React.useContext(TonePortalContext);
  const inlineCtx = React.useContext(TonePortalInlineContext);
  const probeRef = React.useRef<HTMLSpanElement | null>(null);
  const [resolved, setResolved] = React.useState<{
    container: HTMLElement | null;
    attrs: Record<string, string>;
    inlineVars: Record<string, string>;
    className: string;
  }>({ container: null, attrs: {}, inlineVars: {}, className: "" });

  useIsomorphicLayoutEffect(() => {
    const source = anchorRef?.current ?? probeRef.current;
    const sync = () => {
      const container = resolvePortalContainer(undefined, ctxContainer, source);
      const inherited = collectInheritedThemeState(source, container);
      const mergedAttrs: Record<string, string> = {
        ...inherited.scopeAttrs,
        ...inherited.attrs,
      };
      setResolved((prev) =>
        prev.container === container &&
        prev.className === inherited.scopeClassName &&
        isSameStringRecord(prev.attrs, mergedAttrs) &&
        isSameStringRecord(prev.inlineVars, inherited.inlineVars)
          ? prev
          : {
              container,
              attrs: mergedAttrs,
              inlineVars: inherited.inlineVars,
              className: inherited.scopeClassName,
            },
      );
    };
    sync();
    return subscribeToneThemeScope(source, sync);
  }, [ctxContainer, anchorRef]);

  return {
    probeRef,
    container: resolved.container,
    attrs: resolved.attrs,
    inlineVars: resolved.inlineVars,
    className: resolved.className,
    isInline: typeof document === "undefined" || inlineCtx,
  };
}

export function resolveBaseUiButtonTrigger(node: React.ReactNode): {
  render: React.ReactElement;
  nativeButton: boolean;
  children?: React.ReactNode;
} {
  if (React.isValidElement(node)) {
    const isNativeBtn =
      node.type === "button" ||
      (typeof node.type === "object" &&
        node.type !== null &&
        (node.type as { displayName?: string }).displayName === "ToneButton");
    return { render: node, nativeButton: isNativeBtn };
  }
  return { render: <span className="inline-flex" />, nativeButton: false, children: node };
}

export interface TonePortalProps {
  children: React.ReactNode;
  anchorRef?: React.RefObject<HTMLElement | null>;
  container?: HTMLElement | null;
  viewport?: boolean;
  disabled?: boolean;
}

/** Scope-aware portal primitive escaping ancestor overflow/transform stacking contexts. */
export function TonePortal({
  children,
  anchorRef,
  container,
  viewport = false,
  disabled = false,
}: TonePortalProps) {
  const ctxContainer = React.useContext(TonePortalContext);
  const probeRef = React.useRef<HTMLSpanElement | null>(null);
  const originProbeRef = React.useRef<HTMLSpanElement | null>(null);
  const [resolved, setResolved] = React.useState<{
    target: HTMLElement | null;
    attrs: Record<string, string>;
    inlineVars: Record<string, string>;
    scopeAttrs: Record<string, string>;
    scopeClassName: string;
  }>(() => ({
    target: disabled ? null : resolvePortalContainer(container, ctxContainer, null, viewport),
    attrs: {},
    inlineVars: {},
    scopeAttrs: {},
    scopeClassName: "",
  }));

  useIsomorphicLayoutEffect(() => {
    if (disabled) return;
    const source = anchorRef?.current ?? probeRef.current;
    const sync = () => {
      const target = resolvePortalContainer(container, ctxContainer, source, viewport);
      const inherited = collectInheritedThemeState(source, target);
      setResolved((prev) =>
        prev.target === target &&
        prev.scopeClassName === inherited.scopeClassName &&
        isSameStringRecord(prev.attrs, inherited.attrs) &&
        isSameStringRecord(prev.inlineVars, inherited.inlineVars) &&
        isSameStringRecord(prev.scopeAttrs, inherited.scopeAttrs)
          ? prev
          : {
              target,
              attrs: inherited.attrs,
              inlineVars: inherited.inlineVars,
              scopeAttrs: inherited.scopeAttrs,
              scopeClassName: inherited.scopeClassName,
            },
      );
    };
    sync();
    return subscribeToneThemeScope(source, sync);
  }, [container, ctxContainer, anchorRef, viewport, disabled]);

  if (disabled || typeof document === "undefined") {
    return <>{children}</>;
  }

  const hasScopeMirror =
    Object.keys(resolved.scopeAttrs).length > 0 || resolved.scopeClassName.length > 0;

  const layerNode = (
    <TonePortalOriginContext.Provider value={originProbeRef}>
      <div
        data-tone-portal-layer="true"
        {...resolved.attrs}
        style={{
          display: "contents",
          ...(resolved.inlineVars as React.CSSProperties),
        }}
      >
        <span
          ref={originProbeRef}
          data-tone-origin-probe="true"
          aria-hidden="true"
          style={{
            position: "fixed",
            top: 0,
            left: 0,
            width: 0,
            height: 0,
            pointerEvents: "none",
          }}
        />
        {children}
      </div>
    </TonePortalOriginContext.Provider>
  );

  return (
    <>
      <span ref={probeRef} style={{ display: "none" }} aria-hidden="true" />
      {resolved.target
        ? createPortal(
            hasScopeMirror ? (
              <div
                data-tone-portal-scope="true"
                {...resolved.scopeAttrs}
                className={resolved.scopeClassName || undefined}
                style={{ display: "contents" }}
              >
                {layerNode}
              </div>
            ) : (
              layerNode
            ),
            resolved.target,
          )
        : null}
    </>
  );
}

/* --- Global Overlay / Modal Stack Arbitration & Ref-Counted Scroll Lock --- */

interface ToneStackEntry {
  id: string;
  kind: "modal" | "floating";
  onEscape?: () => void;
}

const toneOverlayStack: ToneStackEntry[] = [];
const toneStackListeners = new Set<() => void>();
let toneGlobalKeyListenerBound = false;
let toneScrollLockCount = 0;
let toneScrollLocked = false;
let toneScrollUnlockTimer: number | null = null;
let toneSavedBodyOverflow = "";
let toneSavedBodyPaddingRight = "";

function emitStackChange() {
  for (const fn of toneStackListeners) fn();
}

function handleGlobalStackKeyDown(e: KeyboardEvent) {
  if (e.key !== "Escape") return;
  if (toneOverlayStack.length === 0) return;
  const top = toneOverlayStack[toneOverlayStack.length - 1];
  if (!top) return;
  if (top.onEscape) {
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    top.onEscape();
  }
}

function ensureGlobalStackListener() {
  if (typeof window === "undefined" || toneGlobalKeyListenerBound) return;
  window.addEventListener("keydown", handleGlobalStackKeyDown, true);
  toneGlobalKeyListenerBound = true;
}

function pushOverlayStack(entry: ToneStackEntry) {
  ensureGlobalStackListener();
  const idx = toneOverlayStack.findIndex((item) => item.id === entry.id);
  if (idx >= 0) toneOverlayStack.splice(idx, 1);
  toneOverlayStack.push(entry);
  emitStackChange();
}

function updateOverlayStackHandler(id: string, onEscape?: () => void) {
  const found = toneOverlayStack.find((item) => item.id === id);
  if (found) found.onEscape = onEscape;
}

function removeOverlayStack(id: string) {
  const idx = toneOverlayStack.findIndex((item) => item.id === id);
  if (idx >= 0) {
    toneOverlayStack.splice(idx, 1);
    emitStackChange();
  }
}

function getStackPosition(id: string): { isTop: boolean; index: number } {
  const idx = toneOverlayStack.findIndex((item) => item.id === id);
  return {
    isTop: idx >= 0 && idx === toneOverlayStack.length - 1,
    index: idx,
  };
}

function clearPendingScrollUnlock() {
  if (toneScrollUnlockTimer !== null && typeof window !== "undefined") {
    window.clearTimeout(toneScrollUnlockTimer);
    toneScrollUnlockTimer = null;
  }
}

function acquireBodyScrollLock() {
  if (typeof document === "undefined" || typeof window === "undefined") return;
  clearPendingScrollUnlock();
  if (!toneScrollLocked) {
    toneScrollLocked = true;
    toneSavedBodyOverflow = document.body.style.overflow;
    toneSavedBodyPaddingRight = document.body.style.paddingRight;
    const scrollbarW = window.innerWidth - document.documentElement.clientWidth;
    document.body.style.overflow = "hidden";
    if (scrollbarW > 0) {
      const currentPad = Number.parseFloat(getComputedStyle(document.body).paddingRight) || 0;
      document.body.style.paddingRight = `${currentPad + scrollbarW}px`;
    }
  }
  toneScrollLockCount += 1;
}

function finalizeBodyScrollUnlock() {
  if (typeof document === "undefined") return;
  if (toneScrollLockCount > 0 || !toneScrollLocked) return;
  toneScrollLocked = false;
  document.body.style.overflow = toneSavedBodyOverflow;
  document.body.style.paddingRight = toneSavedBodyPaddingRight;
}

function releaseBodyScrollLock(delayMs = 0) {
  if (typeof document === "undefined") return;
  toneScrollLockCount = Math.max(0, toneScrollLockCount - 1);
  if (toneScrollLockCount > 0) return;
  clearPendingScrollUnlock();
  if (delayMs > 0 && typeof window !== "undefined" && !isToneMotionReduced()) {
    toneScrollUnlockTimer = window.setTimeout(() => {
      toneScrollUnlockTimer = null;
      finalizeBodyScrollUnlock();
    }, delayMs);
    return;
  }
  finalizeBodyScrollUnlock();
}

/** Base z-indices aligned with `--tone-z-modal` (50) and `--tone-z-popover` (60). */
export const TONE_Z_MODAL_BASE = 50;
const TONE_Z_POPOVER_BASE = 60;

function resolveToneStackBaseZ(kind: "modal" | "floating"): number {
  const fallback = kind === "floating" ? TONE_Z_POPOVER_BASE : TONE_Z_MODAL_BASE;
  if (typeof window === "undefined" || typeof document === "undefined") return fallback;
  const token = kind === "floating" ? "--tone-z-popover" : "--tone-z-modal";
  const raw = window.getComputedStyle(document.documentElement).getPropertyValue(token).trim();
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/**
 * Top-of-stack Escape arbitration & deterministic z-index layering across nested modals & popovers.
 */
export function useModalStack(
  open: boolean,
  onEscape?: () => void,
  kind: "modal" | "floating" = "modal",
): { id: string; isTop: boolean; zIndex: number } {
  const id = React.useId();
  const onEscapeRef = React.useRef(onEscape);
  onEscapeRef.current = onEscape;

  const [, forceTick] = React.useState(0);

  useIsomorphicLayoutEffect(() => {
    const sub = () => forceTick((n) => n + 1);
    toneStackListeners.add(sub);
    return () => {
      toneStackListeners.delete(sub);
    };
  }, []);

  const hasEscapeHandler = typeof onEscape === "function";

  useIsomorphicLayoutEffect(() => {
    if (!open) return;
    pushOverlayStack({
      id,
      kind,
      onEscape: hasEscapeHandler ? () => onEscapeRef.current?.() : undefined,
    });
    return () => {
      removeOverlayStack(id);
    };
  }, [open, id, kind, hasEscapeHandler]);

  React.useEffect(() => {
    if (open) {
      updateOverlayStackHandler(id, hasEscapeHandler ? () => onEscapeRef.current?.() : undefined);
    }
  }, [open, id, hasEscapeHandler]);

  const pos = getStackPosition(id);
  const fallbackBaseZ = kind === "floating" ? TONE_Z_POPOVER_BASE : TONE_Z_MODAL_BASE;
  const [baseZ, setBaseZ] = React.useState<number>(fallbackBaseZ);

  useIsomorphicLayoutEffect(() => {
    if (!open) {
      setBaseZ(fallbackBaseZ);
      return;
    }
    setBaseZ(resolveToneStackBaseZ(kind));
  }, [open, kind, fallbackBaseZ]);

  const zIndex = pos.index >= 0 ? baseZ + pos.index * 2 : baseZ;

  return { id, isTop: pos.isTop, zIndex };
}

/**
 * Subscribes a top-most LadyBox modal/command overlay to `cage-close-modal` (Cmd+W / native close).
 */
export function useCageCloseModal(open: boolean, isTop: boolean, onClose?: () => void): void {
  const onCloseRef = React.useRef(onClose);
  onCloseRef.current = onClose;

  React.useEffect(() => {
    if (!open || !isTop || typeof document === "undefined") return;
    const handler = () => {
      onCloseRef.current?.();
    };
    document.addEventListener("cage-close-modal", handler);
    return () => {
      document.removeEventListener("cage-close-modal", handler);
    };
  }, [open, isTop]);
}

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "textarea:not([disabled])",
  'input:not([disabled]):not([type="hidden"])',
  "select:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(",");

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const nodes = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  return nodes.filter((el) => {
    if (el.getAttribute("aria-hidden") === "true") return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") return false;
    return true;
  });
}

/** Unified modal accessibility kernel (focus save/restore, focus trap, scroll lock, Escape stack). */
export function useDialogA11y(
  open: boolean,
  panelRef: React.RefObject<HTMLElement | null>,
  onClose: () => void,
  options?: {
    lockScroll?: boolean;
    restoreFocus?: boolean;
    closeOnEscape?: boolean;
    unlockDelayMs?: number;
  },
): { id: string; isTop: boolean; zIndex: number } {
  const lockScroll = options?.lockScroll ?? true;
  const restoreFocus = options?.restoreFocus ?? true;
  const closeOnEscape = options?.closeOnEscape ?? true;
  const unlockDelayMs = options?.unlockDelayMs ?? 160;
  const handleEscape = React.useCallback(() => {
    if (closeOnEscape) onClose();
  }, [closeOnEscape, onClose]);
  const stack = useModalStack(open, handleEscape, "modal");
  const prevFocusRef = React.useRef<HTMLElement | null>(null);

  React.useEffect(() => {
    if (!open || typeof document === "undefined") return;
    prevFocusRef.current = document.activeElement as HTMLElement | null;

    if (lockScroll) acquireBodyScrollLock();

    const rafId = window.requestAnimationFrame(() => {
      const panel = panelRef.current;
      if (!panel) return;
      const active = document.activeElement;
      if (active && panel.contains(active)) return;
      const focusables = getFocusableElements(panel);
      if (focusables.length > 0) {
        focusables[0]?.focus({ preventScroll: true });
      } else {
        if (!panel.hasAttribute("tabindex")) panel.setAttribute("tabindex", "-1");
        panel.focus({ preventScroll: true });
      }
    });

    return () => {
      window.cancelAnimationFrame(rafId);
      if (lockScroll) releaseBodyScrollLock(unlockDelayMs);
      if (restoreFocus) {
        const prev = prevFocusRef.current;
        if (prev?.isConnected && typeof prev.focus === "function") {
          window.requestAnimationFrame(() => {
            prev.focus({ preventScroll: true });
          });
        }
      }
    };
  }, [open, panelRef, lockScroll, restoreFocus, unlockDelayMs]);

  React.useEffect(() => {
    if (!open || !stack.isTop) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Tab") return;
      const panel = panelRef.current;
      if (!panel) return;
      const focusables = getFocusableElements(panel);
      if (focusables.length === 0) {
        e.preventDefault();
        panel.focus({ preventScroll: true });
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (!first || !last) return;
      const active = document.activeElement as HTMLElement | null;
      if (e.shiftKey) {
        if (!active || active === first || !panel.contains(active)) {
          e.preventDefault();
          last.focus();
        }
      } else {
        if (!active || active === last || !panel.contains(active)) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    const onFocusIn = (e: FocusEvent) => {
      const panel = panelRef.current;
      const target = e.target as HTMLElement | null;
      if (!panel || !target) return;
      if (panel.contains(target)) return;
      if (target.closest('[data-tone-portal-layer="true"]')) return;
      const focusables = getFocusableElements(panel);
      if (focusables.length > 0) {
        focusables[0]?.focus({ preventScroll: true });
      } else {
        panel.focus({ preventScroll: true });
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("focusin", onFocusIn, true);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("focusin", onFocusIn, true);
    };
  }, [open, stack.isTop, panelRef]);

  return stack;
}

/* Shared singleton observer for `<html data-tone-motion="instant">` */
let toneInstantMotionObserver: MutationObserver | null = null;
const toneInstantMotionListeners = new Set<(instant: boolean) => void>();

function subscribeToneInstantMotion(listener: (instant: boolean) => void): () => void {
  if (typeof document === "undefined") return () => {};
  toneInstantMotionListeners.add(listener);
  if (!toneInstantMotionObserver && typeof MutationObserver !== "undefined") {
    toneInstantMotionObserver = new MutationObserver(() => {
      const next = isToneInstantMotion();
      for (const fn of toneInstantMotionListeners) fn(next);
    });
    toneInstantMotionObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-tone-motion"],
    });
  }
  return () => {
    toneInstantMotionListeners.delete(listener);
    if (toneInstantMotionListeners.size === 0 && toneInstantMotionObserver) {
      toneInstantMotionObserver.disconnect();
      toneInstantMotionObserver = null;
    }
  };
}

/** SSR-safe observer for `<html data-tone-motion="instant">`. */
export function useToneInstantMotion(): boolean {
  const [instant, setInstant] = React.useState(false);

  React.useEffect(() => {
    setInstant(isToneInstantMotion());
    return subscribeToneInstantMotion(setInstant);
  }, []);

  return instant;
}

/**
 * Three-state SSR-safe motion mode observer integrating LadyBox's `MotionRoot` reduced-motion state:
 * - `"instant"` when `<html data-tone-motion="instant">` is active (true 0ms)
 * - `"reduced"` when LadyBox / OS reduced-motion is active (calm 120ms opacity)
 * - `"normal"` otherwise
 */
export function useToneMotionMode(): ToneMotionMode {
  const reduced = useReducedMotionActive();
  const instant = useToneInstantMotion();

  if (instant) return "instant";
  if (reduced) return "reduced";
  return "normal";
}

/** Resolves a `motion/react` transition across `"normal"` / `"reduced"` (120ms) / `"instant"` (0ms). */
export function useToneMotionTransition(
  normal: Transition,
  reducedOverride?: Transition,
): Transition {
  const mode = useToneMotionMode();
  return resolveToneTransition(normal, mode, reducedOverride);
}

/** SSR-safe reduced-motion observer honoring OS, LadyBox appearance preference, and instant mode. */
export function useReducedMotion(): boolean {
  return useToneMotionMode() !== "normal";
}

export function mergeRefs<T>(
  ...refs: ReadonlyArray<React.Ref<T> | undefined | null>
): React.RefCallback<T> {
  return (node: T | null) => {
    for (const ref of refs) {
      if (!ref) continue;
      if (typeof ref === "function") {
        ref(node);
      } else {
        (ref as React.MutableRefObject<T | null>).current = node;
      }
    }
  };
}

/** Checks whether a keyboard event is part of an active IME composition session (CJK input safety). */
export function isImeComposing(e: React.KeyboardEvent<unknown> | KeyboardEvent): boolean {
  const native = "nativeEvent" in e ? e.nativeEvent : e;
  return native.isComposing || e.keyCode === 229;
}

export interface ToneFloatingOptions {
  placement?: "top" | "bottom" | "left" | "right";
  align?: "start" | "center" | "end";
  offset?: number;
  matchWidth?: boolean;
  padding?: number;
}

function getOriginCalibration(
  floating: HTMLElement,
  originProbeRef: React.RefObject<HTMLElement | null> | null,
): {
  originLeft: number;
  originTop: number;
  bounds: { left: number; top: number; right: number; bottom: number };
} {
  let originLeft = 0;
  let originTop = 0;
  let bounds = {
    left: 0,
    top: 0,
    right: typeof window !== "undefined" ? window.innerWidth : 1024,
    bottom: typeof window !== "undefined" ? window.innerHeight : 768,
  };

  const originProbe =
    originProbeRef?.current ??
    floating
      .closest<HTMLElement>("[data-tone-portal-layer]")
      ?.querySelector<HTMLElement>("[data-tone-origin-probe]") ??
    null;

  if (originProbe) {
    const or = originProbe.getBoundingClientRect();
    originLeft = or.left;
    originTop = or.top;
    if (Math.abs(originLeft) > 0.5 || Math.abs(originTop) > 0.5) {
      const host = originProbe.closest<HTMLElement>("[data-tn-brand]") ?? originProbe.parentElement;
      if (host) {
        const hr = host.getBoundingClientRect();
        bounds = {
          left: Math.max(0, hr.left),
          top: Math.max(0, hr.top),
          right: Math.min(window.innerWidth, hr.right),
          bottom: Math.min(window.innerHeight, hr.bottom),
        };
      }
    }
  }

  return { originLeft, originTop, bounds };
}

function computeZeroDepFloatingCoords(
  refRect: DOMRect,
  floatRect: DOMRect,
  options: {
    placement: "top" | "bottom" | "left" | "right";
    align: "start" | "center" | "end";
    offset: number;
    padding: number;
    bounds: { left: number; top: number; right: number; bottom: number };
  },
): { x: number; y: number; side: "top" | "bottom" | "left" | "right" } {
  const { align, offset, padding, bounds } = options;
  let side = options.placement;
  const fw = floatRect.width || 220;
  const fh = floatRect.height || 120;

  if (side === "bottom" && refRect.bottom + offset + fh + padding > bounds.bottom) {
    if (refRect.top - offset - fh - padding >= bounds.top) side = "top";
  } else if (side === "top" && refRect.top - offset - fh - padding < bounds.top) {
    if (refRect.bottom + offset + fh + padding <= bounds.bottom) side = "bottom";
  } else if (side === "right" && refRect.right + offset + fw + padding > bounds.right) {
    if (refRect.left - offset - fw - padding >= bounds.left) side = "left";
  } else if (side === "left" && refRect.left - offset - fw - padding < bounds.left) {
    if (refRect.right + offset + fw + padding <= bounds.right) side = "right";
  }

  let x = refRect.left;
  let y = refRect.bottom + offset;

  if (side === "top" || side === "bottom") {
    y = side === "bottom" ? refRect.bottom + offset : refRect.top - offset - fh;
    if (align === "start") x = refRect.left;
    else if (align === "end") x = refRect.right - fw;
    else x = refRect.left + (refRect.width - fw) / 2;
  } else {
    x = side === "right" ? refRect.right + offset : refRect.left - offset - fw;
    if (align === "start") y = refRect.top;
    else if (align === "end") y = refRect.bottom - fh;
    else y = refRect.top + (refRect.height - fh) / 2;
  }

  const minX = bounds.left + padding;
  const maxX = Math.max(minX, bounds.right - fw - padding);
  const minY = bounds.top + padding;
  const maxY = Math.max(minY, bounds.bottom - fh - padding);

  return {
    x: Math.max(minX, Math.min(maxX, x)),
    y: Math.max(minY, Math.min(maxY, y)),
    side,
  };
}

/**
 * Zero-dependency viewport-safe floating positioning hook with automatic flip, shift clamping,
 * scroll/resize updates, and fixed-origin calibration.
 */
export function useFloatingPosition(
  triggerRef: React.RefObject<HTMLElement | null>,
  open: boolean,
  options?: ToneFloatingOptions,
): {
  floatingRef: React.RefObject<HTMLDivElement | null>;
  style: React.CSSProperties;
  actualPlacement: "top" | "bottom" | "left" | "right";
  ready: boolean;
  update: () => void;
} {
  const placement = options?.placement ?? "bottom";
  const align = options?.align ?? "start";
  const offset = options?.offset ?? 6;
  const matchWidth = options?.matchWidth ?? false;
  const padding = options?.padding ?? 8;

  const floatingRef = React.useRef<HTMLDivElement | null>(null);
  const originProbeRef = React.useContext(TonePortalOriginContext);
  const [pos, setPos] = React.useState<{
    left: number;
    top: number;
    width?: number;
    actualPlacement: "top" | "bottom" | "left" | "right";
    ready: boolean;
  }>({ left: 0, top: 0, actualPlacement: placement, ready: false });

  const update = React.useCallback(() => {
    const trigger = triggerRef.current;
    const floating = floatingRef.current;
    if (!trigger || !floating || typeof window === "undefined") return;

    const { originLeft, originTop, bounds } = getOriginCalibration(floating, originProbeRef);
    const refRect = trigger.getBoundingClientRect();
    const floatRect = floating.getBoundingClientRect();
    const { x, y, side } = computeZeroDepFloatingCoords(refRect, floatRect, {
      placement,
      align,
      offset,
      padding,
      bounds,
    });
    const nextLeft = Math.round((x - originLeft) * 10) / 10;
    const nextTop = Math.round((y - originTop) * 10) / 10;
    const nextWidth = matchWidth ? Math.round(refRect.width * 10) / 10 : undefined;

    setPos((prev) =>
      prev.ready &&
      prev.left === nextLeft &&
      prev.top === nextTop &&
      prev.width === nextWidth &&
      prev.actualPlacement === side
        ? prev
        : {
            left: nextLeft,
            top: nextTop,
            width: nextWidth,
            actualPlacement: side,
            ready: true,
          },
    );
  }, [triggerRef, originProbeRef, placement, align, offset, matchWidth, padding]);

  useIsomorphicLayoutEffect(() => {
    if (!open || typeof window === "undefined") return;
    update();
    const rafId = window.requestAnimationFrame(update);
    const onReflow = () => update();
    window.addEventListener("resize", onReflow, { passive: true });
    window.addEventListener("scroll", onReflow, true);
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(onReflow);
      if (triggerRef.current) ro.observe(triggerRef.current);
      if (floatingRef.current) ro.observe(floatingRef.current);
    }
    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener("resize", onReflow);
      window.removeEventListener("scroll", onReflow, true);
      ro?.disconnect();
    };
  }, [open, update, triggerRef]);

  const style: React.CSSProperties = {
    position: "fixed",
    left: pos.left,
    top: pos.top,
    minWidth: pos.width,
    visibility: pos.ready ? "visible" : "hidden",
  };

  return {
    floatingRef,
    style,
    actualPlacement: pos.actualPlacement,
    ready: pos.ready,
    update,
  };
}

export interface ToneVirtualElement {
  getBoundingClientRect: () => DOMRect;
  getClientRects?: () => DOMRectList | DOMRect[];
  contextElement?: Element;
}

/** Zero-dependency virtual-element positioning helper for carets and DOM text selections. */
export function useToneVirtualFloating(
  virtualElement: ToneVirtualElement | null,
  open: boolean,
  options?: ToneFloatingOptions,
): {
  floatingRef: React.RefObject<HTMLDivElement | null>;
  style: React.CSSProperties;
  actualPlacement: "top" | "bottom" | "left" | "right";
  ready: boolean;
  update: () => void;
} {
  const placement = options?.placement ?? "bottom";
  const align = options?.align ?? "start";
  const offset = options?.offset ?? 6;
  const padding = options?.padding ?? 8;

  const floatingRef = React.useRef<HTMLDivElement | null>(null);
  const originProbeRef = React.useContext(TonePortalOriginContext);
  const [pos, setPos] = React.useState<{
    left: number;
    top: number;
    actualPlacement: "top" | "bottom" | "left" | "right";
    ready: boolean;
  }>({ left: 0, top: 0, actualPlacement: placement, ready: false });

  const update = React.useCallback(() => {
    const floating = floatingRef.current;
    if (!virtualElement || !floating || typeof window === "undefined") return;

    const { originLeft, originTop, bounds } = getOriginCalibration(floating, originProbeRef);
    const refRect = virtualElement.getBoundingClientRect();
    const floatRect = floating.getBoundingClientRect();
    const { x, y, side } = computeZeroDepFloatingCoords(refRect, floatRect, {
      placement,
      align,
      offset,
      padding,
      bounds,
    });
    const nextLeft = Math.round((x - originLeft) * 10) / 10;
    const nextTop = Math.round((y - originTop) * 10) / 10;
    setPos((prev) =>
      prev.ready && prev.left === nextLeft && prev.top === nextTop && prev.actualPlacement === side
        ? prev
        : { left: nextLeft, top: nextTop, actualPlacement: side, ready: true },
    );
  }, [virtualElement, originProbeRef, placement, align, offset, padding]);

  useIsomorphicLayoutEffect(() => {
    if (!open || !virtualElement || typeof window === "undefined") return;
    update();
    const rafId = window.requestAnimationFrame(update);
    const onReflow = () => update();
    window.addEventListener("resize", onReflow, { passive: true });
    window.addEventListener("scroll", onReflow, true);
    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener("resize", onReflow);
      window.removeEventListener("scroll", onReflow, true);
    };
  }, [open, virtualElement, update]);

  return {
    floatingRef,
    style: {
      position: "fixed",
      left: pos.left,
      top: pos.top,
      visibility: pos.ready ? "visible" : "hidden",
    },
    actualPlacement: pos.actualPlacement,
    ready: pos.ready,
    update,
  };
}

export type ToneKeybindingsMap = Record<string, (event: KeyboardEvent) => void>;

export interface ToneHotkeyOptions {
  enabled?: boolean;
  ignoreEditable?: boolean;
  target?: Window | HTMLElement | null;
}

function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

function isMacLikePlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  return /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent);
}

function matchesKeyStroke(spec: string, event: KeyboardEvent): boolean {
  const parts = spec.split("+").map((p) => p.trim());
  const targetKey = parts.pop() ?? "";
  let needMeta = false;
  let needCtrl = false;
  let needAlt = false;
  let needShift = false;
  const isMac = isMacLikePlatform();

  for (const mod of parts) {
    const low = mod.toLowerCase();
    if (low === "$mod") {
      if (isMac) needMeta = true;
      else needCtrl = true;
    } else if (low === "meta" || low === "cmd" || low === "command") {
      needMeta = true;
    } else if (low === "control" || low === "ctrl") {
      needCtrl = true;
    } else if (low === "alt" || low === "option") {
      needAlt = true;
    } else if (low === "shift") {
      needShift = true;
    }
  }

  if (event.metaKey !== needMeta) return false;
  if (event.ctrlKey !== needCtrl) return false;
  if (event.altKey !== needAlt) return false;
  // Allow shift when matching punctuation like "?" or "!" without requiring explicit Shift+
  const isSingleShiftedChar = targetKey.length === 1 && !/[a-zA-Z0-9]/.test(targetKey);
  if (!isSingleShiftedChar && event.shiftKey !== needShift) return false;

  const evKey = event.key.toLowerCase();
  const normTarget = targetKey.toLowerCase();
  if (evKey === normTarget) return true;
  if (normTarget.startsWith("key") && event.code.toLowerCase() === normTarget) return true;
  if (targetKey.length === 1 && event.code.toLowerCase() === `key${normTarget}`) return true;
  return false;
}

/**
 * Zero-dependency cross-platform hotkey binding with IME-composition safety and `$mod` support.
 */
export function useToneHotkeys(bindings: ToneKeybindingsMap, options?: ToneHotkeyOptions): void {
  const enabled = options?.enabled ?? true;
  const ignoreEditable = options?.ignoreEditable ?? false;
  const target = options?.target;
  const bindingsRef = React.useRef(bindings);
  bindingsRef.current = bindings;

  React.useEffect(() => {
    if (!enabled || typeof window === "undefined") return;
    const host = target ?? window;
    const onKeyDown = (rawEvent: Event) => {
      const event = rawEvent as KeyboardEvent;
      if (event.isComposing || event.keyCode === 229) return;
      if (ignoreEditable && isEditableEventTarget(event.target)) return;
      for (const [spec, handler] of Object.entries(bindingsRef.current)) {
        if (matchesKeyStroke(spec, event)) {
          handler(event);
          break;
        }
      }
    };
    host.addEventListener("keydown", onKeyDown);
    return () => {
      host.removeEventListener("keydown", onKeyDown);
    };
  }, [enabled, ignoreEditable, target]);
}
