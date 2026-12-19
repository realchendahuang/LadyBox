import { type AnimationPlaybackControlsWithThen, animate as animateElement } from "motion";
import {
  AnimatePresence,
  domMax,
  LayoutGroup,
  LazyMotion,
  MotionConfig,
  m,
  type Transition,
  type Variants,
} from "motion/react";
import {
  type CSSProperties,
  createContext,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useContext,
  useEffect,
  useSyncExternalStore,
} from "react";
import type { ReducedMotionPreference } from "./appearance-state";

export { AnimatePresence, LayoutGroup, m };

export type MotionEase = readonly [number, number, number, number];
export type ReducedMotionMode = "always" | "never" | "user";

/** Three-state motion mode separating calm OS reduced-motion (120ms opacity) from true 0ms instant mode. */
export type ToneMotionMode = "normal" | "reduced" | "instant";

/** Unified Tone UI v1.3 motion durations (seconds) — 1:1 parity with CSS `--tone-dur-*` ladder. */
export const TONE_DURATIONS = {
  instant: 0.075,
  pressIn: 0.09,
  micro: 0.11,
  control: 0.16,
  pressOut: 0.2,
  surface: 0.22,
  panel: 0.22,
  sheet: 0.24,
  spring: 0.24,
  roll: 0.24,
  pageExit: 0.12,
  pageEnter: 0.18,
} as const;

export const MOTION_EASE: MotionEase = [0.23, 1, 0.32, 1];
export const TONE_EASE_OUT: MotionEase = MOTION_EASE;
/** Accelerating exit curve (`cubic-bezier(0.32, 0, 0.67, 0)`) — exits leave briskly without lingering. */
export const TONE_EASE_EXIT: MotionEase = [0.32, 0, 0.67, 0];
/** Accelerating spatial exit curve (`cubic-bezier(0.4, 0, 1, 1)`) for sheets and sliding drawers. */
export const TONE_EASE_EXIT_SPATIAL: MotionEase = [0.4, 0, 1, 1];
export const TONE_EASE_DRAWER: MotionEase = [0.32, 0.72, 0, 1];
export const DH_EASE_OUT: MotionEase = MOTION_EASE;
export const DH_EASE_DRAWER: MotionEase = TONE_EASE_DRAWER;

/** Unified tactile press-scale ladder (`0.98` control / `0.95` icon / `0.99` card). */
export const TONE_PRESS = {
  control: 0.98,
  card: 0.99,
  icon: 0.95,
} as const;

/** Bounded choreography stagger constants (total wave capped at <= 160ms). */
export const TONE_STAGGER = {
  tight: 0.025,
  base: 0.04,
  maxTotal: 0.16,
} as const;

/** Computes a bounded stagger delay (seconds) so long lists never accumulate sluggish tails. */
export function toneStaggerDelay(
  index: number,
  step: number = TONE_STAGGER.base,
  maxTotal: number = TONE_STAGGER.maxTotal,
): number {
  if (index <= 0 || step <= 0 || maxTotal <= 0) return 0;
  return Math.round(Math.min(index * step, maxTotal) * 10000) / 10000;
}

/** Restrained 280ms horizontal error-shake tween (`TONE_EASE_OUT`, zero elastic wobble). */
export const TONE_ERROR_SHAKE: {
  x: number[];
  transition: Transition;
} = {
  x: [0, -5, 5, -3, 3, -1, 0],
  transition: {
    duration: 0.28,
    ease: TONE_EASE_OUT,
  },
};

export const SPRING_SNAPPY: Transition = { type: "spring", stiffness: 520, damping: 38, mass: 0.9 };
export const SPRING_PRESS: Transition = { type: "spring", stiffness: 620, damping: 30, mass: 0.6 };
export const SPRING_MODAL: Transition = { type: "spring", stiffness: 420, damping: 34, mass: 0.85 };

