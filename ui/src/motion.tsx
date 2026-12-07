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

/** Unified Tone UI motion durations (seconds) — 1:1 parity with CSS `--tone-dur-*` ladder. */
export const TONE_DURATIONS = {
  instant: 0.075,
  micro: 0.11,
  control: 0.16,
  surface: 0.22,
  sheet: 0.3,
  spring: 0.36,
  roll: 0.44,
} as const;

export const MOTION_EASE: MotionEase = [0.23, 1, 0.32, 1];
export const TONE_EASE_OUT: MotionEase = MOTION_EASE;
export const TONE_EASE_DRAWER: MotionEase = [0.32, 0.72, 0, 1];
export const DH_EASE_OUT: MotionEase = MOTION_EASE;
export const DH_EASE_DRAWER: MotionEase = TONE_EASE_DRAWER;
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
/** Micro-tactile detent spring (k=500, c=30, m=0.8, zeta=0.750) — exact match for CSS `--tone-ease-spring-tactile`. */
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
/** Standard exit transition (110ms = `--tone-dur-micro`; exit faster than enter). */
export const TONE_EXIT_TRANSITION: Transition = {
  duration: TONE_DURATIONS.micro,
  ease: TONE_EASE_OUT,
};
/** Calm opacity fallback under `prefers-reduced-motion: reduce` (120ms). */
export const TONE_REDUCED_TRANSITION: Transition = {
  duration: 0.12,
  ease: "easeOut",
};
export const DH_ENTER_TRANSITION: Transition = TONE_ENTER_TRANSITION;
export const DH_EXIT_TRANSITION: Transition = TONE_EXIT_TRANSITION;
export const TRANSITION_PAGE: Transition = { duration: 0.18, ease: MOTION_EASE };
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
  ".dh-press",
  ".dh-pressable",
  ".dh-glass-interactive",
  ".dh-glass-btn",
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
  // Avoid rubbery collapse on full-width list rows, headers, and wide banner buttons.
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
  return osReduced;
}

/**
 * Zero-rerender pointer specular glint handler for Liquid Glass interactive controls.
 * Writes `--dh-glint-x`, `--dh-glint-y`, `--dh-glint-o` directly on fine mouse pointers.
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
      el.style.setProperty("--dh-glint-x", x);
      el.style.setProperty("--dh-glint-y", y);
      el.style.setProperty("--dh-glint-o", "1");
    },
    [active],
  );

  const onPointerLeave = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    event.currentTarget.style.setProperty("--tone-glint-o", "0");
    event.currentTarget.style.setProperty("--dh-glint-o", "0");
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

      // Preserve the pre-animation inline transform only once across rapid repeated clicks.
      if (!baseTransforms.has(candidate)) {
        baseTransforms.set(candidate, candidate.style.transform || "");
      }
      const running = activeControls.get(candidate);
      running?.stop?.();

      const pressAnim = animateElement(
        candidate,
        { scale: 0.972 },
        { duration: 0.08, ease: MOTION_EASE },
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
            transition: { duration: 0.15, ease: MOTION_EASE },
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
    "pointer-events-none absolute inset-0 -z-10 rounded-[inherit] transition-opacity duration-100 [[data-tone-lens-moving='true']_&]:opacity-0 " +
    (className.includes("motion-pill--subtle")
      ? "bg-[var(--tone-bg-selected)]"
      : className.includes("motion-pill--primary")
        ? "bg-[var(--tone-primary)] shadow-[var(--tone-shadow-xs)]"
        : className.includes("motion-pill--glass")
          ? "tone-glass-pill-active dh-glass-pill-active"
          : "tone-glass-pill-active");
  if (reduced || !isWindowCurrentlyVisible()) {
    return (
      <span
        data-pill-id={layoutId}
        data-tone-glass-highlight=""
        className={`${base} ${className}`.trim()}
        aria-hidden="true"
      />
    );
  }
  return (
    <m.span
      layoutId={layoutId}
      transition={transition}
      data-pill-id={layoutId}
      data-tone-glass-highlight=""
      className={`${base} ${className}`.trim()}
      aria-hidden="true"
    />
  );
}
