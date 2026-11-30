import { type AnimationPlaybackControlsWithThen, animate as animateElement } from "motion";
import {
  AnimatePresence,
  domAnimation,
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
  useContext,
  useEffect,
  useSyncExternalStore,
} from "react";
import type { ReducedMotionPreference } from "./appearance-state";

export { AnimatePresence, LayoutGroup, m };

export type MotionEase = readonly [number, number, number, number];
export type ReducedMotionMode = "always" | "never" | "user";

export const MOTION_EASE: MotionEase = [0.22, 1, 0.36, 1];
export const SPRING_SNAPPY: Transition = { type: "spring", stiffness: 520, damping: 36, mass: 0.7 };
export const SPRING_PRESS: Transition = { type: "spring", stiffness: 620, damping: 30, mass: 0.6 };
export const SPRING_MODAL: Transition = { type: "spring", stiffness: 460, damping: 34, mass: 0.75 };
export const TRANSITION_PAGE: Transition = { duration: 0.2, ease: MOTION_EASE };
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

export interface AnimatePopoverOptions {
  y?: number;
  scale?: number;
  duration?: number;
}

export function animatePopover(
  node: HTMLElement | null | undefined,
  { y = -4, scale = 0.975, duration = 0.14 }: AnimatePopoverOptions = {},
): AnimationPlaybackControlsWithThen | null {
  if (!node || isReducedMotionActive("user")) return null;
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
  ".claude-spring-press",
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
      if (isReducedMotionActive(reducedMotion)) return;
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

      let released = false;
      const finish = () => {
        if (released) return;
        released = true;
        window.removeEventListener("pointerup", finish, true);
        window.removeEventListener("pointercancel", finish, true);
        candidate.removeEventListener("pointerleave", finish);
        candidate.removeEventListener("blur", finish);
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
      <LazyMotion features={domAnimation}>
        <MotionConfig reducedMotion={reducedMotion} transition={TRANSITION_PAGE}>
          {children}
        </MotionConfig>
      </LazyMotion>
    </ReducedMotionContext.Provider>
  );
}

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

export function AnimatedPill({ layoutId, className = "motion-pill" }: AnimatedPillProps) {
  const base =
    "pointer-events-none absolute inset-0 -z-10 rounded-[inherit] transition-colors duration-150 ease-out " +
    (className.includes("motion-pill--elevated")
      ? "bg-[var(--claude-bg-elevated)] shadow-xs ring-1 ring-inset ring-ds-card-border/75"
      : className.includes("motion-pill--tab")
        ? "bg-paper shadow-[var(--shadow-xs),inset_0_0_0_1px_var(--ds-card-border,var(--line))]"
        : className.includes("motion-pill--surface")
          ? "bg-paper shadow-xs"
          : "bg-selected");
  return (
    <span data-pill-id={layoutId} className={`${base} ${className}`.trim()} aria-hidden="true" />
  );
}
