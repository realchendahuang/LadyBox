"use client";

import { AnimatePresence, motion } from "motion/react";
import * as React from "react";
import {
  resolveToneTransition,
  TONE_DURATIONS,
  TONE_EASE_DRAWER,
  TONE_EXIT_TRANSITION,
  TONE_PAGE_ENTER_TRANSITION,
  TONE_PAGE_EXIT_TRANSITION,
  TONE_PAGE_TRAVEL,
  TONE_REDUCED_TRANSITION,
  TONE_SPRING_GENTLE,
} from "../../motion";
import {
  useIsomorphicLayoutEffect,
  useReducedMotion,
  useToneInstantMotion,
  useToneMotionMode,
} from "./portal";
import { toneCn } from "./utils";

export type TonePageTransitionKind = "sibling" | "forward" | "back" | "fade" | "none";

export interface ToneViewTransitionHandle {
  finished?: Promise<void>;
  ready?: Promise<void>;
  updateCallbackDone?: Promise<void>;
}

type ViewTransitionDocument = Document & {
  startViewTransition?: (
    cb: (() => void | Promise<void>) | { update: () => void | Promise<void>; types?: string[] },
  ) => ToneViewTransitionHandle;
};

function splitToneNavSegments(p: string): string[] {
  return p
    .replace(/^\/(zh|en)(?=\/|$)/, "")
    .split("/")
    .filter(Boolean);
}

export function resolveToneNavDirection(
  fromPath: string,
  toPath: string,
): Exclude<TonePageTransitionKind, "fade" | "none"> {
  const fromSegs = splitToneNavSegments(fromPath);
  const toSegs = splitToneNavSegments(toPath);
  if (fromSegs.length === 0 || toSegs.length === 0) return "sibling";
  if (fromSegs[0] !== toSegs[0]) return "sibling";
  if (toSegs.length > fromSegs.length) return "forward";
  if (toSegs.length < fromSegs.length) return "back";
  return "sibling";
}

export function startToneViewTransition(
  update: () => void | Promise<void>,
  options?: {
    kind?: TonePageTransitionKind;
    types?: string[];
  },
): ToneViewTransitionHandle | null {
  const kind = options?.kind ?? "sibling";
  if (typeof document === "undefined" || kind === "none") {
    void update();
    return null;
  }

  const root = document.documentElement;
  const reduced =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const instant = root.getAttribute("data-tone-motion") === "instant";
  const doc = document as ViewTransitionDocument;

  if (reduced || instant || typeof doc.startViewTransition !== "function") {
    void update();
    return null;
  }

  root.dataset.toneNavDir = kind;
  const cleanup = () => {
    if (root.dataset.toneNavDir === kind) {
      delete root.dataset.toneNavDir;
    }
  };

  try {
    const types = options?.types ?? [kind];
    const vt = doc.startViewTransition({ update, types });
    vt?.finished?.then(cleanup, cleanup);
    return vt ?? null;
  } catch {
    try {
      const vt = doc.startViewTransition(update);
      vt?.finished?.then(cleanup, cleanup);
      return vt ?? null;
    } catch {
      cleanup();
      void update();
      return null;
    }
  }
}

export function useToneViewTransition() {
  const reduced = useReducedMotion();
  const [isSupported, setIsSupported] = React.useState(false);

  React.useEffect(() => {
    setIsSupported(
      typeof document !== "undefined" &&
        typeof (document as ViewTransitionDocument).startViewTransition === "function",
    );
  }, []);

  const start = React.useCallback(
    (
      update: () => void | Promise<void>,
      options?: { kind?: TonePageTransitionKind; types?: string[] },
    ) => {
      if (reduced) {
        void update();
        return null;
      }
      return startToneViewTransition(update, options);
    },
    [reduced],
  );

  return { start, isSupported, reduced };
}

export interface TonePageTransitionProps {
  /** Key identifying the active page/route segment (e.g. pathname or view id). */
  transitionKey: string | number;
  /** Spatial navigation relationship: `"sibling"` (default), `"forward"`, `"back"`, `"fade"`, or `"none"`. */
  kind?: TonePageTransitionKind;
  /** `"enter"` (default) animates newly mounted views without delaying unmounts; `"presence"` runs full exit + enter via AnimatePresence. */
  mode?: "enter" | "presence";
  /** Optional shared-element or page view-transition-name applied to the container. */
  viewTransitionName?: string;
  className?: string;
  children: React.ReactNode;
}

