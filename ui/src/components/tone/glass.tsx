"use client";

import * as React from "react";
import {
  isReducedMotionActive,
  TONE_SPRING_FLUID,
  TONE_SPRING_GENTLE,
  TONE_SPRING_SNAPPY,
} from "../../motion";
import { toneCn } from "./utils";

/* ==========================================================================
 * Tone UI v12.0 · Pure CSS Refined Glass & Tactile Surface Primitives
 *
 * - Pure CSS compositor architecture: zero WebGL2, zero DOM snapshots, zero canvas overhead.
 * - Uses native browser compositor `backdrop-filter` + calibrated dual-layer 1px
 *   specular inner highlights + light/dark adaptive tinting + solid fallback on
 *   `[data-tone-surface="solid"]`, `prefers-reduced-transparency`, and `forced-colors`.
 * ========================================================================== */

export type ToneGlassGlintMode = "press" | "hover" | "both";

function isGlassMotionReduced(): boolean {
  if (
    typeof document !== "undefined" &&
    document.documentElement.getAttribute("data-tone-motion") === "instant"
  ) {
    return true;
  }
  return isReducedMotionActive("user");
}

/**
 * Zero-rerender CSS custom property press-glint handler for tactile surfaces.
 * Caches element bounds on pointer enter/down and coalesces pointermove writes via rAF.
 */
