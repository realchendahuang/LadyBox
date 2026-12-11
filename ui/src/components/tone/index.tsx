"use client";

import { X } from "lucide-react";
import { AnimatePresence, LayoutGroup, motion } from "motion/react";
import {
  type CSSProperties,
  type ElementType,
  forwardRef,
  type HTMLAttributes,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  type Ref,
  useContext,
  useId,
  useState,
} from "react";
import {
  resolveToneTransition,
  TONE_DURATIONS,
  TONE_EASE_DRAWER,
  TONE_EASE_OUT,
  TONE_ENTER_TRANSITION,
  TONE_ERROR_SHAKE,
  TONE_EXIT_TRANSITION,
  TONE_INSTANT_TRANSITION,
  TONE_PAGE_ENTER_TRANSITION,
  TONE_PAGE_EXIT_TRANSITION,
  TONE_PAGE_TRAVEL,
  TONE_PRESS,
  TONE_REDUCED_TRANSITION,
  TONE_SPRING_FLUID,
  TONE_SPRING_GENTLE,
  TONE_SPRING_SNAPPY,
  TONE_SPRING_TACTILE,
  TONE_STAGGER,
  ToneMotionRoot,
  type ToneMotionMode,
  toneStaggerDelay,
} from "../../motion";
import { useAppearanceStore } from "../../stores/appearance";
import {
  type ToneGlassClarity,
  type ToneGlassOptical,
  type ToneGlassPreset,
  type ToneGlassRadius,
  ToneGlassSurfaceContext,
  type ToneGlassTier,
  ToneGlassTierContext,
  type ToneGlassVariant,
  ToneProgressiveBlur,
  useToneGlassGlint,
} from "./glass";
import {
  TONE_ICON_STROKE,
  toneCn,
  triggerToneHaptic,
  triggerToneSound,
  useToneMotionEnabled,
} from "./utils";

/* ============================================================================
 * 1. L0 Foundation — Utils, Motion, Portal, Icons, Presence & Pure CSS Glass
 * ============================================================================ */

export {
  resolveToneTransition,
  TONE_DURATIONS,
  TONE_EASE_DRAWER,
  TONE_EASE_OUT,
  TONE_ENTER_TRANSITION,
  TONE_ERROR_SHAKE,
  TONE_EXIT_TRANSITION,
  TONE_INSTANT_TRANSITION,
  TONE_PAGE_ENTER_TRANSITION,
  TONE_PAGE_EXIT_TRANSITION,
  TONE_PAGE_TRAVEL,
  TONE_PRESS,
  TONE_REDUCED_TRANSITION,
  TONE_SPRING_FLUID,
  TONE_SPRING_GENTLE,
  TONE_SPRING_SNAPPY,
  TONE_SPRING_TACTILE,
  TONE_STAGGER,
  ToneMotionRoot,
  type ToneMotionMode,
  toneStaggerDelay,
};

export * from "./utils";
export * from "./visual-viewport";
export * from "./portal";
export * from "./icon";
export * from "./presence";
export * from "./glass";

/* ============================================================================
 * 2. L1 Overlays (All with Built-in LadyBox Native Browser Overlay Mask)
 * ============================================================================ */

export * from "./dialog";
export * from "./confirm-dialog";
export * from "./sheet";
export * from "./popover";
export * from "./dropdown-menu";
export * from "./context-menu";
export * from "./tooltip";
export * from "./select";
export * from "./combobox";
export * from "./command-dialog";
export * from "./toaster";
export * from "./shortcut-sheet";

/* ============================================================================
 * 3. L1 Forms, Controls & Navigation Primitives
 * ============================================================================ */

export * from "./button";
export * from "./stateful-button";
export * from "./card";
export * from "./segmented-control";
export * from "./slider";
export * from "./switch";
export * from "./input";
export * from "./textarea";
export * from "./number-field";
export * from "./copy-button";
export * from "./tabs";
export * from "./collapsible";
export * from "./accordion";
export * from "./kbd";
export * from "./separator";
export * from "./label";
export * from "./field";
export * from "./color-picker";
export * from "./file-dropzone";
export * from "./density-toggle";
export * from "./font-size-control";

/* ============================================================================
 * 4. L1–L3 Feedback, Data Display, Charts, Diff Viewer & Vertical Kits
 * ============================================================================ */