/** Snappy spring (k=520, c=38, m=0.9, zeta=0.878) — exact match for CSS `--tone-ease-spring-snappy`. */
export const TONE_SPRING_SNAPPY: Transition = {
  type: "spring",
  stiffness: 520,
  damping: 38,
  mass: 0.9,
};
/** Gentle settling spring (k=320, c=34, m=1, zeta=0.950) — exact match for CSS `--tone-ease-spring-soft`. */
export const TONE_SPRING_GENTLE: Transition = {
  type: "spring",
  stiffness: 320,
  damping: 34,
  mass: 1,
};
/** Micro-tactile detent spring (k=500, c=30, m=0.8, zeta=0.750, 2.8% overshoot) — exact match for CSS `--tone-ease-spring-tactile`. */
export const TONE_SPRING_TACTILE: Transition = {
  type: "spring",
  stiffness: 500,
  damping: 30,
  mass: 0.8,
};
/** Damped fluid spring (k=420, c=34, m=0.85, zeta=0.900) — exact match for CSS `--tone-ease-spring`. */
export const TONE_SPRING_FLUID: Transition = {
  type: "spring",
  stiffness: 420,
  damping: 34,
  mass: 0.85,
};
export const DH_SPRING_SNAPPY: Transition = TONE_SPRING_SNAPPY;
export const DH_SPRING_GENTLE: Transition = TONE_SPRING_GENTLE;
export const DH_SPRING_TACTILE: Transition = TONE_SPRING_TACTILE;

/** Standard enter transition (160ms = `--tone-dur-control`). */
export const TONE_ENTER_TRANSITION: Transition = {
  duration: TONE_DURATIONS.control,
  ease: TONE_EASE_OUT,
};
/** Standard exit transition (110ms = `--tone-dur-micro`; accelerating exit faster than enter). */
export const TONE_EXIT_TRANSITION: Transition = {
  duration: TONE_DURATIONS.micro,
  ease: TONE_EASE_EXIT,
};
/** Standard page enter transition (180ms = `--tone-dur-page-enter`). */
export const TONE_PAGE_ENTER_TRANSITION: Transition = {
  duration: TONE_DURATIONS.pageEnter,
  ease: TONE_EASE_OUT,
};
/** Standard page exit transition (120ms = `--tone-dur-page-exit`; accelerating exit). */
export const TONE_PAGE_EXIT_TRANSITION: Transition = {
  duration: TONE_DURATIONS.pageExit,
  ease: TONE_EASE_EXIT,
};
/** Architectural spatial travel distance (px) for hierarchical drill-in/back transitions. */
export const TONE_PAGE_TRAVEL = 14;
/** Calm opacity fallback under `prefers-reduced-motion: reduce` (120ms). */
export const TONE_REDUCED_TRANSITION: Transition = {
  duration: 0.12,
  ease: "easeOut",
};
/** Zero-latency instant cut under `data-tone-motion="instant"` (0ms). */
export const TONE_INSTANT_TRANSITION: Transition = {
  duration: 0,
};

/**
 * Resolves a Motion transition cleanly across Tone UI's three motion tiers:
 * - `"normal"` -> returns `normal`
 * - `"reduced"` (`prefers-reduced-motion: reduce`) -> returns `reducedOverride ?? TONE_REDUCED_TRANSITION` (120ms opacity)
 * - `"instant"` (`data-tone-motion="instant"`) -> returns `TONE_INSTANT_TRANSITION` (true 0ms)
 */
export function resolveToneTransition(
  normal: Transition,
  mode: ToneMotionMode,
  reducedOverride?: Transition,
): Transition {
  if (mode === "instant") return TONE_INSTANT_TRANSITION;
  if (mode === "reduced") return reducedOverride ?? TONE_REDUCED_TRANSITION;
  return normal;
}

export const DH_ENTER_TRANSITION: Transition = TONE_ENTER_TRANSITION;
export const DH_EXIT_TRANSITION: Transition = TONE_EXIT_TRANSITION;
export const TRANSITION_PAGE: Transition = TONE_PAGE_ENTER_TRANSITION;
export const TRANSITION_POPOVER: Transition = { duration: 0.14, ease: MOTION_EASE };
export const TRANSITION_DISCLOSURE: Transition = { duration: 0.2, ease: MOTION_EASE };

export function reducedMotionMode(appearance?: {
  reducedMotion?: ReducedMotionPreference;
}): ReducedMotionMode {
  if (appearance?.reducedMotion === "on") return "always";
  if (appearance?.reducedMotion === "off") return "never";
  return "user";
}