export function useToneGlassGlint(enabled = true, options: { mode?: ToneGlassGlintMode } = {}) {
  const mode = options.mode ?? "press";
  const allowHover = mode === "hover" || mode === "both";
  const allowPress = mode === "press" || mode === "both";

  const rectRef = React.useRef<DOMRect | null>(null);
  const rafRef = React.useRef<number | null>(null);
  const pendingMoveRef = React.useRef<{ el: HTMLElement; clientX: number; clientY: number } | null>(
    null,
  );

  const cancelPendingMove = React.useCallback(() => {
    if (rafRef.current !== null && typeof window !== "undefined") {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    pendingMoveRef.current = null;
  }, []);

  React.useEffect(() => cancelPendingMove, [cancelPendingMove]);

  const applyPoint = React.useCallback(
    (el: HTMLElement, clientX: number, clientY: number, forceMeasure = false) => {
      const rect = !forceMeasure && rectRef.current ? rectRef.current : el.getBoundingClientRect();
      rectRef.current = rect;
      if (rect.width <= 0 || rect.height <= 0) return;
      const x = Math.round(((clientX - rect.left) / rect.width) * 1000) / 10;
      const y = Math.round(((clientY - rect.top) / rect.height) * 1000) / 10;
      el.style.setProperty("--tone-glint-x", `${x}%`);
      el.style.setProperty("--tone-glint-y", `${y}%`);
    },
    [],
  );

  const onPointerEnter = React.useCallback(
    (e: React.PointerEvent<HTMLElement>) => {
      if (!enabled || !allowHover || e.pointerType !== "mouse" || isGlassMotionReduced()) return;
      rectRef.current = e.currentTarget.getBoundingClientRect();
    },
    [enabled, allowHover],
  );

  const onPointerMove = React.useCallback(
    (e: React.PointerEvent<HTMLElement>) => {
      if (!enabled || !allowHover || e.pointerType !== "mouse" || isGlassMotionReduced()) return;
      pendingMoveRef.current = { el: e.currentTarget, clientX: e.clientX, clientY: e.clientY };
      if (rafRef.current !== null || typeof window === "undefined") return;
      rafRef.current = window.requestAnimationFrame(() => {
        rafRef.current = null;
        const pending = pendingMoveRef.current;
        pendingMoveRef.current = null;
        if (!pending) return;
        applyPoint(pending.el, pending.clientX, pending.clientY, false);
        pending.el.style.setProperty("--tone-glint-o", "0.55");
      });
    },
    [enabled, allowHover, applyPoint],
  );

  const onPointerDown = React.useCallback(
    (e: React.PointerEvent<HTMLElement>) => {
      if (!enabled || !allowPress || e.button !== 0 || isGlassMotionReduced()) return;
      cancelPendingMove();
      const el = e.currentTarget;
      applyPoint(el, e.clientX, e.clientY, true);
      el.dataset.toneGlassPress = "true";
      el.style.setProperty("--tone-glint-o", "1");
    },
    [enabled, allowPress, applyPoint, cancelPendingMove],
  );

  const releasePress = React.useCallback(
    (el: HTMLElement) => {
      delete el.dataset.toneGlassPress;
      el.style.setProperty("--tone-glint-o", allowHover ? "0.55" : "0");
    },
    [allowHover],
  );

  const onPointerUp = React.useCallback(
    (e: React.PointerEvent<HTMLElement>) => releasePress(e.currentTarget),
    [releasePress],
  );

  const onPointerCancel = React.useCallback(
    (e: React.PointerEvent<HTMLElement>) => {
      cancelPendingMove();
      rectRef.current = null;
      releasePress(e.currentTarget);
    },
    [cancelPendingMove, releasePress],
  );

  const onPointerLeave = React.useCallback(
    (e: React.PointerEvent<HTMLElement>) => {
      cancelPendingMove();
      rectRef.current = null;
      delete e.currentTarget.dataset.toneGlassPress;
      e.currentTarget.style.setProperty("--tone-glint-o", "0");
    },
    [cancelPendingMove],
  );

  const onKeyDown = React.useCallback(
    (e: React.KeyboardEvent<HTMLElement>) => {
      if (!enabled || !allowPress || e.repeat || isGlassMotionReduced()) return;
      if (e.key !== " " && e.key !== "Enter") return;
      const el = e.currentTarget;
      el.style.setProperty("--tone-glint-x", "50%");
      el.style.setProperty("--tone-glint-y", "50%");
      el.dataset.toneGlassPress = "true";
      el.style.setProperty("--tone-glint-o", "1");
    },
    [enabled, allowPress],
  );

  const onKeyUp = React.useCallback(
    (e: React.KeyboardEvent<HTMLElement>) => {
      if (e.key !== " " && e.key !== "Enter") return;
      releasePress(e.currentTarget);
    },
    [releasePress],
  );

  const onBlur = React.useCallback((e: React.FocusEvent<HTMLElement>) => {
    delete e.currentTarget.dataset.toneGlassPress;
    e.currentTarget.style.setProperty("--tone-glint-o", "0");
  }, []);

  return {
    onPointerEnter,
    onPointerMove,
    onPointerDown,
    onPointerUp,
    onPointerCancel,
    onPointerLeave,
    onKeyDown,
    onKeyUp,
    onBlur,
  };
}

/**
 * Tracks whether the current subtree sits inside an elevated translucent overlay
 * (`ToneDialog`, `ToneSheet`, `TonePopover`, `ToneGlass` floating) so child controls
 * adapt their surface contrast cleanly.
 */
export const ToneGlassSurfaceContext = React.createContext<boolean>(false);

export type ToneGlassTier = "substrate" | "vessel" | "lens" | "floating";
export type ToneGlassSurfaceLevel = ToneGlassTier | "none";

export const ToneGlassTierContext = React.createContext<ToneGlassSurfaceLevel>("none");

export interface ToneGlassContextState {
  tier: ToneGlassSurfaceLevel;
  insideGlass: boolean;
  isInsideContainer: boolean;
  isInsideFloating: boolean;
  isInsideLens: boolean;
}

export function useToneGlassContext(): ToneGlassContextState {
  const legacyFloating = React.useContext(ToneGlassSurfaceContext);
  const tier = React.useContext(ToneGlassTierContext);
  const resolvedTier: ToneGlassSurfaceLevel =
    tier !== "none" ? tier : legacyFloating ? "floating" : "none";
  return {
    tier: resolvedTier,
    insideGlass: resolvedTier !== "none",
    isInsideContainer: resolvedTier === "substrate" || resolvedTier === "vessel",
    isInsideFloating: resolvedTier === "floating",
    isInsideLens: resolvedTier === "lens",
  };
}

export type ToneGlassVariant = "regular" | "clear" | "elevated";
export type ToneGlassRadius = "none" | "sm" | "md" | "lg" | "xl" | "2xl" | "3xl" | "pill";
export type ToneGlassClarity = "clear" | "regular" | "frosted" | "tinted";
export type ToneGlassPreset = "clear" | "tinted" | "card" | "dialog" | "pill";
export type ToneGlassOptical = "liquid" | "refraction" | "neutral";

export interface ToneGlassOptics {
  frost: number;
  clarity: ToneGlassClarity;
  blurPx: number;
  saturate: number;
  tintPercent: number;
  darkTintPercent: number;
  rimOpacity: number;
  barBlurPx: number;
  barTintPercent: number;
  sheenPercent: number;
  refractionScale: number;
  dispersionPx: number;
}

export function resolveToneGlassOptics(frostInput: number): ToneGlassOptics {
  const frost = Math.max(0, Math.min(100, Math.round(frostInput)));
  const t = frost / 100;
  const clarity: ToneGlassClarity =
    frost < 22 ? "clear" : frost < 52 ? "regular" : frost < 80 ? "frosted" : "tinted";
  const blurPx = Math.round(4 + t * 24);
  const tintPercent = Math.round(14 + t * 72);
  return {
    frost,
    clarity,
    blurPx,
    saturate: Number((1.65 + Math.sin(t * Math.PI) * 0.45).toFixed(2)),
    tintPercent,
    darkTintPercent: Math.round(12 + t * 68),
    rimOpacity: Number((0.92 - t * 0.36).toFixed(2)),
    barBlurPx: blurPx + 4,
    barTintPercent: Math.min(94, tintPercent + 12),
    sheenPercent: Math.round(36 - t * 22),
    refractionScale: 0,
    dispersionPx: 0,
  };
}

export const TONE_GLASS_CLARITY_STOPS: ReadonlyArray<ToneGlassOptics & { id: ToneGlassClarity }> = (
  [
    ["clear", 10],
    ["regular", 35],
    ["frosted", 68],
    ["tinted", 92],
  ] as const
).map(([id, frost]) => ({ id, ...resolveToneGlassOptics(frost) }));

export interface ToneGlassProps extends React.HTMLAttributes<HTMLElement> {
  as?: "div" | "section" | "aside" | "header" | "nav" | "footer" | "article" | "button";
  type?: "button" | "submit" | "reset";
  variant?: ToneGlassVariant;
  preset?: ToneGlassPreset;
  tier?: ToneGlassTier;
  frost?: number;
  tone?: "auto" | "light" | "dark";
  rounded?: ToneGlassRadius;
  interactive?: boolean;
  glintMode?: ToneGlassGlintMode;
  solid?: boolean;
  /** Deprecated compatibility props kept as no-ops for smooth upgrades. */
  bezelWidth?: number;
  refraction?: boolean | number;
  optical?: ToneGlassOptical;
  cursorLight?: boolean;
  specularGlint?: boolean;
  children?: React.ReactNode;
}

const RADIUS_CLASS: Record<ToneGlassRadius, string> = {
  none: "rounded-none",
  sm: "rounded-[var(--tone-radius-sm)]",
  md: "rounded-[var(--tone-radius-md)]",
  lg: "rounded-[var(--tone-radius-lg)]",
  xl: "rounded-[var(--tone-radius-xl)]",
  "2xl": "rounded-[var(--tone-radius-2xl,var(--tone-radius-xl))]",
  "3xl": "rounded-[var(--tone-radius-3xl,var(--tone-radius-xl))]",
  pill: "rounded-full",
};

const PRESET_DEFAULTS: Record<
  ToneGlassPreset,
  { tier: ToneGlassTier; clarity?: ToneGlassClarity }
> = {
  clear: { tier: "lens", clarity: "clear" },
  tinted: { tier: "lens", clarity: "tinted" },
  card: { tier: "vessel" },
  dialog: { tier: "floating" },
  pill: { tier: "floating" },
};

export const ToneGlass = React.forwardRef<HTMLElement, ToneGlassProps>(function ToneGlass(
  {
    as = "div",
    variant = "regular",
    preset,
    tier,
    frost,
    tone = "auto",
    rounded = "xl",
    interactive = false,
    glintMode = "press",
    solid = false,
    bezelWidth: _bezelWidth,
    refraction: _refraction,
    optical: _optical,
    cursorLight: _cursorLight,
    specularGlint: _specularGlint,
    className = "",
    style,
    onPointerEnter,
    onPointerMove,
    onPointerDown,
    onPointerUp,
    onPointerCancel,
    onPointerLeave,
    onKeyDown,
    onKeyUp,
    onBlur,
    children,
    ...rest
  },
  forwardedRef,
) {
  const insideGlass = React.useContext(ToneGlassSurfaceContext);
  const presetSpec = preset ? PRESET_DEFAULTS[preset] : undefined;
  void _bezelWidth;
  void _refraction;
  void _optical;
  void _cursorLight;
  void _specularGlint;

  const explicitAttr = (rest as Record<string, unknown>)["data-tone-surface"];
  const isContainerTier = tier === "substrate" || tier === "vessel";
  const isSolid =
    solid ||
    explicitAttr === "solid" ||
    explicitAttr === "crisp" ||
    (insideGlass && !isContainerTier);

  const hasExplicitFrost = frost !== undefined && !isSolid;
  const resolvedTier: ToneGlassTier =
    tier ??
    presetSpec?.tier ??
    (variant === "elevated" ? "floating" : variant === "clear" ? "lens" : "vessel");
  const implicitClarity: ToneGlassClarity | undefined =
    hasExplicitFrost || isSolid
      ? undefined
      : (presetSpec?.clarity ?? (variant === "clear" ? "clear" : undefined));
  const optics = hasExplicitFrost ? resolveToneGlassOptics(frost) : null;
  const glint = useToneGlassGlint(interactive && !isSolid, { mode: glintMode });

  const tierClass =
    resolvedTier === "floating"
      ? "tone-glass-floating"
      : resolvedTier === "lens"
        ? "tone-glass-lens"
        : resolvedTier === "substrate"
          ? "tone-glass-substrate"
          : "tone-glass-vessel";

  const toneClass =
    tone === "dark"
      ? "text-white"
      : tone === "light"
        ? "text-[var(--tone-ink)]"
        : "text-[var(--tone-ink)]";

  const mergedStyle: React.CSSProperties | undefined = optics
    ? ({
        "--tone-glass-blur-local": `${optics.blurPx}px`,
        "--tone-glass-saturate-local": String(optics.saturate),
        "--tone-glass-tint-local": `${optics.tintPercent}%`,
        "--tone-glass-tint-dark-local": `${optics.darkTintPercent}%`,
        "--tone-glass-rim-local": String(optics.rimOpacity),
        ...style,
      } as React.CSSProperties)
    : style;

  const interactiveHandlers =
    interactive && !isSolid
      ? {
          onPointerEnter: (e: React.PointerEvent<HTMLElement>) => {
            glint.onPointerEnter(e);
            onPointerEnter?.(e);
          },
          onPointerMove: (e: React.PointerEvent<HTMLElement>) => {
            glint.onPointerMove(e);
            onPointerMove?.(e);
          },
          onPointerDown: (e: React.PointerEvent<HTMLElement>) => {
            glint.onPointerDown(e);
            onPointerDown?.(e);
          },
          onPointerUp: (e: React.PointerEvent<HTMLElement>) => {
            glint.onPointerUp(e);
            onPointerUp?.(e);
          },
          onPointerCancel: (e: React.PointerEvent<HTMLElement>) => {
            glint.onPointerCancel(e);
            onPointerCancel?.(e);
          },
          onPointerLeave: (e: React.PointerEvent<HTMLElement>) => {
            glint.onPointerLeave(e);
            onPointerLeave?.(e);
          },
          onKeyDown: (e: React.KeyboardEvent<HTMLElement>) => {
            glint.onKeyDown(e);
            onKeyDown?.(e);
          },
          onKeyUp: (e: React.KeyboardEvent<HTMLElement>) => {
            glint.onKeyUp(e);
            onKeyUp?.(e);
          },
          onBlur: (e: React.FocusEvent<HTMLElement>) => {
            glint.onBlur(e);
            onBlur?.(e);
          },
        }
      : {
          onPointerEnter,
          onPointerMove,
          onPointerDown,
          onPointerUp,
          onPointerCancel,
          onPointerLeave,
          onKeyDown,
          onKeyUp,
          onBlur,
        };

  const Component = as as React.ElementType;

  return (
    <ToneGlassTierContext.Provider value={isSolid ? "none" : resolvedTier}>
      <ToneGlassSurfaceContext.Provider
        value={insideGlass || (!isSolid && resolvedTier === "floating")}
      >
        <Component
          ref={forwardedRef}
          style={mergedStyle}
          {...interactiveHandlers}
          className={toneCn(
            "relative overflow-hidden border",
            tierClass,
            RADIUS_CLASS[rounded],
            toneClass,
            interactive && !isSolid && "tone-glass-interactive tone-pressable",
            className,
          )}
          {...rest}
          data-tone-glass-surface={!isSolid ? "true" : undefined}
          data-tone-glass-optics={hasExplicitFrost ? "true" : undefined}
          data-tone-glass-tier={!isSolid ? resolvedTier : undefined}
          data-tone-glass-clarity={implicitClarity}
          data-tone-glass-tone={tone !== "auto" ? tone : undefined}
          data-tone-surface={isSolid ? "solid" : (explicitAttr as string | undefined)}
        >
          {children}
        </Component>
      </ToneGlassSurfaceContext.Provider>
    </ToneGlassTierContext.Provider>
  );
});

export interface ToneGlassPillProps extends React.HTMLAttributes<HTMLDivElement> {
  variant?: ToneGlassVariant;
  frost?: number;
  tone?: "auto" | "light" | "dark";
  interactive?: boolean;
  icon?: React.ReactNode;
  badge?: React.ReactNode;
  children?: React.ReactNode;
}

export function ToneGlassPill({
  variant = "regular",
  frost,
  tone = "auto",
  interactive = false,
  icon,
  badge,
  className = "",
  children,
  ...rest
}: ToneGlassPillProps) {
  return (
    <ToneGlass
      variant={variant}
      tier="floating"
      rounded="pill"
      frost={frost}
      tone={tone}
      interactive={interactive}
      className={toneCn("inline-flex items-center gap-2 px-3.5 py-1.5", className)}
      {...rest}
    >
      {icon}
      {children}
      {badge}
    </ToneGlass>
  );
}

export type ToneProgressiveBlurEdge = "top" | "bottom" | "left" | "right";
export type ToneProgressiveBlurIntensity = "subtle" | "regular" | "strong";

export interface ToneProgressiveBlurProps extends React.HTMLAttributes<HTMLDivElement> {
  edge?: ToneProgressiveBlurEdge;
  intensity?: ToneProgressiveBlurIntensity;
  height?: number | string;
  /** Optional sticky positioning for scroll container footers/headers. */
  sticky?: boolean;
  /** Optional legacy compatibility prop (pure CSS single-layer mask is used by default). */
  layers?: number;
}

const PROGRESSIVE_DIR: Record<ToneProgressiveBlurEdge, string> = {
  top: "to bottom",
  bottom: "to top",
  left: "to right",
  right: "to left",
};

const PROGRESSIVE_POS: Record<ToneProgressiveBlurEdge, string> = {
  top: "inset-x-0 top-0",
  bottom: "inset-x-0 bottom-0",
  left: "inset-y-0 left-0",
  right: "inset-y-0 right-0",
};

export function ToneProgressiveBlur({
  edge = "top",
  intensity = "regular",
  height = 56,
  sticky = false,
  layers: _layers,
  className = "",
  style,
  ...rest
}: ToneProgressiveBlurProps) {
  void _layers;
  const insideGlass = React.useContext(ToneGlassSurfaceContext);
  const explicitAttr = (rest as Record<string, unknown>)["data-tone-surface"];
  const isSolid = insideGlass || explicitAttr === "solid" || explicitAttr === "crisp";
  const blurPx = intensity === "subtle" ? 8 : intensity === "strong" ? 20 : 14;
  const isHorizontal = edge === "left" || edge === "right";
  const dir = PROGRESSIVE_DIR[edge];
  const mask = `linear-gradient(${dir}, black 0%, rgba(0,0,0,0.65) 45%, transparent 100%)`;
  const zeroBg = "color-mix(in srgb, var(--tone-canvas-base, var(--tone-bg)) 0%, transparent)";
  const fadeBg = `linear-gradient(${dir}, var(--tone-canvas-base, var(--tone-bg)) 0%, ${zeroBg} 100%)`;

  return (
    <div
      aria-hidden="true"
      data-tone-progressive-blur={edge}
      data-tone-surface={isSolid ? "solid" : undefined}
      className={toneCn(
        "pointer-events-none select-none",
        sticky
          ? edge === "bottom"
            ? "sticky bottom-0 z-[var(--tone-z-sticky)]"
            : "sticky top-0 z-[var(--tone-z-sticky)]"
          : toneCn("absolute z-10", PROGRESSIVE_POS[edge]),
        className,
      )}
      style={{
        ...(isHorizontal ? { width: height } : { height }),
        ...(isSolid
          ? { backgroundImage: fadeBg }
          : {
              backdropFilter: `blur(${blurPx}px) saturate(140%)`,
              WebkitBackdropFilter: `blur(${blurPx}px) saturate(140%)`,
              maskImage: mask,
              WebkitMaskImage: mask,
            }),
        ...style,
      }}
      {...rest}
    />
  );
}

export interface ToneScrollHeaderProps extends React.HTMLAttributes<HTMLElement> {
  scrollTarget?: React.RefObject<HTMLElement | null>;
  scrollTargetRef?: React.RefObject<HTMLElement | null>;
  sticky?: boolean;
  threshold?: number;
  blur?: boolean;
  progressiveBlur?: boolean;
  children?: React.ReactNode;
}

export function ToneScrollHeader({
  scrollTarget,
  scrollTargetRef,
  sticky = true,
  threshold = 8,
  blur = true,
  progressiveBlur = false,
  className = "",
  children,
  ...rest
}: ToneScrollHeaderProps) {
  const [scrolled, setScrolled] = React.useState(false);
  const resolvedTarget = scrollTarget ?? scrollTargetRef;

  React.useEffect(() => {
    const target = resolvedTarget?.current ?? window;
    const readTop = () =>
      resolvedTarget?.current ? resolvedTarget.current.scrollTop : window.scrollY;
    const onScroll = () => setScrolled(readTop() > threshold);
    onScroll();
    target.addEventListener("scroll", onScroll, { passive: true });
    return () => target.removeEventListener("scroll", onScroll);
  }, [resolvedTarget, threshold]);

  return (
    <header
      data-scrolled={scrolled ? "true" : "false"}
      data-progressive-blur={progressiveBlur ? "true" : undefined}
      className={toneCn(
        "tone-scroll-header",
        sticky ? "sticky top-0 z-[var(--tone-z-header)]" : "relative",
        "flex w-full items-center transition-[background-color,border-color,box-shadow] duration-[var(--tone-dur-surface)]",
        scrolled
          ? blur
            ? "tone-glass-floating border-b border-[var(--tone-border)]"
            : "border-b border-[var(--tone-border)] bg-[var(--tone-bg)]"
          : "border-b border-transparent bg-transparent",
        className,
      )}
      {...rest}
    >
      {progressiveBlur && scrolled && <div aria-hidden="true" className="tone-edge-blur-top" />}
      {children}
    </header>
  );
}

export interface ToneGlassSwapProps {
  children: React.ReactNode;
  swapKey: string | number;
  className?: string;
}

export function ToneGlassSwap({ children, swapKey, className = "" }: ToneGlassSwapProps) {
  return (
    <span
      key={swapKey}
      className={toneCn(
        "tone-glass-swap inline-flex items-center justify-center animate-[tone-swap-in_var(--tone-dur-page-enter)_var(--tone-ease-out)_both]",
        className,
      )}
    >
      {children}
    </span>
  );
}

export interface ToneGlassRevealProps extends React.HTMLAttributes<HTMLDivElement> {
  open: boolean;
  children: React.ReactNode;
}

export function ToneGlassReveal({ open, children, className = "", ...rest }: ToneGlassRevealProps) {
  return (
    <div
      data-open={open ? "true" : "false"}
      aria-hidden={!open}
      inert={!open}
      className={toneCn("tone-collapse", !open && "pointer-events-none", className)}
      {...rest}
    >
      <div className="tone-collapse-inner">{children}</div>
    </div>
  );
}

export type ToneSpatialAmbient = "none" | "warm" | "cool" | "neutral" | "prism";

export interface ToneSpatialStageProps extends React.HTMLAttributes<HTMLDivElement> {
  ambient?: ToneSpatialAmbient;
  ambientIntensity?: "subtle" | "regular" | "strong" | number;
  ambientPosition?: string;
  showFrame?: boolean;
  frameMarks?: boolean;
  children?: React.ReactNode;
}

export const ToneSpatialStage = React.forwardRef<HTMLDivElement, ToneSpatialStageProps>(
  function ToneSpatialStage(
    {
      ambient = "neutral",
      ambientIntensity: _ambientIntensity,
      ambientPosition: _ambientPosition,
      showFrame = false,
      frameMarks = false,
      className = "",
      children,
      ...rest
    },
    ref,
  ) {
    void _ambientIntensity;
    void _ambientPosition;
    return (
      <div
        ref={ref}
        data-ambient={ambient}
        data-frame-marks={frameMarks ? "true" : undefined}
        className={toneCn(
          "relative overflow-hidden rounded-[var(--tone-radius-xl)] border border-[var(--tone-border)] bg-[var(--tone-bg-stage)]",
          (showFrame || frameMarks) && "tone-stage-frame shadow-[var(--tone-shadow-soft)]",
          className,
        )}
        {...rest}
      >
        {children}
      </div>
    );
  },
);

export interface ToneSpatialPinProps {
  x: number | string;
  y: number | string;
  label?: React.ReactNode;
  children?: React.ReactNode;
  active?: boolean;
  dot?: boolean;
  dotTone?: string;
  ariaLabel?: string;
  className?: string;
  onClick?: () => void;
}

export function ToneSpatialPin({
  x,
  y,
  label,
  children,
  active = false,
  dot = true,
  dotTone,
  ariaLabel,
  className = "",
  onClick,
}: ToneSpatialPinProps) {
  const left = typeof x === "number" ? `${x}%` : x;
  const top = typeof y === "number" ? `${y}%` : y;
  const dotColorClass =
    active || dotTone === "accent"
      ? "bg-[var(--tone-accent)]"
      : dotTone === "warning" || dotTone === "warm"
        ? "bg-[var(--tone-warning)]"
        : dotTone === "success"
          ? "bg-[var(--tone-success)]"
          : "bg-[var(--tone-ink-muted)]";
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={ariaLabel}
      style={{ left, top }}
      className={toneCn(
        "tone-focus tone-pressable tone-glass-floating absolute -translate-x-1/2 -translate-y-1/2 inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--tone-radius-md)] border px-2.5 py-1 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]",
        active && "border-[var(--tone-accent)] ring-2 ring-[var(--tone-ring)]",
        className,
      )}
    >
      {dot && <span className={toneCn("h-1.5 w-1.5 rounded-full", dotColorClass)} />}
      {label ?? children}
    </button>
  );
}

