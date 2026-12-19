"use client";

import { Loader2 } from "lucide-react";
import { motion } from "motion/react";
import * as React from "react";
import { resolveToneTransition, TONE_SPRING_SNAPPY } from "../../motion";
import { ToneGlassSwap, useToneGlassContext } from "./glass";
import { useToneMotionMode } from "./portal";
import { toneCn, triggerToneSound } from "./utils";

export interface ToneButtonGroupContextValue {
  attached: boolean;
  orientation: "horizontal" | "vertical";
  cohesion?: boolean;
  variant?: "clear" | "tinted";
  groupId?: string;
  hoveredId?: string | null;
  setHoveredId?: (id: string | null) => void;
}

export const ToneButtonGroupContext = React.createContext<ToneButtonGroupContextValue | null>(null);

export type ToneButtonVariant =
  | "primary"
  | "secondary"
  | "ghost"
  | "destructive"
  | "link"
  | "accent";
export type ToneButtonSize = "xs" | "sm" | "md" | "lg" | "icon" | "icon-sm" | "icon-lg";

export function getToneButtonVariantClass(
  variant: ToneButtonVariant = "primary",
  options: { inAttachedGroup?: boolean; isInsideFloating?: boolean } = {},
): string {
  const { inAttachedGroup = false, isInsideFloating = false } = options;
  if (inAttachedGroup) {
    const groupMap: Record<ToneButtonVariant, string> = {
      primary:
        "tone-pressable border-transparent bg-[var(--tone-primary)] text-[var(--tone-ink-on-primary)] font-semibold hover:bg-[var(--tone-primary-hover)]",
      accent:
        "tone-pressable border-transparent bg-[var(--tone-accent-solid)] text-[var(--tone-ink-on-accent)] font-semibold hover:bg-[var(--tone-accent-solid-hover)]",
      secondary:
        "tone-pressable border-transparent bg-transparent text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]",
      ghost:
        "tone-pressable border-transparent bg-transparent shadow-none text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]",
      destructive:
        "tone-pressable border-transparent bg-transparent shadow-none text-[var(--tone-danger-ink)] hover:bg-[var(--tone-danger-soft)]",
      link: "border-transparent bg-transparent shadow-none text-[var(--tone-accent-ink)] underline-offset-4 transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)] hover:underline px-1",
    };
    return groupMap[variant];
  }
  const standaloneMap: Record<ToneButtonVariant, string> = {
    primary:
      "tone-pressable tone-bevel-cta border-transparent bg-[var(--tone-primary)] text-[var(--tone-ink-on-primary)] shadow-[var(--tone-bevel-primary)] hover:bg-[var(--tone-primary-hover)] active:bg-[var(--tone-primary-active)] active:shadow-[var(--tone-bevel-pressed)]",
    accent:
      "tone-pressable tone-bevel-cta border-transparent bg-[var(--tone-accent-solid)] text-[var(--tone-ink-on-accent)] shadow-[var(--tone-bevel-solid)] hover:bg-[var(--tone-accent-solid-hover)] active:bg-[var(--tone-accent-active)] active:shadow-[var(--tone-bevel-pressed)]",
    secondary: isInsideFloating
      ? "tone-pressable border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink)] hover:bg-[var(--tone-bg-hover)]"
      : "tone-pressable border-[var(--tone-border-strong)] bg-[var(--tone-secondary)] text-[var(--tone-ink-on-secondary)] hover:bg-[var(--tone-secondary-hover)] active:bg-[var(--tone-bg-active)]",
    ghost:
      "tone-pressable bg-transparent text-[var(--tone-ink-secondary)] border-transparent shadow-none hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]",
    destructive:
      "tone-pressable tone-bevel-cta border-transparent bg-[var(--tone-danger-solid)] text-[var(--tone-ink-on-danger)] shadow-[var(--tone-bevel-solid)] hover:bg-[var(--tone-danger-solid-hover)] active:shadow-[var(--tone-bevel-pressed)]",
    link: "tone-link bg-transparent text-[var(--tone-accent-ink)] border-transparent shadow-none px-1 transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)]",
  };
  return standaloneMap[variant];
}