export * from "./alert";
export * from "./banner";
export * from "./badge";
export * from "./spinner";
export * from "./skeleton";
export * from "./empty-state";
export * from "./status-view";
export * from "./progress";
export * from "./progress-ring";
export * from "./meter";
export * from "./rolling-number";
export * from "./kpi-card";
export * from "./table";
export * from "./scroll-area";
export * from "./code-block";
export * from "./descriptions";
export * from "./stepper";
export * from "./charts";
export * from "./diff-viewer";
export * from "./shells";
export * from "./fluid";
export * from "./page-transition";
export * from "./split-pane";

/* ============================================================================
 * 5. Pure-CSS Transition Compatibility Layer (Zero WebGL2)
 *    Thin wrappers preserving non-WebGL2 LadyBox consumer signatures until
 *    Wave 2 completes migration to canonical Tone v12 primitives.
 * ============================================================================ */

export function useInsideToneGlass(): boolean {
  return useContext(ToneGlassSurfaceContext);
}

export type ToneGlassSurfaceRadius = ToneGlassRadius;

const GLASS_TIER_CLASSES: Record<ToneGlassTier, string> = {
  substrate: "tone-glass-substrate",
  vessel: "tone-glass-vessel",
  lens: "tone-glass-floating",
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

export interface ToneGlassSurfaceProps<
  E extends HTMLElement = HTMLDivElement,
> extends HTMLAttributes<E> {
  as?: "div" | "nav" | "header" | "section" | "aside" | "footer";
  tier?: ToneGlassTier;
  variant?: ToneGlassVariant;
  preset?: ToneGlassPreset;
  rounded?: ToneGlassSurfaceRadius;
  /** @deprecated Legacy optical layer prop retained as a pure-CSS no-op. */
  optical?: ToneGlassOptical;
  frost?: number;
  interactive?: boolean;
  specularGlint?: boolean;
  solid?: boolean;
}

const ToneGlassSurfaceBase = forwardRef<HTMLElement, ToneGlassSurfaceProps<HTMLElement>>(
  function ToneGlassSurface(
    {
      as = "div",
      tier,
      variant = "regular",
      preset: _preset,
      rounded = "xl",
      optical: _optical,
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
    void _preset;
    void _optical;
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
    const resolvedFrost = frost ?? CLARITY_TO_FROST[glassClarity ?? "regular"] ?? 33;
    const glint = useToneGlassGlint(
      (interactive || resolvedTier === "lens") && specularGlint && !isSolid,
      { mode: "both" },
    );
    const Comp = as as ElementType;
    const surfaceClass = tier ? GLASS_TIER_CLASSES[tier] : GLASS_VARIANT_CLASSES[variant];
    const mergedStyle: CSSProperties = {
      ...(isSolid ? {} : ({ "--tone-glass-frost": String(resolvedFrost) } as CSSProperties)),
      ...style,
    };

    const body = (
      <ToneGlassTierContext.Provider value={isSolid ? "none" : resolvedTier}>
        {children}
      </ToneGlassTierContext.Provider>
    );

    return (
      <Comp
        ref={ref}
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
          isSolid ? "border-[var(--tone-border)] bg-[var(--tone-bg-surface)]" : surfaceClass,
          GLASS_RADIUS_CLASSES[rounded],
          (interactive || resolvedTier === "lens") && !isSolid && "tone-glass-interactive",
          className,
        )}
        {...rest}
        data-tone-glass-tier={!isSolid ? resolvedTier : undefined}
        data-tone-surface={isSolid ? "solid" : (explicitAttr as string | undefined)}
        data-tone-glass-surface={!isSolid && !isContainerTier ? "true" : undefined}
      >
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
  /** @deprecated Legacy optical layer prop retained as a pure-CSS no-op. */
  optical?: ToneGlassOptical;
  sticky?: boolean;
  progressiveBlur?: boolean | "top" | "bottom";
  solid?: boolean;
}

const ToneGlassBarBase = forwardRef<HTMLElement, ToneGlassBarProps<HTMLElement>>(
  function ToneGlassBar(
    {
      as = "header",
      edge = "bottom",
      optical: _optical,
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
    void _optical;
    const insideGlass = useContext(ToneGlassSurfaceContext);
    const explicitAttr = (rest as Record<string, unknown>)["data-tone-surface"];
    const isSolid = solid || insideGlass || explicitAttr === "solid" || explicitAttr === "crisp";
    const isFloating = edge === "floating";
    const Comp = as as ElementType;
    const blurEdge =
      progressiveBlur === true ? (edge === "top" ? "bottom" : "top") : progressiveBlur || null;

    return (
      <Comp
        ref={ref}
        style={style}
        data-tone-glass-edge={isFloating ? undefined : "bar"}
        data-tone-glass-tier={!isSolid ? "floating" : undefined}
        className={toneCn(
          isSolid
            ? "border-[var(--tone-border)] bg-[var(--tone-bg-surface)]"
            : isFloating
              ? "tone-glass-floating rounded-[var(--tone-radius-pill)] border"
              : "tone-glass-bar",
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
  xs: "h-6 px-2 text-xs gap-1",
  sm: "h-7 px-2.5 text-xs gap-1.5",
  md: "h-8 px-3 text-sm gap-1.5",
} as const;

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
  const tabRefs: Array<HTMLButtonElement | null> = [];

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
        tabRefs[nextIdx]?.focus();
      }
    }
  };

  const pillClassName = toneCn(
    "pointer-events-none absolute inset-0 transition-opacity duration-100",
    isPillShape ? "rounded-[var(--tone-radius-pill)]" : "rounded-[var(--tone-radius-sm)]",
    effectivePillTone === "primary"
      ? "bg-[var(--tone-primary)] shadow-[var(--tone-shadow-xs)]"
      : "tone-glass-pill-active bg-[var(--tone-control-thumb)]",
  );

  return (
    <LayoutGroup id={groupId}>
      <div
        role="tablist"
        aria-label={ariaLabel}
        onMouseLeave={() => setHoveredValue(null)}
        className={toneCn(
          "relative inline-flex items-center gap-0.5 overflow-visible bg-[var(--tone-control-track)] p-1 select-none",
          isPillShape ? "rounded-full" : "rounded-[var(--tone-radius-md)]",
          fullWidth && "flex w-full",
          className,
        )}
      >
        {options.map((opt, idx) => {
          const active = opt.value === value;
          const hovered = hoveredValue === opt.value && !active && !opt.disabled;
          const focusable = active || (!hasActive && idx === firstEnabledIdx);
          return (
            <button
              key={opt.value}
              ref={(el) => {
                tabRefs[idx] = el;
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
                "tone-pressable tone-focus relative inline-flex cursor-[var(--control-cursor,pointer)] items-center justify-center font-medium whitespace-nowrap transition-colors duration-[var(--tone-dur-micro)] select-none",
                isPillShape
                  ? "rounded-[var(--tone-radius-pill)]"
                  : "rounded-[var(--tone-radius-sm)]",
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
                      "pointer-events-none absolute inset-0 bg-[var(--tone-bg-hover)]",
                      isPillShape
                        ? "rounded-[var(--tone-radius-pill)]"
                        : "rounded-[var(--tone-radius-sm)]",
                    )}
                  />
                ) : (
                  <span
                    aria-hidden="true"
                    className={toneCn(
                      "pointer-events-none absolute inset-0 bg-[var(--tone-bg-hover)]",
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
                    transition={TONE_SPRING_SNAPPY}
                    aria-hidden="true"
                    className={pillClassName}
                  />
                ) : (
                  <span
                    data-pill-id={`${groupId}-active`}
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
      </div>
    </LayoutGroup>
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
  xs: "h-6 px-2.5 text-xs gap-1",
  sm: "h-7 px-3 text-xs gap-1.5",
  md: "h-8 px-3.5 text-sm gap-2",
} as const;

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
      data-tone-glass-tier="floating"
      className={toneCn(
        "relative inline-flex items-center justify-center rounded-[var(--tone-radius-pill)] font-medium whitespace-nowrap select-none",
        isButton && "tone-focus cursor-[var(--control-cursor,pointer)]",
        surface === "primary" || (active && surface === "subtle")
          ? layoutId
            ? "border border-transparent text-[var(--tone-ink-on-primary)]"
            : "border border-transparent bg-[var(--tone-primary)] text-[var(--tone-ink-on-primary)] shadow-[var(--tone-shadow-xs)]"
          : active
            ? "tone-glass-floating border border-[var(--tone-border-strong)] text-[var(--tone-ink)]"
            : surface === "glass"
              ? "tone-glass-floating border text-[var(--tone-ink)]"
              : "border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]",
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
            className="pointer-events-none absolute inset-0 rounded-[var(--tone-radius-pill)] bg-[var(--tone-primary)] shadow-[var(--tone-shadow-xs)]"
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
            <span className="tone-tabular inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-[var(--tone-primary)] px-1.5 text-xs font-semibold text-[var(--tone-ink-on-primary)]">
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
