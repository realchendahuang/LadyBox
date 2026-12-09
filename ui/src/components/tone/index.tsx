import { X } from "lucide-react";
import { AnimatePresence, LayoutGroup, motion } from "motion/react";
import {
  type CSSProperties,
  createContext,
  type ElementType,
  forwardRef,
  type HTMLAttributes,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  type Ref,
  useCallback,
  useContext,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import {
  TONE_DURATIONS,
  TONE_EASE_DRAWER,
  TONE_EASE_OUT,
  TONE_ENTER_TRANSITION,
  TONE_EXIT_TRANSITION,
  TONE_REDUCED_TRANSITION,
  TONE_SPRING_FLUID,
  TONE_SPRING_GENTLE,
  TONE_SPRING_SNAPPY,
  TONE_SPRING_TACTILE,
  ToneMotionRoot,
} from "../../motion";
import { useAppearanceStore } from "../../stores/appearance";
import {
  getToneLiquidEngine,
  isToneLiquidOpticsRestricted,
  resolveToneGlassOptics,
  TONE_GLASS_CLARITY_STOPS,
  ToneGlass,
  type ToneGlassClarity,
  type ToneGlassOptical,
  ToneGlassPill,
  type ToneGlassPillProps,
  type ToneGlassProps,
  type ToneGlassRadius,
  ToneGlassReveal,
  type ToneGlassRevealProps,
  ToneGlassSurfaceContext,
  ToneGlassSwap,
  type ToneGlassSwapProps,
  type ToneGlassTier,
  ToneGlassTierContext,
  type ToneGlassVariant,
  ToneLiquidActionButton,
  type ToneLiquidActionButtonProps,
  ToneLiquidLayer,
  type ToneLiquidLayerProps,
  ToneLiquidLens,
  type ToneLiquidLensProps,
  type ToneLiquidPreset,
  ToneLiquidSegmentedControl,
  type ToneLiquidSegmentedControlProps,
  ToneLiquidSlider,
  type ToneLiquidSliderProps,
  ToneLiquidSurface,
  type ToneLiquidSurfaceProps,
  ToneLiquidSwitch,
  type ToneLiquidSwitchProps,
  ToneScrollHeader,
  type ToneScrollHeaderProps,
  ToneSlideToConfirm,
  type ToneSlideToConfirmProps,
  useToneGlassContext,
  useToneGlassGlint,
  useToneLiquidRefraction,
} from "./glass";
import {
  cn,
  formatToneNumber,
  TONE_ICON_SIZES,
  TONE_ICON_STROKE,
  type ToneNumberFormatOptions,
  toneCn,
  triggerToneHaptic,
  triggerToneSound,
  useToneMotionEnabled,
  useWindowVisible,
} from "./utils";

/* ============================================================================
 * 1. Canonical Tone UI Re-Exports (L0–L2 Foundation, 4-Tier Glass & WebGL2)
 * ============================================================================ */

export {
  Button,
  type ButtonProps,
  type ButtonSize,
  type ButtonVariant,
  ToneButton,
  type ToneButtonProps,
  type ToneButtonSize,
  type ToneButtonVariant,
} from "./button";
export {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
  ToneCard,
  ToneCardContent,
  ToneCardDescription,
  ToneCardFooter,
  ToneCardHeader,
  type ToneCardProps,
  type ToneCardRadius,
  ToneCardTitle,
  type ToneCardVariant,
} from "./card";
export { ToneIcon, type ToneIconProps } from "./icon";
export {
  SegmentedControl,
  type SegmentedOption,
  ToneSegmentedControl,
  type ToneSegmentedOption,
} from "./segmented-control";
export { Slider, ToneSlider, type ToneSliderProps, type ToneSliderValue } from "./slider";
export { Switch, ToneSwitch, type ToneSwitchProps } from "./switch";
export type {
  ToneGlassClarity,
  ToneGlassOptical,
  ToneGlassPillProps,
  ToneGlassProps,
  ToneGlassRadius,
  ToneGlassRevealProps,
  ToneGlassSwapProps,
  ToneGlassTier,
  ToneGlassVariant,
  ToneLiquidActionButtonProps,
  ToneLiquidLayerProps,
  ToneLiquidLensProps,
  ToneLiquidPreset,
  ToneLiquidSegmentedControlProps,
  ToneLiquidSliderProps,
  ToneLiquidSurfaceProps,
  ToneLiquidSwitchProps,
  ToneNumberFormatOptions,
  ToneScrollHeaderProps,
  ToneSlideToConfirmProps,
};
export {
  cn,
  formatToneNumber,
  getToneLiquidEngine,
  isToneLiquidOpticsRestricted,
  resolveToneGlassOptics,
  TONE_DURATIONS,
  TONE_EASE_DRAWER,
  TONE_EASE_OUT,
  TONE_ENTER_TRANSITION,
  TONE_EXIT_TRANSITION,
  TONE_GLASS_CLARITY_STOPS,
  TONE_ICON_SIZES,
  TONE_ICON_STROKE,
  TONE_REDUCED_TRANSITION,
  TONE_SPRING_FLUID,
  TONE_SPRING_GENTLE,
  TONE_SPRING_SNAPPY,
  TONE_SPRING_TACTILE,
  ToneGlass,
  ToneGlassPill,
  ToneGlassReveal,
  ToneGlassSurfaceContext,
  ToneGlassSwap,
  ToneGlassTierContext,
  ToneLiquidActionButton,
  ToneLiquidLayer,
  ToneLiquidLens,
  ToneLiquidSegmentedControl,
  ToneLiquidSlider,
  ToneLiquidSurface,
  ToneLiquidSwitch,
  ToneMotionRoot,
  ToneScrollHeader,
  ToneSlideToConfirm,
  toneCn,
  triggerToneHaptic,
  triggerToneSound,
  useToneGlassContext,
  useToneGlassGlint,
  useToneLiquidRefraction,
  useToneMotionEnabled,
  useWindowVisible,
};

export function useInsideToneGlass(): boolean {
  return useContext(ToneGlassSurfaceContext);
}

/* ============================================================================
 * 2. ToneGlassSurface & ToneGlassBar — 4-Tier Liquid Glass Surface & Bar
 * ============================================================================ */

export type ToneGlassSurfaceRadius = "none" | "sm" | "md" | "lg" | "xl" | "2xl" | "3xl" | "pill";

const GLASS_TIER_CLASSES: Record<ToneGlassTier, string> = {
  substrate: "tone-glass-substrate",
  vessel: "tone-glass-vessel",
  lens: "tone-glass-lens",
  floating: "tone-glass-floating",
};

const GLASS_VARIANT_CLASSES: Record<ToneGlassVariant, string> = {
  regular: "tone-glass",
  clear: "tone-glass-clear",
  elevated: "tone-glass-floating",
};

const GLASS_RADIUS_CLASSES: Record<ToneGlassSurfaceRadius, string> = {
  none: "rounded-none",
  sm: "rounded-[var(--tone-radius-sm)]",
  md: "rounded-[var(--tone-radius-md)]",
  lg: "rounded-[var(--tone-radius-lg)]",
  xl: "rounded-[var(--tone-radius-xl)]",
  "2xl": "rounded-[var(--tone-radius-2xl)]",
  "3xl": "rounded-[var(--tone-radius-3xl)]",
  pill: "rounded-[var(--tone-radius-pill)]",
};

const CLARITY_TO_FROST: Record<ToneGlassClarity, number> = {
  clear: 0,
  regular: 33,
  frosted: 67,
  tinted: 100,
};

function clarityToFrost(clarity: ToneGlassClarity | undefined): number {
  return CLARITY_TO_FROST[clarity ?? "regular"] ?? 33;
}

export interface ToneGlassSurfaceProps<
  E extends HTMLElement = HTMLDivElement,
> extends HTMLAttributes<E> {
  as?: "div" | "nav" | "header" | "section" | "aside" | "footer";
  tier?: ToneGlassTier;
  variant?: ToneGlassVariant;
  preset?: ToneLiquidPreset;
  rounded?: ToneGlassSurfaceRadius;
  optical?: ToneGlassOptical;
  frost?: number;
  interactive?: boolean;
  specularGlint?: boolean;
  solid?: boolean;
}

/**
 * Physical WebGL2 Liquid Glass surface (`clear` / `tinted` / `card` / `dialog` / `pill`)
 * with idle-0-rAF singleton WebGL2 refraction, automatic nested floating guard, and
 * seamless achromatic CSS fallback under reduced-transparency / high-contrast / `solid`.
 */
const ToneGlassSurfaceBase = forwardRef<HTMLElement, ToneGlassSurfaceProps<HTMLElement>>(
  function ToneGlassSurface(
    {
      as = "div",
      tier,
      variant = "regular",
      preset,
      rounded = "xl",
      optical = "refraction",
      frost,
      interactive = false,
      specularGlint = true,
      solid = false,
      className = "",
      style,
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
    ref,
  ) {
    const insideGlass = useContext(ToneGlassSurfaceContext);
    const glassClarity = useAppearanceStore((state) => state.appearance.glassClarity);
    const explicitAttr = (rest as Record<string, unknown>)["data-tone-surface"];
    const isContainerTier = tier === "substrate" || tier === "vessel";
    const isSolid =
      solid ||
      explicitAttr === "solid" ||
      explicitAttr === "crisp" ||
      (insideGlass && !isContainerTier);
    const resolvedTier: ToneGlassTier =
      tier ?? (variant === "elevated" ? "floating" : variant === "clear" ? "lens" : "floating");
    const resolvedPreset: ToneLiquidPreset | null = isSolid
      ? null
      : (preset ??
        (rounded === "pill"
          ? "pill"
          : tier === "vessel"
            ? "card"
            : tier === "lens" || variant === "clear"
              ? "clear"
              : tier === "substrate"
                ? null
                : "dialog"));
    const hostRef = useRef<HTMLElement | null>(null);
    const setRefs = useCallback(
      (node: HTMLElement | null) => {
        hostRef.current = node;
        if (typeof ref === "function") ref(node);
        else if (ref) ref.current = node;
      },
      [ref],
    );
    const resolvedFrost = frost ?? clarityToFrost(glassClarity);
    const frostOptics = useMemo(() => resolveToneGlassOptics(resolvedFrost), [resolvedFrost]);
    const enableRefraction =
      !isSolid && resolvedPreset === null && (optical === "refraction" || optical === "liquid");
    const optics = useToneLiquidRefraction(hostRef, {
      enabled: enableRefraction,
      tier: resolvedTier,
      variant,
      optical,
      strength: frostOptics.refractionScale,
      dispersion: frostOptics.dispersionPx,
      blur: frostOptics.svgBlur,
      saturate: frostOptics.saturate,
      shapeKey: rounded,
    });
    const glint = useToneGlassGlint(
      (interactive || resolvedTier === "lens") && specularGlint && !isSolid,
      { mode: "both" },
    );
    const Comp = as as ElementType;

    const surfaceClass = tier ? GLASS_TIER_CLASSES[tier] : GLASS_VARIANT_CLASSES[variant];
    const mergedStyle: CSSProperties | undefined =
      optics.backdropStyle || style ? { ...optics.backdropStyle, ...style } : undefined;
    const body = (
      <ToneGlassTierContext.Provider value={isSolid ? "none" : resolvedTier}>
        {children}
      </ToneGlassTierContext.Provider>
    );

    return (
      <Comp
        ref={setRefs}
        style={mergedStyle}
        onPointerMove={(event: ReactPointerEvent<HTMLElement>) => {
          glint.onPointerMove(event);
          onPointerMove?.(event);
        }}
        onPointerDown={(event: ReactPointerEvent<HTMLElement>) => {
          glint.onPointerDown(event);
          onPointerDown?.(event);
        }}
        onPointerUp={(event: ReactPointerEvent<HTMLElement>) => {
          glint.onPointerUp(event);
          onPointerUp?.(event);
        }}
        onPointerCancel={(event: ReactPointerEvent<HTMLElement>) => {
          glint.onPointerCancel(event);
          onPointerCancel?.(event);
        }}
        onPointerLeave={(event: ReactPointerEvent<HTMLElement>) => {
          glint.onPointerLeave(event);
          onPointerLeave?.(event);
        }}
        onKeyDown={(event: ReactKeyboardEvent<HTMLElement>) => {
          glint.onKeyDown(event);
          onKeyDown?.(event);
        }}
        onKeyUp={(event: ReactKeyboardEvent<HTMLElement>) => {
          glint.onKeyUp(event);
          onKeyUp?.(event);
        }}
        onBlur={(event: React.FocusEvent<HTMLElement>) => {
          glint.onBlur(event);
          onBlur?.(event);
        }}
        className={toneCn(
          "border",
          surfaceClass,
          GLASS_RADIUS_CLASSES[rounded],
          (interactive || resolvedTier === "lens") && !isSolid && "tone-glass-interactive",
          className,
        )}
        {...rest}
        data-tone-glass-host={resolvedPreset ? "" : undefined}
        data-tone-glass-preset={resolvedPreset ?? undefined}
        data-tone-glass-tier={!isSolid ? resolvedTier : undefined}
        data-tone-glass-optical={!isSolid ? optical : undefined}
        data-tone-surface={isSolid ? "solid" : (explicitAttr as string | undefined)}
        data-tone-glass-surface={!isSolid && !isContainerTier ? "true" : undefined}
      >
        {resolvedPreset ? (
          <ToneLiquidLayer
            preset={resolvedPreset}
            allowNested={resolvedPreset === "card" || resolvedPreset === "clear"}
          />
        ) : (
          optics.filterNode
        )}
        {isContainerTier ? (
          body
        ) : (
          <ToneGlassSurfaceContext.Provider value={insideGlass || !isSolid}>
            {body}
          </ToneGlassSurfaceContext.Provider>
        )}
      </Comp>
    );
  },
);

export const ToneGlassSurface = ToneGlassSurfaceBase as <E extends HTMLElement = HTMLDivElement>(
  props: ToneGlassSurfaceProps<E> & { ref?: Ref<E> },
) => ReactNode;

export interface ToneGlassBarProps<E extends HTMLElement = HTMLElement> extends HTMLAttributes<E> {
  as?: "header" | "div" | "nav" | "footer";
  edge?: "bottom" | "top" | "floating" | "none";
  optical?: ToneGlassOptical;
  sticky?: boolean;
  progressiveBlur?: boolean | "top" | "bottom";
  solid?: boolean;
}

/**
 * Floating or sticky Tier 4 Liquid Glass navigation/header/action bar with Snell bezel refraction,
 * hairline separation, optional progressive scroll-edge blur, and automatic solid fallback.
 */
const ToneGlassBarBase = forwardRef<HTMLElement, ToneGlassBarProps<HTMLElement>>(
  function ToneGlassBar(
    {
      as = "header",
      edge = "bottom",
      optical = "refraction",
      sticky = false,
      progressiveBlur = false,
      solid = false,
      className = "",
      style,
      children,
      ...rest
    },
    ref,
  ) {
    const insideGlass = useContext(ToneGlassSurfaceContext);
    const glassClarity = useAppearanceStore((state) => state.appearance.glassClarity);
    const explicitAttr = (rest as Record<string, unknown>)["data-tone-surface"];
    const isSolid = solid || insideGlass || explicitAttr === "solid" || explicitAttr === "crisp";
    const isFloating = edge === "floating";
    const hostRef = useRef<HTMLElement | null>(null);
    const setRefs = useCallback(
      (node: HTMLElement | null) => {
        hostRef.current = node;
        if (typeof ref === "function") ref(node);
        else if (ref) ref.current = node;
      },
      [ref],
    );
    const frostOptics = useMemo(
      () => resolveToneGlassOptics(clarityToFrost(glassClarity)),
      [glassClarity],
    );
    const optics = useToneLiquidRefraction(hostRef, {
      enabled: !isSolid && (optical === "refraction" || optical === "liquid"),
      tier: "floating",
      variant: "regular",
      optical,
      strength: frostOptics.refractionScale,
      dispersion: frostOptics.dispersionPx,
      blur: frostOptics.svgBlur,
      saturate: frostOptics.saturate,
      shapeKey: isFloating ? "pill" : "bar",
    });
    const Comp = as as ElementType;
    const blurEdge =
      progressiveBlur === true ? (edge === "top" ? "bottom" : "top") : progressiveBlur || null;
    const mergedStyle: CSSProperties | undefined =
      optics.backdropStyle || style ? { ...optics.backdropStyle, ...style } : undefined;

    return (
      <Comp
        ref={setRefs}
        style={mergedStyle}
        data-tone-glass-edge={isFloating ? undefined : "bar"}
        data-tone-glass-tier={!isSolid ? "floating" : undefined}
        data-tone-glass-optical={!isSolid ? optical : undefined}
        className={toneCn(
          isFloating
            ? "tone-glass-floating rounded-[var(--tone-radius-pill)] border"
            : "tone-glass-bar tone-chrome-glass-bar",
          edge === "bottom" && "border-b",
          edge === "top" && "border-t",
          sticky &&
            (edge === "top"
              ? "sticky bottom-0 z-[var(--tone-z-header)]"
              : "sticky top-0 z-[var(--tone-z-header)]"),
          blurEdge && !sticky && "relative",
          className,
        )}
        {...rest}
        data-tone-surface={isSolid ? "solid" : (explicitAttr as string | undefined)}
        data-tone-glass-surface={!isSolid ? "true" : undefined}
      >
        {optics.filterNode}
        <ToneGlassSurfaceContext.Provider value={insideGlass || !isSolid}>
          <ToneGlassTierContext.Provider value={isSolid ? "none" : "floating"}>
            {children}
          </ToneGlassTierContext.Provider>
        </ToneGlassSurfaceContext.Provider>
        {blurEdge && !isSolid && (
          <ToneProgressiveBlur
            edge={blurEdge}
            height={24}
            intensity="subtle"
            className={
              blurEdge === "top"
                ? "pointer-events-none absolute inset-x-0 top-full"
                : "pointer-events-none absolute inset-x-0 bottom-full"
            }
          />
        )}
      </Comp>
    );
  },
);

export const ToneGlassBar = ToneGlassBarBase as <E extends HTMLElement = HTMLElement>(
  props: ToneGlassBarProps<E> & { ref?: Ref<E> },
) => ReactNode;

/* ============================================================================
 * 3. ToneProgressiveBlur — Multi-Stop Progressive Scroll Edge Blur Overlay
 * ============================================================================ */

export type ToneProgressiveBlurEdge = "top" | "bottom" | "left" | "right";
export type ToneProgressiveBlurIntensity = "subtle" | "regular" | "strong";

export interface ToneProgressiveBlurProps extends HTMLAttributes<HTMLDivElement> {
  edge?: ToneProgressiveBlurEdge;
  height?: number | string;
  intensity?: ToneProgressiveBlurIntensity;
  layers?: number;
  sticky?: boolean;
}

const PROGRESSIVE_BLUR_DIR: Record<ToneProgressiveBlurEdge, string> = {
  top: "to bottom",
  bottom: "to top",
  left: "to right",
  right: "to left",
};

const PROGRESSIVE_BLUR_MAX: Record<ToneProgressiveBlurIntensity, number> = {
  subtle: 8,
  regular: 16,
  strong: 26,
};

/**
 * Smooth multi-stop progressive scroll edge blur overlay (`top` / `bottom` / `left` / `right`).
 * Automatically falls back to a zero-fringe canvas fade under `data-tone-surface="solid"` or nested glass.
 */
export function ToneProgressiveBlur({
  edge = "top",
  height = 36,
  intensity = "regular",
  layers = 4,
  sticky = false,
  className = "",
  style,
  ...rest
}: ToneProgressiveBlurProps) {
  const insideGlass = useContext(ToneGlassSurfaceContext);
  const explicitAttr = (rest as Record<string, unknown>)["data-tone-surface"];
  const isSolid = insideGlass || explicitAttr === "solid" || explicitAttr === "crisp";
  const count = Math.max(2, Math.min(6, Math.round(layers)));
  const dir = PROGRESSIVE_BLUR_DIR[edge];
  const sizeValue = typeof height === "number" ? `${height}px` : height;
  const maxBlur = PROGRESSIVE_BLUR_MAX[intensity];
  const veilPct = intensity === "subtle" ? 16 : intensity === "regular" ? 34 : 50;
  const zeroBg = "color-mix(in srgb, var(--tone-canvas-base, var(--tone-bg)) 0%, transparent)";
  const fadeBg = `linear-gradient(${dir}, var(--tone-canvas-base, var(--tone-bg)) 0%, ${zeroBg} 100%)`;
  const veilBg = `linear-gradient(${dir}, color-mix(in srgb, var(--tone-canvas-base, var(--tone-bg)) ${veilPct}%, transparent) 0%, ${zeroBg} 100%)`;

  const layerSteps = Array.from({ length: count }, (_, idx) => idx + 1);

  return (
    <div
      aria-hidden="true"
      data-tone-progressive-blur={edge}
      data-tone-surface={isSolid ? "solid" : undefined}
      className={toneCn(
        "pointer-events-none select-none overflow-hidden",
        sticky
          ? edge === "bottom"
            ? "sticky bottom-0 z-[var(--tone-z-sticky)]"
            : "sticky top-0 z-[var(--tone-z-sticky)]"
          : "relative",
        className,
      )}
      style={{
        ...(edge === "top" || edge === "bottom" ? { height: sizeValue } : { width: sizeValue }),
        ...(isSolid ? { backgroundImage: fadeBg } : {}),
        ...style,
      }}
      {...rest}
    >
      {!isSolid &&
        layerSteps.map((step) => {
          const idx = step - 1;
          const end = Math.round(((count - idx) / count) * 100);
          const hold = Math.max(0, Math.round(((count - idx - 1) / count) * 100));
          const blurPx = Number((maxBlur * (step / count) ** 1.65 * 0.62).toFixed(1));
          const filter = `blur(${blurPx}px)`;
          const mask =
            hold > 0
              ? `linear-gradient(${dir}, #000 0%, #000 ${hold}%, transparent ${end}%)`
              : `linear-gradient(${dir}, #000 0%, transparent ${end}%)`;
          return (
            <div
              key={`${edge}-stop-${step}`}
              data-tone-progressive-blur-layer="true"
              className="absolute inset-0"
              style={{
                backdropFilter: filter,
                WebkitBackdropFilter: filter,
                maskImage: mask,
                WebkitMaskImage: mask,
              }}
            />
          );
        })}
      {!isSolid && (
        <div
          data-tone-progressive-blur-layer="true"
          className="absolute inset-0"
          style={{ backgroundImage: veilBg }}
        />
      )}
    </div>
  );
}

/* ============================================================================
 * 4. ToneFluidTabs & ToneFluidPill — WebGL2 Refracting Lens Pill Switchers
 * ============================================================================ */

export interface ToneFluidTabOption<T extends string = string> {
  value: T;
  label: ReactNode;
  icon?: ReactNode;
  badge?: ReactNode;
  disabled?: boolean;
  title?: string;
  ariaLabel?: string;
  testId?: string;
}

export interface ToneFluidTabsProps<T extends string = string> {
  options: ReadonlyArray<ToneFluidTabOption<T>>;
  value: T;
  onChange: (value: T) => void;
  size?: "xs" | "sm" | "md";
  surface?: "subtle" | "glass" | "solid";
  pillTone?: "surface" | "primary" | "glass";
  fullWidth?: boolean;
  ariaLabel?: string;
  layoutId?: string;
  className?: string;
}

const FLUID_TAB_SIZE_CLASSES = {
  xs: "h-6 px-2 text-2xs gap-1",
  sm: "h-7 px-2.5 text-xs gap-1.5",
  md: "h-8 px-3 text-sm gap-1.5",
} as const;

/**
 * WebGL2 `ToneLiquidLens` + spring-animated (`layoutId`) fluid segmented switcher with
 * full keyboard arrow/Home/End navigation, zero layout shift, and zero-power background gating.
 */
export function ToneFluidTabs<T extends string = string>({
  options,
  value,
  onChange,
  size = "sm",
  surface = "glass",
  pillTone,
  fullWidth = false,
  ariaLabel,
  layoutId,
  className = "",
}: ToneFluidTabsProps<T>) {
  const autoId = useId();
  const groupId = layoutId ?? `tone-fluid-tabs-${autoId}`;
  const motionEnabled = useToneMotionEnabled();
  const [hoveredValue, setHoveredValue] = useState<string | null>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const effectivePillTone = pillTone ?? (surface === "solid" ? "primary" : "glass");
  const isPillShape = surface === "glass";

  const enabledIndices = options
    .map((opt, idx) => (opt.disabled ? -1 : idx))
    .filter((idx) => idx >= 0);
  const hasActive = options.some((opt) => opt.value === value && !opt.disabled);
  const firstEnabledIdx = enabledIndices[0] ?? 0;

  const selectValue = (nextVal: T) => {
    if (nextVal !== value) {
      triggerToneHaptic("selection");
      triggerToneSound("tick");
      onChange(nextVal);
    }
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, currentIdx: number) => {
    if (enabledIndices.length === 0) return;
    let nextIdx: number | null = null;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      const pos = enabledIndices.indexOf(currentIdx);
      nextIdx = enabledIndices[(pos + 1) % enabledIndices.length] ?? null;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      const pos = enabledIndices.indexOf(currentIdx);
      nextIdx = enabledIndices[(pos - 1 + enabledIndices.length) % enabledIndices.length] ?? null;
    } else if (event.key === "Home") {
      nextIdx = enabledIndices[0] ?? null;
    } else if (event.key === "End") {
      nextIdx = enabledIndices[enabledIndices.length - 1] ?? null;
    }
    if (nextIdx !== null) {
      event.preventDefault();
      const target = options[nextIdx];
      if (target && !target.disabled) {
        selectValue(target.value);
        tabRefs.current[nextIdx]?.focus();
      }
    }
  };

  const pillClassName = toneCn(
    "pointer-events-none absolute inset-0 transition-opacity duration-100 [[data-tone-lens-moving='true']_&]:opacity-0",
    isPillShape ? "rounded-[var(--tone-radius-pill)]" : "rounded-[var(--tone-radius-sm)]",
    effectivePillTone === "primary"
      ? "bg-[color-mix(in_srgb,var(--tone-primary)_92%,transparent)] shadow-[inset_0_1px_0_rgba(255,255,255,0.34),var(--tone-shadow-xs)]"
      : "tone-glass-pill-active",
  );

  const content = (
    <LayoutGroup id={groupId}>
      <ToneLiquidLens value={value} disabled={!motionEnabled} />
      {options.map((opt, idx) => {
        const active = opt.value === value;
        const hovered = hoveredValue === opt.value && !active && !opt.disabled;
        const focusable = active || (!hasActive && idx === firstEnabledIdx);
        return (
          <button
            key={opt.value}
            ref={(el) => {
              tabRefs.current[idx] = el;
            }}
            type="button"
            role="tab"
            data-testid={opt.testId}
            title={opt.title}
            aria-label={opt.ariaLabel}
            aria-selected={active}
            tabIndex={opt.disabled ? -1 : focusable ? 0 : -1}
            disabled={opt.disabled}
            onMouseEnter={() => {
              if (!opt.disabled) setHoveredValue(opt.value);
            }}
            onMouseLeave={() => {
              setHoveredValue((prev) => (prev === opt.value ? null : prev));
            }}
            onKeyDown={(event) => handleKeyDown(event, idx)}
            onClick={() => {
              if (!opt.disabled && opt.value !== value) {
                selectValue(opt.value);
              }
            }}
            className={toneCn(
              "tone-pressable tone-focus relative inline-flex items-center justify-center font-medium whitespace-nowrap select-none cursor-[var(--control-cursor,pointer)] transition-colors duration-[var(--tone-dur-micro)]",
              isPillShape ? "rounded-[var(--tone-radius-pill)]" : "rounded-[var(--tone-radius-sm)]",
              fullWidth && "flex-1",
              active
                ? effectivePillTone === "primary"
                  ? "text-[var(--tone-ink-on-primary)]"
                  : "text-[var(--tone-ink)]"
                : "text-[var(--tone-ink-muted)] hover:enabled:text-[var(--tone-ink)]",
              opt.disabled && "cursor-default opacity-45",
              FLUID_TAB_SIZE_CLASSES[size],
            )}
          >
            {hovered &&
              (motionEnabled ? (
                <motion.span
                  layoutId={`${groupId}-hover`}
                  transition={TONE_SPRING_SNAPPY}
                  aria-hidden="true"
                  className={toneCn(
                    "pointer-events-none absolute inset-0 bg-[var(--tone-glass-nested-bg)]",
                    isPillShape
                      ? "rounded-[var(--tone-radius-pill)]"
                      : "rounded-[var(--tone-radius-sm)]",
                  )}
                />
              ) : (
                <span
                  aria-hidden="true"
                  className={toneCn(
                    "pointer-events-none absolute inset-0 bg-[var(--tone-glass-nested-bg)]",
                    isPillShape
                      ? "rounded-[var(--tone-radius-pill)]"
                      : "rounded-[var(--tone-radius-sm)]",
                  )}
                />
              ))}
            {active &&
              (motionEnabled ? (
                <motion.span
                  layoutId={`${groupId}-active`}
                  data-pill-id={`${groupId}-active`}
                  data-tone-glass-highlight=""
                  transition={TONE_SPRING_SNAPPY}
                  aria-hidden="true"
                  className={pillClassName}
                />
              ) : (
                <span
                  data-pill-id={`${groupId}-active`}
                  data-tone-glass-highlight=""
                  aria-hidden="true"
                  className={pillClassName}
                />
              ))}
            <span className="relative z-10 inline-flex min-w-0 items-center gap-1.5">
              {opt.icon}
              <span className="truncate">{opt.label}</span>
              {opt.badge}
            </span>
          </button>
        );
      })}
    </LayoutGroup>
  );

  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      data-tone-glass-host=""
      onMouseLeave={() => setHoveredValue(null)}
      className={toneCn(
        "relative inline-flex items-center gap-0.5 overflow-visible bg-black/[0.055] p-1 select-none dark:bg-white/[0.08]",
        isPillShape ? "rounded-full" : "rounded-[14px]",
        fullWidth && "flex w-full",
        className,
      )}
    >
      {content}
    </div>
  );
}

