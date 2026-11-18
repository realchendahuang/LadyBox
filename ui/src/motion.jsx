import React, { useEffect } from "react";
import { animate as animateElement } from "motion";
import {
  AnimatePresence,
  LazyMotion,
  LayoutGroup,
  MotionConfig,
  domMax,
  m,
} from "motion/react";

export { AnimatePresence, LayoutGroup, m };

export const MOTION_EASE = [0.22, 1, 0.36, 1];
export const SPRING_SNAPPY = { type: "spring", stiffness: 520, damping: 36, mass: 0.7 };
export const SPRING_PRESS = { type: "spring", stiffness: 620, damping: 30, mass: 0.6 };
export const SPRING_MODAL = { type: "spring", stiffness: 460, damping: 34, mass: 0.75 };
export const TRANSITION_PAGE = { duration: 0.2, ease: MOTION_EASE };
export const TRANSITION_POPOVER = { duration: 0.14, ease: MOTION_EASE };
export const TRANSITION_DISCLOSURE = { duration: 0.2, ease: MOTION_EASE };

export function reducedMotionMode(appearance) {
  if (appearance?.reducedMotion === "on") return "always";
  if (appearance?.reducedMotion === "off") return "never";
  return "user";
}

export function isReducedMotionActive(mode = "user") {
  if (mode === "always") return true;
  if (mode === "never") return false;
  if (typeof document !== "undefined") {
    const attr = document.documentElement.dataset.reducedMotion;
    if (attr === "true") return true;
    if (attr === "false") return false;
  }
  return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function animatePopover(node, { y = -4, scale = 0.975, duration = 0.14 } = {}) {
  if (!node || isReducedMotionActive("user")) return null;
  return animateElement(
    node,
    { opacity: [0, 1], y: [y, 0], scale: [scale, 1] },
    { duration, ease: MOTION_EASE },
  );
}

const PRESS_TARGET_SELECTOR = [
  "button:not(:disabled)",
  '[role="tab"]:not(:disabled)',
  '[role="menuitem"]:not(:disabled)',
  ".appearance-mode-card:not(:disabled)",
  ".preset-chip:not(:disabled)",
].join(", ");

const PRESS_SKIP_SELECTOR = [
  "[data-no-press]",
  '[data-press-handled="true"]',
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

function clearPressedTransform(element, previousTransform) {
  if (!element?.isConnected) return;
  if (previousTransform) element.style.transform = previousTransform;
  else element.style.removeProperty("transform");
}

export function MotionRoot({ reducedMotion = "user", children }) {
  useEffect(() => {
    if (typeof document === "undefined") return undefined;
    const activeControls = new WeakMap();

    const release = (element, previousTransform) => {
      const running = activeControls.get(element);
      running?.stop?.();
      activeControls.delete(element);
      if (!element?.isConnected) return;
      if (isReducedMotionActive(reducedMotion)) {
        clearPressedTransform(element, previousTransform);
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
            clearPressedTransform(element, previousTransform);
          }
        })
        .catch(() => {});
    };

    const onPointerDown = (event) => {
      if (event.button !== 0 && event.pointerType !== "touch") return;
      if (isReducedMotionActive(reducedMotion)) return;
      const origin = event.target instanceof Element ? event.target : null;
      const target = origin?.closest(PRESS_TARGET_SELECTOR);
      if (!target || target.matches(PRESS_SKIP_SELECTOR)) return;
      if (target.closest("[data-no-press]")) return;

      const previousTransform = target.style.transform || "";
      const running = activeControls.get(target);
      running?.stop?.();

      const pressAnim = animateElement(
        target,
        { scale: 0.968 },
        { duration: 0.085, ease: MOTION_EASE },
      );
      activeControls.set(target, pressAnim);

      let released = false;
      const finish = () => {
        if (released) return;
        released = true;
        window.removeEventListener("pointerup", finish, true);
        window.removeEventListener("pointercancel", finish, true);
        target.removeEventListener("pointerleave", finish);
        target.removeEventListener("blur", finish);
        release(target, previousTransform);
      };

      window.addEventListener("pointerup", finish, true);
      window.addEventListener("pointercancel", finish, true);
      target.addEventListener("pointerleave", finish, { once: true });
      target.addEventListener("blur", finish, { once: true });
    };

    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [reducedMotion]);

  return (
    <LazyMotion features={domMax}>
      <MotionConfig reducedMotion={reducedMotion} transition={TRANSITION_PAGE}>
        {children}
      </MotionConfig>
    </LazyMotion>
  );
}

const slideVariants = {
  initial: (direction) => ({
    opacity: 0,
    x: direction === 0 ? 0 : direction > 0 ? 16 : -16,
    y: direction === 0 ? 8 : 0,
  }),
  animate: {
    opacity: 1,
    x: 0,
    y: 0,
    transition: TRANSITION_PAGE,
  },
  exit: (direction) => ({
    opacity: 0,
    x: direction === 0 ? 0 : direction > 0 ? -12 : 12,
    y: direction === 0 ? -5 : 0,
    transition: { duration: 0.13, ease: MOTION_EASE },
  }),
};

const riseVariants = {
  initial: { opacity: 0, y: 8 },
  animate: {
    opacity: 1,
    y: 0,
    transition: TRANSITION_PAGE,
  },
  exit: {
    opacity: 0,
    y: -4,
    transition: { duration: 0.12, ease: MOTION_EASE },
  },
};

export function AnimatedView({
  viewKey,
  direction = 0,
  variant = "rise",
  className,
  style,
  children,
}) {
  const variants = variant === "slide" ? slideVariants : riseVariants;
  return (
    <AnimatePresence mode="wait" initial={false} custom={direction}>
      <m.div
        key={viewKey}
        custom={direction}
        variants={variants}
        initial="initial"
        animate="animate"
        exit="exit"
        className={className}
        style={style}
      >
        {children}
      </m.div>
    </AnimatePresence>
  );
}

export function AnimatedDisclosure({
  open,
  className,
  style,
  children,
  transition = TRANSITION_DISCLOSURE,
}) {
  return (
    <AnimatePresence initial={false}>
      {open && (
        <m.div
          initial={{ opacity: 0, y: -6 }}
          animate={{ opacity: 1, y: 0, transition }}
          exit={{ height: 0, opacity: 0, overflow: "hidden", transition: { duration: 0.14, ease: MOTION_EASE } }}
          className={className}
          style={style}
        >
          {children}
        </m.div>
      )}
    </AnimatePresence>
  );
}

export function AnimatedPill({
  layoutId,
  className = "motion-pill",
  transition = SPRING_SNAPPY,
}) {
  return (
    <m.span
      layoutId={layoutId}
      className={className}
      transition={transition}
      aria-hidden="true"
    />
  );
}