export function isReducedMotionActive(mode: ReducedMotionMode = "user"): boolean {
  if (mode === "always") return true;
  if (mode === "never") return false;
  if (typeof document !== "undefined") {
    if (document.documentElement.getAttribute("data-tone-motion") === "instant") return true;
    const attr = document.documentElement.dataset.reducedMotion;
    if (attr === "true") return true;
    if (attr === "false") return false;
  }
  return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function isWindowCurrentlyVisible(): boolean {
  if (typeof document === "undefined") return true;
  if (document.documentElement?.dataset.windowVisible === "false") return false;
  return document.visibilityState !== "hidden";
}

export interface AnimatePopoverOptions {
  y?: number;
  scale?: number;
  duration?: number;
}

export function animatePopover(
  node: HTMLElement | null | undefined,
  { y = -4, scale = 0.975, duration = 0.14 }: AnimatePopoverOptions = {},
): AnimationPlaybackControlsWithThen | null {
  if (!node || isReducedMotionActive("user") || !isWindowCurrentlyVisible()) return null;
  return animateElement(
    node,
    { opacity: [0, 1], y: [y, 0], scale: [scale, 1] },
    { duration, ease: MOTION_EASE },
  );
}

const MAX_TACTILE_PRESS_WIDTH = 260;

const PRESS_TARGET_SELECTOR = [
  "button:not(:disabled)",
  '[role="tab"]:not(:disabled)',
  ".appearance-mode-card:not(:disabled)",
  ".preset-chip:not(:disabled)",
].join(", ");

const PRESS_SKIP_SELECTOR = [
  "[data-no-press]",
  '[data-press-handled="true"]',
  ".tone-press",
  ".tone-pressable",
  ".tone-glass-interactive",
  ".tone-glass-btn",
  ".inline-select-trigger",
  ".settings-collapsible-trigger",
  ".theme-customize",
  '[role="menuitem"]',
  '[role="option"]',
  '[role="combobox"]',
  "[aria-expanded]",
  ".browser-tab [role='tab']",
  ".browser-tab.dragging *",
  ".sidebar-resizer",
  ".session-slide",
  ".session-slide *",
  "input",
  "select",
  "textarea",
  ".xterm",
  ".xterm *",
].join(", ");

function shouldSkipPress(candidate: HTMLElement): boolean {
  if (candidate.matches(PRESS_SKIP_SELECTOR)) return true;
  if (candidate.closest("[data-no-press]")) return true;
  if (candidate.dataset.tactile === "true") return false;
  if (candidate.classList.contains("w-full")) return true;
  const width = candidate.getBoundingClientRect?.().width ?? 0;
  if (width > MAX_TACTILE_PRESS_WIDTH) return true;
  return false;
}

function clearPressedTransform(element: HTMLElement, previousTransform: string): void {
  if (!element?.isConnected) return;
  if (previousTransform) element.style.transform = previousTransform;
  else element.style.removeProperty("transform");
}

const ReducedMotionContext = createContext<ReducedMotionMode>("user");

function subscribeSystemReducedMotion(onStoreChange: () => void): () => void {
  if (typeof matchMedia !== "function") return () => {};
  const query = matchMedia("(prefers-reduced-motion: reduce)");
  const handler = () => onStoreChange();
  if (typeof query.addEventListener === "function") {
    query.addEventListener("change", handler);
    return () => query.removeEventListener("change", handler);
  }
  if (typeof query.addListener === "function") {
    query.addListener(handler);
    return () => query.removeListener(handler);
  }
  return () => {};
}

function getSystemReducedMotionSnapshot(): boolean {
  return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function useSystemReducedMotion(): boolean {
  return useSyncExternalStore(
    subscribeSystemReducedMotion,
    getSystemReducedMotionSnapshot,
    () => false,
  );
}

export function useReducedMotionActive(mode?: ReducedMotionMode): boolean {
  const contextMode = useContext(ReducedMotionContext);
  const osReduced = useSystemReducedMotion();
  const effectiveMode: ReducedMotionMode =
    mode === "always" || mode === "never" ? mode : contextMode;
  if (effectiveMode === "always") return true;
  if (effectiveMode === "never") return false;
  if (
    typeof document !== "undefined" &&
    document.documentElement.getAttribute("data-tone-motion") === "instant"
  ) {
    return true;
  }
  return osReduced;
}

/**
 * Zero-rerender pointer specular glint handler for Tone v1.3 pure CSS overlay glass controls.
 * Writes `--tone-glint-x`, `--tone-glint-y`, `--tone-glint-o` directly on fine mouse pointers.
 */
export function useGlassGlint(enabled = true) {
  const reduced = useReducedMotionActive();
  const active = enabled && !reduced;

  const onPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (!active || event.pointerType !== "mouse" || !isWindowCurrentlyVisible()) return;
      const el = event.currentTarget;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const x = `${Math.round(((event.clientX - rect.left) / rect.width) * 1000) / 10}%`;
      const y = `${Math.round(((event.clientY - rect.top) / rect.height) * 1000) / 10}%`;
      el.style.setProperty("--tone-glint-x", x);
      el.style.setProperty("--tone-glint-y", y);
      el.style.setProperty("--tone-glint-o", "1");
    },
    [active],
  );

  const onPointerLeave = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    event.currentTarget.style.setProperty("--tone-glint-o", "0");
  }, []);

  return { onPointerMove, onPointerLeave };
}