/* ==========================================================================
 * Tactile Spring Controls (Pure CSS + Pointer Drag)
 * ========================================================================== */

export interface ToneSlideToConfirmProps {
  children?: React.ReactNode;
  label?: React.ReactNode;
  onConfirm?: () => void | Promise<unknown>;
  pendingLabel?: React.ReactNode;
  successLabel?: React.ReactNode;
  ariaLabel?: string;
  locale?: "zh" | "en";
  size?: "md" | "lg" | "xl" | "hero";
  fill?: boolean;
  disabled?: boolean;
  className?: string;
}

export function ToneSlideToConfirm({
  children,
  label,
  onConfirm,
  pendingLabel,
  successLabel,
  ariaLabel,
  locale,
  size = "md",
  fill = true,
  disabled = false,
  className = "",
}: ToneSlideToConfirmProps) {
  const isZh = locale !== "en";
  const resolvedPendingLabel = pendingLabel ?? (isZh ? "确认中…" : "Confirming…");
  const resolvedSuccessLabel = successLabel ?? (isZh ? "已确认" : "Confirmed");
  const resolvedAriaLabel =
    ariaLabel ??
    (typeof label === "string"
      ? label
      : typeof children === "string"
        ? children
        : isZh
          ? "滑动确认"
          : "Slide to confirm");

  const trackRef = React.useRef<HTMLDivElement | null>(null);
  const thumbRef = React.useRef<HTMLDivElement | null>(null);
  const fillRef = React.useRef<HTMLDivElement | null>(null);
  const labelRef = React.useRef<HTMLSpanElement | null>(null);

  const [dragging, setDragging] = React.useState(false);
  const [armed, setArmed] = React.useState(false);
  const [status, setStatus] = React.useState<"idle" | "pending" | "success">("idle");
  const [ariaValueNow, setAriaValueNow] = React.useState(0);

  const mountedRef = React.useRef(true);
  const statusRef = React.useRef<"idle" | "pending" | "success">("idle");
  const armedRef = React.useRef(false);
  const maxTravelRef = React.useRef(0);
  const xRef = React.useRef(0);
  const velocityRef = React.useRef(0);
  const rafRef = React.useRef<number | null>(null);
  const resetTimerRef = React.useRef<number | null>(null);
  const dragRef = React.useRef<{
    pointerId: number;
    startClientX: number;
    startX: number;
    lastClientX: number;
    lastTime: number;
  } | null>(null);

  const dims =
    size === "hero" || size === "xl"
      ? { trackH: 64, thumb: 54, pad: 5, text: "text-[length:var(--tone-text-base)]" }
      : size === "lg"
        ? { trackH: 52, thumb: 44, pad: 4, text: "text-[length:var(--tone-text-caption)]" }
        : { trackH: 44, thumb: 36, pad: 4, text: "text-[length:var(--tone-text-sm)]" };

  const measureMaxTravel = React.useCallback(() => {
    const track = trackRef.current;
    if (!track) return maxTravelRef.current;
    const next = Math.max(1, track.clientWidth - dims.thumb - dims.pad * 2);
    maxTravelRef.current = next;
    return next;
  }, [dims.pad, dims.thumb]);

  const applyFrame = React.useCallback(
    (xPx: number, isDragging: boolean) => {
      const maxTravel = maxTravelRef.current || measureMaxTravel();
      const progress = maxTravel > 0 ? Math.max(0, Math.min(1, xPx / maxTravel)) : 0;

      if (thumbRef.current) {
        const scale = isDragging ? 1.04 : 1;
        thumbRef.current.style.transform = `translate3d(${xPx.toFixed(2)}px, 0, 0) scale(${scale})`;
      }

      if (fillRef.current) {
        const clampedX = Math.max(0, Math.min(maxTravel, xPx));
        fillRef.current.style.transform = `translate3d(calc(${clampedX.toFixed(2)}px + ${dims.thumb + dims.pad * 2}px - 100%), 0, 0)`;
      }

      if (labelRef.current) {
        if (statusRef.current === "idle") {
          labelRef.current.style.opacity = String(Math.max(0.18, 1 - progress * 1.05));
          labelRef.current.style.transform = `translate3d(${(progress * 6).toFixed(2)}px, 0, 0)`;
        } else {
          labelRef.current.style.opacity = "1";
          labelRef.current.style.transform = "translate3d(0px, 0, 0)";
        }
      }

      if (trackRef.current) {
        trackRef.current.setAttribute("aria-valuenow", String(Math.round(progress * 100)));
      }

      const nextArmed = isDragging && progress >= 0.82;
      if (nextArmed !== armedRef.current) {
        armedRef.current = nextArmed;
        setArmed(nextArmed);
        setAriaValueNow(Math.round(progress * 100));
      }
    },
    [dims.pad, dims.thumb, measureMaxTravel],
  );

  const stopSpring = React.useCallback(() => {
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  }, []);

  const animateTo = React.useCallback(
    (target: number, opts?: { stiffness?: number; damping?: number; mass?: number }) => {
      stopSpring();
      if (!mountedRef.current) return;

      if (isGlassMotionReduced()) {
        xRef.current = target;
        velocityRef.current = 0;
        applyFrame(target, false);
        const maxTravel = maxTravelRef.current || measureMaxTravel();
        setAriaValueNow(
          maxTravel > 0 ? Math.round(Math.max(0, Math.min(1, target / maxTravel)) * 100) : 0,
        );
        return;
      }

      const fluidSpring = TONE_SPRING_FLUID as {
        stiffness?: number;
        damping?: number;
        mass?: number;
      };
      const k = opts?.stiffness ?? fluidSpring.stiffness ?? 420;
      const c = opts?.damping ?? fluidSpring.damping ?? 34;
      const m = opts?.mass ?? fluidSpring.mass ?? 0.85;
      let lastTime = performance.now();

      const step = (now: number) => {
        if (!mountedRef.current) {
          rafRef.current = null;
          return;
        }
        const dt = Math.min(0.032, Math.max(0.001, (now - lastTime) / 1000));
        lastTime = now;

        const subSteps = 2;
        const h = dt / subSteps;
        let x = xRef.current;
        let v = velocityRef.current;

        for (let i = 0; i < subSteps; i++) {
          const force = -k * (x - target) - c * v;
          const accel = force / m;
          v += accel * h;
          x += v * h;
        }

        xRef.current = x;
        velocityRef.current = v;
        applyFrame(x, false);

        if (Math.abs(target - x) < 0.2 && Math.abs(v) < 2) {
          xRef.current = target;
          velocityRef.current = 0;
          applyFrame(target, false);
          const maxTravel = maxTravelRef.current || measureMaxTravel();
          setAriaValueNow(
            maxTravel > 0 ? Math.round(Math.max(0, Math.min(1, target / maxTravel)) * 100) : 0,
          );
          rafRef.current = null;
          return;
        }

        rafRef.current = window.requestAnimationFrame(step);
      };

      rafRef.current = window.requestAnimationFrame(step);
    },
    [applyFrame, measureMaxTravel, stopSpring],
  );

  React.useEffect(() => {
    const track = trackRef.current;
    if (!track) return;

    const syncGeometry = () => {
      const prevMax = maxTravelRef.current;
      const nextMax = measureMaxTravel();
      if (statusRef.current !== "idle") {
        xRef.current = nextMax;
      } else if (prevMax > 0 && xRef.current > 0) {
        xRef.current = Math.min(nextMax, (xRef.current / prevMax) * nextMax);
      }
      applyFrame(xRef.current, dragRef.current !== null);
    };

    syncGeometry();

    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(syncGeometry);
      ro.observe(track);
      return () => {
        ro.disconnect();
      };
    }
    return undefined;
  }, [applyFrame, measureMaxTravel]);

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopSpring();
      if (resetTimerRef.current !== null) {
        window.clearTimeout(resetTimerRef.current);
        resetTimerRef.current = null;
      }
    };
  }, [stopSpring]);

  const triggerConfirm = React.useCallback(async () => {
    const maxTravel = measureMaxTravel();
    statusRef.current = "pending";
    setStatus("pending");
    armedRef.current = false;
    setArmed(false);
    setAriaValueNow(100);
    animateTo(
      maxTravel,
      TONE_SPRING_SNAPPY as { stiffness?: number; damping?: number; mass?: number },
    );

    try {
      await onConfirm?.();
      if (!mountedRef.current) return;
      statusRef.current = "success";
      setStatus("success");
      setAriaValueNow(100);
      applyFrame(xRef.current, false);

      if (resetTimerRef.current !== null) {
        window.clearTimeout(resetTimerRef.current);
      }
      resetTimerRef.current = window.setTimeout(() => {
        resetTimerRef.current = null;
        if (!mountedRef.current) return;
        statusRef.current = "idle";
        setStatus("idle");
        setAriaValueNow(0);
        velocityRef.current = 0;
        animateTo(0, TONE_SPRING_GENTLE as { stiffness?: number; damping?: number; mass?: number });
      }, 1500);
    } catch {
      if (!mountedRef.current) return;
      statusRef.current = "idle";
      setStatus("idle");
      setAriaValueNow(0);
      velocityRef.current = 0;
      animateTo(0, TONE_SPRING_FLUID as { stiffness?: number; damping?: number; mass?: number });
    }
  }, [animateTo, applyFrame, measureMaxTravel, onConfirm]);

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (disabled || statusRef.current !== "idle") return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const track = trackRef.current;
    if (!track) return;

    e.preventDefault();
    stopSpring();
    measureMaxTravel();

    dragRef.current = {
      pointerId: e.pointerId,
      startClientX: e.clientX,
      startX: xRef.current,
      lastClientX: e.clientX,
      lastTime: performance.now(),
    };
    velocityRef.current = 0;
    setDragging(true);
    applyFrame(xRef.current, true);

    try {
      e.currentTarget.setPointerCapture?.(e.pointerId);
    } catch {
      // Ignore synthetic pointer events
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;

    const maxTravel = maxTravelRef.current || measureMaxTravel();
    const rawX = drag.startX + (e.clientX - drag.startClientX);

    let nextX = rawX;
    if (rawX < 0) {
      nextX = Math.max(-4, rawX * 0.14);
    } else if (rawX > maxTravel) {
      nextX = maxTravel + Math.min(4, (rawX - maxTravel) * 0.14);
    }

    const now = performance.now();
    const dt = (now - drag.lastTime) / 1000;
    if (dt > 0.001) {
      const instantVel = (e.clientX - drag.lastClientX) / dt;
      velocityRef.current = velocityRef.current * 0.6 + instantVel * 0.4;
      drag.lastClientX = e.clientX;
      drag.lastTime = now;
    }

    xRef.current = nextX;
    applyFrame(nextX, true);
  };

  const finishDrag = (e: React.PointerEvent<HTMLDivElement>, cancelled = false) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    dragRef.current = null;
    setDragging(false);

    try {
      if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
        e.currentTarget.releasePointerCapture?.(e.pointerId);
      }
    } catch {
      // Ignore synthetic pointer events
    }

    const maxTravel = maxTravelRef.current || measureMaxTravel();
    const progress = maxTravel > 0 ? xRef.current / maxTravel : 0;
    const flicked = progress >= 0.55 && velocityRef.current > 650;

    if (!cancelled && (progress >= 0.82 || flicked)) {
      void triggerConfirm();
    } else {
      armedRef.current = false;
      setArmed(false);
      animateTo(0, TONE_SPRING_FLUID as { stiffness?: number; damping?: number; mass?: number });
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (disabled || statusRef.current !== "idle") return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      void triggerConfirm();
    }
  };

  return (
    <div
      ref={trackRef}
      role="slider"
      tabIndex={disabled ? -1 : 0}
      aria-label={resolvedAriaLabel}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={ariaValueNow}
      aria-disabled={disabled}
      data-tone-slide-size={size}
      data-tone-slide-fill={fill ? "true" : "false"}
      onKeyDown={handleKeyDown}
      style={{ height: dims.trackH }}
      className={toneCn(
        "tone-focus relative flex w-full max-w-[340px] touch-none items-center overflow-hidden rounded-full border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] transition-colors duration-[var(--tone-dur-control)] select-none",
        armed && "border-[var(--tone-border-strong)]",
        disabled ? "cursor-not-allowed opacity-50" : "cursor-default",
        className,
      )}
    >
      {fill && (
        <div
          ref={fillRef}
          aria-hidden="true"
          style={{
            transform: `translate3d(calc(${dims.thumb + dims.pad * 2}px - 100%), 0, 0)`,
          }}
          className="pointer-events-none absolute inset-y-0 left-0 w-full rounded-full bg-[var(--tone-accent-soft)] will-change-transform"
        />
      )}

      <span
        ref={labelRef}
        className={toneCn(
          "pointer-events-none relative z-10 w-full text-center font-medium text-[var(--tone-ink-muted)] will-change-[transform,opacity]",
          dims.text,
        )}
      >
        {status === "pending"
          ? resolvedPendingLabel
          : status === "success"
            ? resolvedSuccessLabel
            : (children ?? label)}
      </span>

      <div
        ref={thumbRef}
        data-tone-slide-thumb=""
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={(e) => finishDrag(e, false)}
        onPointerCancel={(e) => finishDrag(e, true)}
        onDragStart={(e) => e.preventDefault()}
        style={{
          width: dims.thumb,
          height: dims.thumb,
          left: dims.pad,
          transform: "translate3d(0px, 0, 0) scale(1)",
        }}
        className={toneCn(
          "absolute z-20 flex touch-none items-center justify-center rounded-full border border-[var(--tone-border-strong)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink)] shadow-[var(--tone-shadow-sm)] transition-[border-color,box-shadow] duration-[var(--tone-dur-control)] will-change-transform",
          dragging && "shadow-[var(--tone-shadow-md)]",
          armed && "border-[var(--tone-accent)] text-[var(--tone-accent)]",
          disabled ? "cursor-not-allowed" : "cursor-grab active:cursor-grabbing",
        )}
      >
        {status === "success" ? (
          <svg
            width="18"
            height="18"
            viewBox="0 0 18 18"
            fill="none"
            aria-hidden="true"
            className="pointer-events-none"
          >
            <path
              d="M4.5 9.5L7.5 12.5L13.5 6"
              stroke="var(--tone-accent)"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        ) : (
          <svg
            width="16"
            height="16"
            viewBox="0 0 16 16"
            fill="none"
            aria-hidden="true"
            className="pointer-events-none"
          >
            <path
              d="M6 3.5L10.5 8L6 12.5"
              stroke="currentColor"
              strokeWidth="1.75"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        )}
      </div>
    </div>
  );
}