export interface ToneButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ToneButtonVariant;
  size?: ToneButtonSize;
  loading?: boolean;
  /** Play opt-in micro-acoustic cue when sound effects are enabled. */
  sound?: boolean;
  /** Optional key that animates label transitions with `ToneGlassSwap`. */
  swapKey?: string | number;
  /** @deprecated Compatibility prop kept as a no-op. */
  backdropRef?: React.RefObject<HTMLElement | null>;
  /** @deprecated Compatibility prop kept as a no-op. */
  cohesion?: boolean;
  /** Render a custom host element (e.g. `<a>` or router `<Link>`) with ToneButton styling. */
  render?: React.ReactElement<Record<string, unknown>>;
}

export const ToneButton = React.forwardRef<HTMLButtonElement, ToneButtonProps>(function ToneButton(
  {
    variant = "primary",
    size = "md",
    loading = false,
    disabled = false,
    sound = true,
    swapKey,
    backdropRef: _backdropRef,
    cohesion: _cohesion,
    render,
    type = "button",
    className = "",
    style,
    onClick,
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
  void _backdropRef;
  void _cohesion;
  const btnId = React.useId();
  const motionMode = useToneMotionMode();
  const glassCtx = useToneGlassContext();
  const groupCtx = React.useContext(ToneButtonGroupContext);
  const inAttachedGroup = Boolean(groupCtx?.attached);
  const ariaPressed = rest["aria-pressed"];
  const dataActive = (rest as Record<string, unknown>)["data-active"];
  const isGroupActive =
    inAttachedGroup &&
    (ariaPressed === true ||
      ariaPressed === "true" ||
      dataActive === "" ||
      dataActive === true ||
      dataActive === "true");
  const springTx = resolveToneTransition(TONE_SPRING_SNAPPY, motionMode);
  const isDisabled = disabled || loading;
  const resolvedVariant = variant;
  const isIconSize = size === "icon" || size === "icon-sm" || size === "icon-lg";

  const sizeClass: Record<ToneButtonSize, string> = inAttachedGroup
    ? {
        xs: "h-[calc(var(--tone-control-h-sm)-6px)] px-2.5 text-[length:var(--tone-text-sm)] gap-1 rounded-[var(--tone-radius-sm)] [&_svg]:size-3",
        sm: "h-[calc(var(--tone-control-h-sm)-4px)] px-3 text-[length:var(--tone-text-sm)] gap-1.5 rounded-[var(--tone-radius-sm)] [&_svg]:size-3.5",
        md: "h-[calc(var(--tone-control-h-md)-4px)] px-3.5 text-[length:var(--tone-text-caption)] gap-1.5 rounded-[var(--tone-radius-sm)] [&_svg]:size-[15px]",
        lg: "h-[calc(var(--tone-control-h-lg)-4px)] px-4.5 text-[length:var(--tone-text-base)] gap-2 rounded-[var(--tone-radius-md)] [&_svg]:size-[18px]",
        icon: "h-[calc(var(--tone-control-h-md)-4px)] w-[calc(var(--tone-control-h-md)-4px)] p-0 rounded-[var(--tone-radius-sm)] [&_svg]:size-4",
        "icon-sm":
          "h-[calc(var(--tone-control-h-sm)-4px)] w-[calc(var(--tone-control-h-sm)-4px)] p-0 rounded-[var(--tone-radius-sm)] [&_svg]:size-3.5",
        "icon-lg":
          "h-[calc(var(--tone-control-h-lg)-4px)] w-[calc(var(--tone-control-h-lg)-4px)] p-0 rounded-[var(--tone-radius-md)] [&_svg]:size-[18px]",
      }
    : {
        xs: "h-[calc(var(--tone-control-h-sm)-4px)] px-2.5 text-[length:var(--tone-text-sm)] gap-1 rounded-[var(--tone-radius-sm)] [&_svg]:size-3",
        sm: "h-[var(--tone-control-h-sm)] px-3 text-[length:var(--tone-text-sm)] gap-1.5 rounded-[var(--tone-radius-md)] [&_svg]:size-3.5",
        md: "h-[var(--tone-control-h-md)] px-4 text-[length:var(--tone-text-caption)] gap-1.5 rounded-[var(--tone-radius-md)] [&_svg]:size-[15px]",
        lg: "h-[var(--tone-control-h-lg)] px-5 text-[length:var(--tone-text-base)] gap-2 rounded-[var(--tone-radius-md)] [&_svg]:size-[18px]",
        icon: "h-[var(--tone-control-h-md)] w-[var(--tone-control-h-md)] p-0 rounded-[var(--tone-radius-md)] [&_svg]:size-4",
        "icon-sm":
          "h-[var(--tone-control-h-sm)] w-[var(--tone-control-h-sm)] p-0 rounded-[var(--tone-radius-md)] [&_svg]:size-3.5",
        "icon-lg":
          "h-[var(--tone-control-h-lg)] w-[var(--tone-control-h-lg)] p-0 rounded-[var(--tone-radius-md)] [&_svg]:size-[18px]",
      };

  const resolvedVariantClass = getToneButtonVariantClass(resolvedVariant, {
    inAttachedGroup,
    isInsideFloating: glassCtx.isInsideFloating,
  });

  const handleClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    if (isDisabled) {
      e.preventDefault();
      return;
    }
    if (sound) {
      if (resolvedVariant === "primary" || resolvedVariant === "accent") {
        triggerToneSound("tick");
      } else if (resolvedVariant === "destructive") {
        triggerToneSound("pop");
      }
    }
    onClick?.(e);
  };

  const showGroupThumb =
    inAttachedGroup &&
    isGroupActive &&
    (resolvedVariant === "ghost" || resolvedVariant === "secondary");

  const showGroupHover =
    inAttachedGroup &&
    Boolean(groupCtx?.groupId) &&
    groupCtx?.hoveredId === btnId &&
    !showGroupThumb &&
    !isDisabled &&
    resolvedVariant !== "primary" &&
    resolvedVariant !== "accent";

  const groupActiveClass = showGroupThumb
    ? "border-transparent bg-transparent text-[var(--tone-ink)]"
    : "";

  const groupRadiusClass =
    size === "lg" || size === "icon-lg"
      ? "rounded-[var(--tone-radius-md)]"
      : "rounded-[var(--tone-radius-sm)]";

  const mergedClassName = toneCn(
    "tone-focus relative inline-flex items-center justify-center border font-medium whitespace-nowrap select-none [&_svg]:shrink-0",
    isIconSize && resolvedVariant !== "link" && "tone-press-icon",
    !isIconSize && resolvedVariant !== "link" && "tone-btn-optical",
    isDisabled ? "cursor-not-allowed opacity-50" : "cursor-pointer",
    sizeClass[size],
    resolvedVariantClass,
    groupActiveClass,
    className,
  );

  const mergedStyle: React.CSSProperties = {
    fontFamily: "var(--tone-font-sans)",
    ...style,
  };

  const renderedChildren =
    swapKey !== undefined ? <ToneGlassSwap swapKey={swapKey}>{children}</ToneGlassSwap> : children;

  const content = (
    <>
      {showGroupHover && groupCtx?.groupId && (
        <motion.span
          layoutId={`${groupCtx.groupId}-hover`}
          layoutDependency={groupCtx.hoveredId}
          transition={springTx}
          aria-hidden="true"
          className={toneCn(
            "pointer-events-none absolute inset-0 bg-[var(--tone-bg-hover)]",
            groupRadiusClass,
          )}
        />
      )}
      {showGroupThumb && groupCtx?.groupId && (
        <motion.span
          layoutId={`${groupCtx.groupId}-active`}
          transition={springTx}
          aria-hidden="true"
          className={toneCn(
            "pointer-events-none absolute inset-0 border border-[var(--tone-control-thumb-border)] bg-[var(--tone-control-thumb)] shadow-[var(--tone-control-thumb-shadow)]",
            groupRadiusClass,
          )}
        />
      )}
      <span
        className={toneCn(
          "tone-btn-label relative z-10 inline-flex w-full min-w-0 items-center [justify-content:inherit] gap-[inherit]",
          loading && "invisible",
        )}
      >
        {renderedChildren}
      </span>
      {loading && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 flex items-center justify-center"
        >
          <Loader2
            size={size === "xs" ? 12 : size === "lg" || size === "icon-lg" ? 16 : 14}
            strokeWidth={1.5}
            absoluteStrokeWidth
            className="tone-spinner shrink-0"
          />
        </span>
      )}
    </>
  );

  const handleMouseEnter = (e: React.MouseEvent<HTMLButtonElement>) => {
    if (inAttachedGroup && !isDisabled) {
      groupCtx?.setHoveredId?.(btnId);
    }
    rest.onMouseEnter?.(e);
  };

  if (render && React.isValidElement(render)) {
    const renderProps = render.props as Record<string, unknown>;
    const resolvedChildren =
      renderProps.children !== undefined ? (renderProps.children as React.ReactNode) : content;
    return React.cloneElement(render, {
      ...rest,
      ref,
      "data-slot": "button",
      "data-tone-variant": resolvedVariant,
      "data-variant": resolvedVariant,
      "data-size": size,
      "data-loading": loading ? "true" : undefined,
      "data-disabled": isDisabled ? "true" : undefined,
      "aria-busy": loading || undefined,
      "aria-disabled": isDisabled || undefined,
      style: { ...mergedStyle, ...(renderProps.style as React.CSSProperties | undefined) },
      className: toneCn(mergedClassName, renderProps.className as string | undefined),
      onClick: (e: React.MouseEvent<HTMLButtonElement>) => {
        handleClick(e);
        if (typeof renderProps.onClick === "function") {
          (renderProps.onClick as (ev: React.MouseEvent<HTMLButtonElement>) => void)(e);
        }
      },
      onPointerMove: (e: React.PointerEvent<HTMLButtonElement>) => {
        onPointerMove?.(e);
        if (typeof renderProps.onPointerMove === "function") {
          (renderProps.onPointerMove as (ev: React.PointerEvent<HTMLButtonElement>) => void)(e);
        }
      },
      onPointerDown: (e: React.PointerEvent<HTMLButtonElement>) => {
        onPointerDown?.(e);
        if (typeof renderProps.onPointerDown === "function") {
          (renderProps.onPointerDown as (ev: React.PointerEvent<HTMLButtonElement>) => void)(e);
        }
      },
      onPointerUp: (e: React.PointerEvent<HTMLButtonElement>) => {
        onPointerUp?.(e);
        if (typeof renderProps.onPointerUp === "function") {
          (renderProps.onPointerUp as (ev: React.PointerEvent<HTMLButtonElement>) => void)(e);
        }
      },
      onPointerCancel: (e: React.PointerEvent<HTMLButtonElement>) => {
        onPointerCancel?.(e);
        if (typeof renderProps.onPointerCancel === "function") {
          (renderProps.onPointerCancel as (ev: React.PointerEvent<HTMLButtonElement>) => void)(e);
        }
      },
      onPointerLeave: (e: React.PointerEvent<HTMLButtonElement>) => {
        onPointerLeave?.(e);
        if (typeof renderProps.onPointerLeave === "function") {
          (renderProps.onPointerLeave as (ev: React.PointerEvent<HTMLButtonElement>) => void)(e);
        }
      },
      onKeyDown: (e: React.KeyboardEvent<HTMLButtonElement>) => {
        onKeyDown?.(e);
        if (typeof renderProps.onKeyDown === "function") {
          (renderProps.onKeyDown as (ev: React.KeyboardEvent<HTMLButtonElement>) => void)(e);
        }
      },
      onKeyUp: (e: React.KeyboardEvent<HTMLButtonElement>) => {
        onKeyUp?.(e);
        if (typeof renderProps.onKeyUp === "function") {
          (renderProps.onKeyUp as (ev: React.KeyboardEvent<HTMLButtonElement>) => void)(e);
        }
      },
      onBlur: (e: React.FocusEvent<HTMLButtonElement>) => {
        onBlur?.(e);
        if (typeof renderProps.onBlur === "function") {
          (renderProps.onBlur as (ev: React.FocusEvent<HTMLButtonElement>) => void)(e);
        }
      },
      onMouseEnter: (e: React.MouseEvent<HTMLButtonElement>) => {
        handleMouseEnter(e);
        if (typeof renderProps.onMouseEnter === "function") {
          (renderProps.onMouseEnter as (ev: React.MouseEvent<HTMLButtonElement>) => void)(e);
        }
      },
      children: resolvedChildren,
    });
  }

  return (
    <button
      ref={ref}
      type={type}
      disabled={isDisabled}
      data-slot="button"
      data-tone-variant={resolvedVariant}
      data-variant={resolvedVariant}
      data-size={size}
      data-loading={loading ? "true" : undefined}
      data-disabled={isDisabled ? "true" : undefined}
      aria-busy={loading || undefined}
      onClick={handleClick}
      onPointerMove={onPointerMove}
      onPointerDown={onPointerDown}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onPointerLeave={onPointerLeave}
      onKeyDown={onKeyDown}
      onKeyUp={onKeyUp}
      onBlur={onBlur}
      style={mergedStyle}
      className={mergedClassName}
      {...rest}
      onMouseEnter={handleMouseEnter}
    >
      {content}
    </button>
  );
});

ToneButton.displayName = "ToneButton";

export const Button = ToneButton;
export type ButtonVariant = ToneButtonVariant;
export type ButtonSize = ToneButtonSize;
export type ButtonProps = ToneButtonProps;