export interface MotionRootProps {
  reducedMotion?: ReducedMotionMode;
  children: ReactNode;
}

export function MotionRoot({ reducedMotion = "user", children }: MotionRootProps) {
  useEffect(() => {
    if (typeof document === "undefined") return undefined;
    const activeControls = new WeakMap<HTMLElement, AnimationPlaybackControlsWithThen>();
    const baseTransforms = new WeakMap<HTMLElement, string>();

    const restoreBaseTransform = (element: HTMLElement) => {
      const original = baseTransforms.get(element) ?? "";
      baseTransforms.delete(element);
      clearPressedTransform(element, original);
    };

    const release = (element: HTMLElement) => {
      const running = activeControls.get(element);
      running?.stop?.();
      activeControls.delete(element);
      if (!element?.isConnected) {
        baseTransforms.delete(element);
        return;
      }
      if (isReducedMotionActive(reducedMotion)) {
        restoreBaseTransform(element);
        return;
      }
      const settle = animateElement(
        element,
        { scale: 1 },
        { type: "spring", stiffness: 620, damping: 30, mass: 0.6 },
      );
      activeControls.set(element, settle);
      settle.finished
        .then(() => {
          if (activeControls.get(element) === settle) {
            activeControls.delete(element);
            restoreBaseTransform(element);
          }
        })
        .catch(() => {});
    };

    const onPointerDown = (event: PointerEvent) => {
      if (event.button !== 0 && event.pointerType !== "touch") return;
      if (isReducedMotionActive(reducedMotion) || !isWindowCurrentlyVisible()) return;
      const origin = event.target instanceof Element ? event.target : null;
      const candidate = origin?.closest(PRESS_TARGET_SELECTOR);
      if (!(candidate instanceof HTMLElement) || shouldSkipPress(candidate)) return;

      if (!baseTransforms.has(candidate)) {
        baseTransforms.set(candidate, candidate.style.transform || "");
      }
      const running = activeControls.get(candidate);
      running?.stop?.();

      const pressAnim = animateElement(
        candidate,
        { scale: TONE_PRESS.control },
        { duration: TONE_DURATIONS.pressIn, ease: MOTION_EASE },
      );
      activeControls.set(candidate, pressAnim);

      const isGlassInteractive = candidate.classList.contains("tone-glass-interactive");
      if (isGlassInteractive) {
        const rect = candidate.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          const px = `${Math.round(((event.clientX - rect.left) / rect.width) * 1000) / 10}%`;
          const py = `${Math.round(((event.clientY - rect.top) / rect.height) * 1000) / 10}%`;
          candidate.style.setProperty("--tone-press-x", px);
          candidate.style.setProperty("--tone-press-y", py);
          candidate.style.setProperty("--tone-press-o", "1");
          candidate.style.setProperty("--tone-glint-x", px);
          candidate.style.setProperty("--tone-glint-y", py);
          candidate.style.setProperty("--tone-glint-o", "1");
        }
      }

      let released = false;
      const finish = () => {
        if (released) return;
        released = true;
        window.removeEventListener("pointerup", finish, true);
        window.removeEventListener("pointercancel", finish, true);
        candidate.removeEventListener("pointerleave", finish);
        candidate.removeEventListener("blur", finish);
        if (isGlassInteractive) {
          candidate.style.setProperty("--tone-press-o", "0");
          candidate.style.setProperty("--tone-glint-o", "0");
        }
        release(candidate);
      };

      window.addEventListener("pointerup", finish, true);
      window.addEventListener("pointercancel", finish, true);
      candidate.addEventListener("pointerleave", finish, { once: true });
      candidate.addEventListener("blur", finish, { once: true });
    };

    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [reducedMotion]);

  return (
    <ReducedMotionContext.Provider value={reducedMotion}>
      <LazyMotion features={domMax}>
        <MotionConfig reducedMotion={reducedMotion} transition={TRANSITION_PAGE}>
          {children}
        </MotionConfig>
      </LazyMotion>
    </ReducedMotionContext.Provider>
  );
}