export interface ToneFluidPillProps extends HTMLAttributes<HTMLElement> {
  as?: "button" | "div" | "span";
  active?: boolean;
  layoutId?: string;
  surface?: "glass" | "subtle" | "primary";
  size?: "xs" | "sm" | "md";
  icon?: ReactNode;
  badge?: ReactNode;
  disabled?: boolean;
}

const FLUID_PILL_SIZES = {
  xs: "h-6 px-2.5 text-2xs gap-1",
  sm: "h-7 px-3 text-xs gap-1.5",
  md: "h-8 px-3.5 text-sm gap-2",
} as const;

/**
 * Tier 3 Liquid Glass capsule lens pill or spring-animated (`layoutId`) filter/status pill.
 */
export const ToneFluidPill = forwardRef<HTMLElement, ToneFluidPillProps>(function ToneFluidPill(
  {
    as,
    active = false,
    layoutId,
    surface = "glass",
    size = "sm",
    icon,
    badge,
    disabled = false,
    className = "",
    onClick,
    onPointerMove,
    onPointerDown,
    onPointerUp,
    onPointerCancel,
    onPointerLeave,
    children,
    ...rest
  },
  ref,
) {
  const motionEnabled = useToneMotionEnabled();
  const resolvedTag = as ?? (onClick ? "button" : "div");
  const isButton = resolvedTag === "button";
  const isGlass = surface !== "primary";
  const glint = useToneGlassGlint(isGlass && Boolean(onClick) && !disabled, { mode: "both" });
  const Comp = resolvedTag as ElementType;

  return (
    <Comp
      ref={ref}
      type={isButton ? "button" : undefined}
      disabled={isButton ? disabled : undefined}
      onClick={disabled ? undefined : onClick}
      onPointerMove={(event: ReactPointerEvent<HTMLElement>) => {
        glint.onPointerMove(event);
        onPointerMove?.(event);
      }}
      onPointerDown={(event: ReactPointerEvent<HTMLElement>) => {
        glint.onPointerDown(event);
        onPointerDown?.(event);
      }}
      onPointerUp={(event: ReactPointerEvent<HTMLElement>) => {
        glint.onPointerUp(event);
        onPointerUp?.(event);
      }}
      onPointerCancel={(event: ReactPointerEvent<HTMLElement>) => {
        glint.onPointerCancel(event);
        onPointerCancel?.(event);
      }}
      onPointerLeave={(event: ReactPointerEvent<HTMLElement>) => {
        glint.onPointerLeave(event);
        onPointerLeave?.(event);
      }}
      data-tone-glass-surface={isGlass ? "true" : undefined}
      data-tone-glass-tier="lens"
      className={toneCn(
        "relative inline-flex items-center justify-center rounded-[var(--tone-radius-pill)] font-medium whitespace-nowrap select-none",
        isButton && "tone-focus cursor-[var(--control-cursor,pointer)]",
        surface === "primary" || (active && surface === "subtle")
          ? layoutId
            ? "border border-transparent text-[var(--tone-ink-on-primary)]"
            : "border border-[color-mix(in_srgb,var(--tone-primary)_80%,rgba(255,255,255,0.42))] bg-[color-mix(in_srgb,var(--tone-primary)_90%,transparent)] text-[var(--tone-ink-on-primary)] shadow-[inset_0_1px_0_rgba(255,255,255,0.34),var(--tone-shadow-xs)]"
          : active
            ? "tone-glass-lens border border-[var(--tone-border-strong)] text-[var(--tone-ink)]"
            : surface === "glass"
              ? "tone-glass-lens border text-[var(--tone-ink)]"
              : "tone-glass-vessel border text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]",
        onClick && !disabled && "tone-glass-interactive tone-pressable",
        disabled && "cursor-default opacity-45",
        FLUID_PILL_SIZES[size],
        className,
      )}
      {...rest}
    >
      {active &&
        layoutId &&
        (motionEnabled ? (
          <motion.span
            layoutId={layoutId}
            transition={TONE_SPRING_SNAPPY}
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 rounded-[var(--tone-radius-pill)] bg-[color-mix(in_srgb,var(--tone-primary)_90%,transparent)] shadow-[inset_0_1px_0_rgba(255,255,255,0.34),var(--tone-shadow-xs)]"
          />
        ) : (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 rounded-[var(--tone-radius-pill)] bg-[var(--tone-primary)] shadow-[var(--tone-shadow-xs)]"
          />
        ))}
      <span className="relative z-10 inline-flex min-w-0 items-center gap-1.5">
        {icon && <span className="shrink-0">{icon}</span>}
        <span className="inline-flex min-w-0 items-center gap-1.5">{children}</span>
        {badge && <span className="shrink-0">{badge}</span>}
      </span>
    </Comp>
  );
});