export function TonePageTransition({
  transitionKey,
  kind = "sibling",
  mode = "enter",
  viewTransitionName,
  className = "",
  children,
}: TonePageTransitionProps) {
  const reduced = useReducedMotion();
  const instant = useToneInstantMotion();
  const isFirstRender = React.useRef(true);

  React.useEffect(() => {
    isFirstRender.current = false;
  }, []);

  if (kind === "none" || instant) {
    return (
      <div
        className={toneCn("min-w-0", className)}
        style={viewTransitionName ? { viewTransitionName } : undefined}
      >
        {children}
      </div>
    );
  }

  const travelX =
    reduced || kind === "sibling" || kind === "fade"
      ? 0
      : kind === "forward"
        ? TONE_PAGE_TRAVEL
        : -TONE_PAGE_TRAVEL;

  const exitX =
    reduced || kind === "sibling" || kind === "fade"
      ? 0
      : kind === "forward"
        ? -Math.round(TONE_PAGE_TRAVEL * 0.45)
        : Math.round(TONE_PAGE_TRAVEL * 0.7);

  const enterTransition = reduced ? TONE_REDUCED_TRANSITION : TONE_PAGE_ENTER_TRANSITION;
  const exitTransition = reduced ? TONE_REDUCED_TRANSITION : TONE_PAGE_EXIT_TRANSITION;
  const style = viewTransitionName ? { viewTransitionName } : undefined;

  if (mode === "presence") {
    return (
      <AnimatePresence mode="wait" initial={false}>
        <motion.div
          key={transitionKey}
          initial={{ opacity: 0, x: travelX }}
          animate={{ opacity: 1, x: 0, transition: enterTransition }}
          exit={{ opacity: 0, x: exitX, transition: exitTransition }}
          className={toneCn("min-w-0", className)}
          style={style}
        >
          {children}
        </motion.div>
      </AnimatePresence>
    );
  }

  return (
    <motion.div
      key={transitionKey}
      initial={isFirstRender.current ? false : { opacity: 0, x: travelX }}
      animate={{ opacity: 1, x: 0 }}
      transition={enterTransition}
      className={toneCn("min-w-0", className)}
      style={style}
    >
      {children}
    </motion.div>
  );
}

export interface ToneTransitionPanelProps {
  activeKey: string | number;
  direction?: number;
  className?: string;
  style?: React.CSSProperties;
  children: React.ReactNode;
}

export function ToneTransitionPanel({
  activeKey,
  direction = 1,
  className = "",
  style,
  children,
}: ToneTransitionPanelProps) {
  const mode = useToneMotionMode();
  const reduced = mode !== "normal";
  const innerRef = React.useRef<HTMLDivElement | null>(null);
  const [height, setHeight] = React.useState<number | "auto">("auto");
  const [isAnimating, setIsAnimating] = React.useState(false);
  const prevKeyRef = React.useRef(activeKey);
  const lastHeightRef = React.useRef<number | null>(null);
  const heightAnimatingRef = React.useRef(false);
  const contentAnimatingRef = React.useRef(false);

  const settleIfDone = React.useCallback(() => {
    if (!heightAnimatingRef.current && !contentAnimatingRef.current) {
      setIsAnimating(false);
    }
  }, []);

  useIsomorphicLayoutEffect(() => {
    if (prevKeyRef.current !== activeKey) {
      prevKeyRef.current = activeKey;
      if (!reduced) {
        contentAnimatingRef.current = true;
        setIsAnimating(true);
      } else {
        heightAnimatingRef.current = false;
        contentAnimatingRef.current = false;
        setIsAnimating(false);
      }
    }
  }, [activeKey, reduced]);

  useIsomorphicLayoutEffect(() => {
    const el = innerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const h = entries[0]?.borderBoxSize?.[0]?.blockSize ?? el.getBoundingClientRect().height;
      if (h > 0) {
        const rounded = Math.round(h * 10) / 10;
        if (lastHeightRef.current !== null && lastHeightRef.current !== rounded && !reduced) {
          heightAnimatingRef.current = true;
          setIsAnimating(true);
        }
        lastHeightRef.current = rounded;
        setHeight(rounded);
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [activeKey, reduced]);

  const offset = direction >= 0 ? 20 : -20;
  const heightTransition = resolveToneTransition(
    { duration: TONE_DURATIONS.sheet, ease: TONE_EASE_DRAWER },
    mode,
  );
  const enterTransition = resolveToneTransition(TONE_SPRING_GENTLE, mode);
  const exitTransition = resolveToneTransition(TONE_EXIT_TRANSITION, mode);

  return (
    <div className={toneCn("relative", className)} style={style}>
      <motion.div
        animate={{ height: reduced ? "auto" : height }}
        transition={heightTransition}
        onAnimationComplete={() => {
          heightAnimatingRef.current = false;
          settleIfDone();
        }}
        className={toneCn("relative w-full", isAnimating ? "overflow-hidden" : "overflow-visible")}
      >
        <div ref={innerRef} className="flow-root">
          <AnimatePresence mode="popLayout" initial={false}>
            <motion.div
              key={activeKey}
              initial={
                mode === "instant" ? false : reduced ? { opacity: 0 } : { opacity: 0, x: offset }
              }
              animate={{ opacity: 1, x: 0 }}
              exit={
                reduced
                  ? { opacity: 0, transition: exitTransition }
                  : {
                      opacity: 0,
                      x: -offset * 0.65,
                      transition: exitTransition,
                    }
              }
              transition={enterTransition}
              onAnimationComplete={() => {
                contentAnimatingRef.current = false;
                settleIfDone();
              }}
            >
              {children}
            </motion.div>
          </AnimatePresence>
        </div>
      </motion.div>
    </div>
  );
}

export const PageTransition = TonePageTransition;
export const TransitionPanel = ToneTransitionPanel;
export type PageTransitionKind = TonePageTransitionKind;
export type PageTransitionProps = TonePageTransitionProps;
export type TransitionPanelProps = ToneTransitionPanelProps;