/** Canonical Tone UI alias for `MotionRoot`. */
export const ToneMotionRoot = MotionRoot;

const slideVariants: Variants = {
  initial: (direction: number) => ({
    opacity: 0.72,
    x: direction === 0 ? 0 : direction > 0 ? 10 : -10,
    y: direction === 0 ? 4 : 0,
  }),
  animate: {
    opacity: 1,
    x: 0,
    y: 0,
    transition: { duration: 0.14, ease: MOTION_EASE },
  },
};

const riseVariants: Variants = {
  initial: { opacity: 0.76, y: 4 },
  animate: {
    opacity: 1,
    y: 0,
    transition: { duration: 0.14, ease: MOTION_EASE },
  },
};

export interface AnimatedViewProps {
  viewKey: string | number;
  direction?: number;
  variant?: "rise" | "slide";
  className?: string;
  style?: CSSProperties;
  children: ReactNode;
}

export function AnimatedView({
  viewKey,
  direction = 0,
  variant = "rise",
  className,
  style,
  children,
}: AnimatedViewProps) {
  const reduced = useReducedMotionActive();
  const variants = variant === "slide" ? slideVariants : riseVariants;
  if (reduced) {
    return (
      <div key={viewKey} className={className} style={style}>
        {children}
      </div>
    );
  }
  return (
    <m.div
      key={viewKey}
      custom={direction}
      variants={variants}
      initial="initial"
      animate="animate"
      className={className}
      style={style}
    >
      {children}
    </m.div>
  );
}

export interface AnimatedDisclosureProps {
  open: boolean;
  className?: string;
  style?: CSSProperties;
  children: ReactNode;
  transition?: Transition;
}

export function AnimatedDisclosure({
  open,
  className,
  style,
  children,
  transition = TRANSITION_DISCLOSURE,
}: AnimatedDisclosureProps) {
  const reduced = useReducedMotionActive();
  if (reduced) {
    if (!open) return null;
    return (
      <div className={className} style={style}>
        {children}
      </div>
    );
  }
  return (
    <AnimatePresence initial={false}>
      {open && (
        <m.div
          initial={{ height: 0, opacity: 0, overflow: "hidden" }}
          animate={{
            height: "auto",
            opacity: 1,
            transitionEnd: { overflow: "visible" },
            transition,
          }}
          exit={{
            height: 0,
            opacity: 0,
            overflow: "hidden",
            transition: { duration: TONE_DURATIONS.micro, ease: TONE_EASE_EXIT },
          }}
          className={className}
          style={style}
        >
          {children}
        </m.div>
      )}
    </AnimatePresence>
  );
}

export interface AnimatedPillProps {
  layoutId: string;
  className?: string;
  transition?: Transition;
}

export function AnimatedPill({
  layoutId,
  className = "motion-pill",
  transition = TONE_SPRING_SNAPPY,
}: AnimatedPillProps) {
  const reduced = useReducedMotionActive();
  const base =
    "pointer-events-none absolute inset-0 -z-10 rounded-[inherit] transition-opacity duration-100 " +
    (className.includes("motion-pill--subtle")
      ? "bg-[var(--tone-bg-selected)]"
      : className.includes("motion-pill--primary")
        ? "bg-[var(--tone-primary)] shadow-[var(--tone-shadow-xs)]"
        : "tone-glass-pill-active");
  if (reduced || !isWindowCurrentlyVisible()) {
    return (
      <span data-pill-id={layoutId} className={`${base} ${className}`.trim()} aria-hidden="true" />
    );
  }
  return (
    <m.span
      layoutId={layoutId}
      transition={transition}
      data-pill-id={layoutId}
      className={`${base} ${className}`.trim()}
      aria-hidden="true"
    />
  );
}