export type ToneActionButtonState = "idle" | "pending" | "success" | "error";

export interface ToneActionButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  state?: ToneActionButtonState;
  pendingLabel?: React.ReactNode;
  successLabel?: React.ReactNode;
  locale?: "zh" | "en";
  variant?: "primary" | "glass" | "secondary";
}

export const ToneActionButton = React.forwardRef<HTMLButtonElement, ToneActionButtonProps>(
  function ToneActionButton(
    {
      state = "idle",
      pendingLabel,
      successLabel,
      locale,
      variant = "glass",
      disabled,
      className = "",
      children,
      ...rest
    },
    ref,
  ) {
    const isZh = locale !== "en";
    const resolvedPending = pendingLabel ?? (isZh ? "处理中…" : "Working…");
    const resolvedSuccess = successLabel ?? (isZh ? "已完成" : "Done");
    const isBusy = state === "pending";
    const label =
      state === "pending" ? resolvedPending : state === "success" ? resolvedSuccess : children;

    return (
      <button
        ref={ref}
        type="button"
        disabled={disabled || isBusy}
        data-state={state}
        className={toneCn(
          "tone-focus tone-pressable inline-flex h-[var(--tone-control-h)] cursor-pointer items-center justify-center gap-2 rounded-[var(--tone-radius-md)] border px-4 text-[length:var(--tone-text-caption)] font-medium disabled:cursor-not-allowed disabled:opacity-50",
          variant === "primary"
            ? "border-transparent bg-[var(--tone-primary)] text-[var(--tone-ink-on-primary)] shadow-[var(--tone-shadow-sm)] hover:bg-[var(--tone-primary-hover)]"
            : variant === "secondary"
              ? "border-[var(--tone-border)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink)] shadow-[var(--tone-shadow-xs)] hover:bg-[var(--tone-bg-hover)]"
              : "tone-glass-lens text-[var(--tone-ink)] hover:border-[var(--tone-border-hover)]",
          className,
        )}
        {...rest}
      >
        <ToneGlassSwap swapKey={state}>{label}</ToneGlassSwap>
      </button>
    );
  },
);