/* ============================================================================
 * 5. ToneFluidToolbar — Floating Tier 4 Liquid Glass Pill Action Bar
 * ============================================================================ */

export interface ToneFluidToolbarProps {
  open?: boolean;
  position?: "floating-bottom" | "sticky-bottom" | "inline";
  label?: ReactNode;
  count?: number;
  icon?: ReactNode;
  onClear?: () => void;
  clearLabel?: string;
  ariaLabel?: string;
  className?: string;
  children?: ReactNode;
}

/**
 * Floating Tier 4 Liquid Glass pill action bar for quick actions, selection toolbars,
 * and unsaved-changes / apply-config confirmation bars.
 */
export function ToneFluidToolbar({
  open = true,
  position = "inline",
  label,
  count,
  icon,
  onClear,
  clearLabel = "关闭",
  ariaLabel,
  className = "",
  children,
}: ToneFluidToolbarProps) {
  const motionEnabled = useToneMotionEnabled();
  const posClass =
    position === "floating-bottom"
      ? "fixed bottom-[calc(1.25rem+var(--tone-safe-bottom))] left-1/2 z-[var(--tone-z-dock)] -translate-x-1/2"
      : position === "sticky-bottom"
        ? "sticky bottom-3 z-[var(--tone-z-dock)] mx-auto flex justify-center"
        : "inline-flex";

  const body = (
    <ToneGlassSurface
      role="toolbar"
      aria-label={ariaLabel}
      tier="floating"
      variant="elevated"
      rounded="pill"
      interactive={motionEnabled}
      className="tone-floating-bar inline-flex flex-wrap items-center gap-2 px-3 py-1.5 text-xs text-[var(--tone-ink)]"
    >
      {(count !== undefined || icon || label) && (
        <span className="inline-flex items-center gap-1.5 pr-1 font-medium text-[var(--tone-ink)]">
          {count !== undefined && (
            <span className="tone-tabular inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-[var(--tone-primary)] px-1.5 text-2xs font-semibold text-[var(--tone-ink-on-primary)]">
              {count}
            </span>
          )}
          {icon && <span className="shrink-0 text-[var(--tone-ink-secondary)]">{icon}</span>}
          {label && <span>{label}</span>}
        </span>
      )}
      {children}
      {onClear && (
        <button
          type="button"
          aria-label={clearLabel}
          onClick={onClear}
          className="tone-pressable tone-focus inline-flex h-6 w-6 cursor-[var(--control-cursor,pointer)] items-center justify-center rounded-full border-0 bg-transparent text-[var(--tone-ink-muted)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
        >
          <X size={13} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        </button>
      )}
    </ToneGlassSurface>
  );

  if (!motionEnabled) {
    if (!open) return null;
    return <div className={toneCn(posClass, className)}>{body}</div>;
  }

  return (
    <AnimatePresence initial={false}>
      {open && (
        <motion.div
          key="tone-fluid-toolbar"
          initial={{ opacity: 0, y: 12, scale: 0.96 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={{
            opacity: 0,
            y: 8,
            scale: 0.97,
            transition: TONE_EXIT_TRANSITION,
          }}
          transition={TONE_SPRING_SNAPPY}
          className={toneCn(posClass, className)}
        >
          {body}
        </motion.div>
      )}
    </AnimatePresence>
  );
}

/* ============================================================================
 * 6. TonePortal & ToneKbd — Clean Overlay Portal & Crystal Keycap
 * ============================================================================ */

export const TonePortalContext = createContext<HTMLElement | null>(null);

export function TonePortalProvider({
  container = null,
  children,
}: {
  container?: HTMLElement | null;
  children: ReactNode;
}) {
  return <TonePortalContext.Provider value={container}>{children}</TonePortalContext.Provider>;
}

export interface TonePortalProps {
  container?: HTMLElement | null;
  disabled?: boolean;
  children: ReactNode;
}

/** Escapes ancestor `overflow-hidden` and `transform` stacking contexts cleanly. */
export function TonePortal({ container, disabled = false, children }: TonePortalProps) {
  const contextContainer = useContext(TonePortalContext);
  if (disabled || typeof document === "undefined") {
    return <>{children}</>;
  }
  const target = container ?? contextContainer ?? document.body;
  return createPortal(children, target);
}

export interface ToneKbdProps extends HTMLAttributes<HTMLElement> {
  inverted?: boolean;
  style?: CSSProperties;
}

/** Crisp Tier 3 Liquid Glass shortcut keycap (`--tone-font-kbd` + `.tone-tabular`). */
export const ToneKbd = forwardRef<HTMLElement, ToneKbdProps>(function ToneKbd(
  { children, inverted = false, className = "", style, ...rest },
  ref,
) {
  return (
    <kbd
      ref={ref}
      style={{ fontFamily: "var(--tone-font-kbd)", ...style }}
      className={toneCn(
        "tone-tabular inline-flex h-5 min-w-5 items-center justify-center rounded-[var(--tone-radius-xs)] border px-1.5 text-2xs leading-none font-medium whitespace-nowrap select-none",
        inverted
          ? "border-current/25 bg-current/12 text-current"
          : "tone-glass-lens text-[var(--tone-ink-secondary)]",
        className,
      )}
      {...rest}
    >
      {children}
    </kbd>
  );
});
