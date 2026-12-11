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
  | "accent"
  | "secondary"
  | "outline"
  | "ghost"
  | "soft"
  | "soft-accent"
  | "soft-danger"
  | "destructive"
  | "danger"
  | "link"
  | "seal"
  | "glass";
export type ToneButtonSize = "xs" | "sm" | "md" | "lg" | "icon" | "icon-sm" | "icon-lg";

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
  const resolvedVariant =
    variant === "seal" ? "primary" : variant === "danger" ? "destructive" : variant;
  const isFloatingSecondary =
    glassCtx.isInsideFloating && (resolvedVariant === "secondary" || resolvedVariant === "outline");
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

  const variantClass: Record<
    | "primary"
    | "accent"
    | "secondary"
    | "outline"
    | "ghost"
    | "soft"
    | "soft-accent"
    | "soft-danger"
    | "destructive"
    | "link"
    | "glass",
    string
  > = inAttachedGroup
    ? {
        primary:
          "tone-pressable border-transparent bg-[var(--tone-primary)] text-[var(--tone-ink-on-primary)] font-semibold hover:bg-[var(--tone-primary-hover)]",
        accent:
          "tone-pressable border-transparent bg-[var(--tone-accent-solid)] text-[var(--tone-ink-on-accent)] font-semibold hover:bg-[var(--tone-accent-solid-hover)]",
        secondary:
          "tone-pressable border-transparent bg-transparent text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]",
        outline:
          "tone-pressable border-transparent bg-transparent text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]",
        ghost:
          "tone-pressable border-transparent bg-transparent text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]",
        soft: "tone-pressable border-transparent bg-transparent text-[var(--tone-ink)] font-semibold",
        "soft-accent":
          "tone-pressable border-transparent bg-[var(--tone-accent-soft)] text-[var(--tone-accent-ink)]",
        "soft-danger":
          "tone-pressable border-transparent bg-[var(--tone-danger-soft)] text-[var(--tone-danger-ink)]",
        destructive:
          "tone-pressable border-transparent bg-transparent text-[var(--tone-danger-ink)] hover:bg-[var(--tone-danger-soft)]",
        link: "border-transparent bg-transparent text-[var(--tone-accent-ink)] underline-offset-4 transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)] hover:underline px-1",
        glass:
          "tone-pressable border-transparent bg-transparent text-[var(--tone-ink)] hover:bg-[var(--tone-bg-hover)]",
      }
    : {
        primary:
          "tone-pressable tone-bevel-cta border-transparent bg-[var(--tone-primary)] text-[var(--tone-ink-on-primary)] shadow-[var(--tone-bevel-primary,var(--tone-shadow-sm))] hover:bg-[var(--tone-primary-hover)] active:bg-[var(--tone-primary-active)]",
        accent:
          "tone-pressable tone-bevel-cta border-transparent bg-[var(--tone-accent-solid)] text-[var(--tone-ink-on-accent)] shadow-[var(--tone-bevel-primary,var(--tone-shadow-sm))] hover:bg-[var(--tone-accent-solid-hover)] active:bg-[var(--tone-accent-active,var(--tone-accent-hover))]",
        secondary: isFloatingSecondary
          ? "tone-pressable border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink)] hover:bg-[var(--tone-bg-hover)]"
          : "tone-pressable border-[var(--tone-border-control)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink)] shadow-[var(--tone-shadow-xs)] hover:border-[var(--tone-border-hover)] hover:bg-[var(--tone-bg-subtle)]",
        outline: isFloatingSecondary
          ? "tone-pressable border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink)] hover:bg-[var(--tone-bg-hover)]"
          : "tone-pressable border-[var(--tone-border-control)] bg-transparent text-[var(--tone-ink)] hover:border-[var(--tone-border-hover)] hover:bg-[var(--tone-bg-hover)]",
        ghost:
          "tone-pressable bg-transparent text-[var(--tone-ink-secondary)] border-transparent hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]",
        soft: "tone-pressable border-transparent bg-[var(--tone-bg-muted)] text-[var(--tone-ink)] hover:bg-[var(--tone-bg-active)]",
        "soft-accent":
          "tone-pressable border border-[var(--tone-accent-border)] bg-[var(--tone-accent-soft)] text-[var(--tone-accent-ink)] hover:brightness-[0.97]",
        "soft-danger":
          "tone-pressable border border-[var(--tone-danger-border)] bg-[var(--tone-danger-soft)] text-[var(--tone-danger-ink)] hover:brightness-[0.97]",
        destructive:
          "tone-pressable tone-bevel-cta border-transparent bg-[var(--tone-danger-solid)] text-[var(--tone-ink-on-danger)] shadow-[var(--tone-bevel-primary,var(--tone-shadow-sm))] hover:bg-[var(--tone-danger-solid-hover,var(--tone-danger-solid))]",
        link: "tone-link bg-transparent text-[var(--tone-accent-ink)] border-transparent px-1 transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)]",
        glass:
          "tone-glass-lens tone-pressable text-[var(--tone-ink)] hover:border-[var(--tone-border-hover)]",
      };

  const handleClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    if (isDisabled) {
      e.preventDefault();
      return;
    }
    if (sound) {
      if (resolvedVariant === "primary" || resolvedVariant === "accent") {
        triggerToneSound("tick");
      } else if (resolvedVariant === "destructive" || resolvedVariant === "soft-danger") {
        triggerToneSound("pop");
      }
    }
    onClick?.(e);
  };

  const showGroupThumb =
    inAttachedGroup &&
    ((isGroupActive &&
      (resolvedVariant === "ghost" ||
        resolvedVariant === "secondary" ||
        resolvedVariant === "outline" ||
        resolvedVariant === "soft" ||
        resolvedVariant === "glass")) ||
      resolvedVariant === "soft");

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
    variantClass[resolvedVariant],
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
            "pointer-events-none absolute inset-0 border border-[var(--tone-control-thumb-border,var(--tone-border))] bg-[var(--tone-control-thumb,var(--tone-bg-surface))] shadow-[var(--tone-control-thumb-shadow,var(--tone-shadow-xs))]",
            groupRadiusClass,
          )}
        />
      )}
      <span
        className={toneCn(
          "tone-btn-label relative z-10 inline-flex items-center justify-center gap-[inherit]",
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
      "data-tone-variant": resolvedVariant,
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
      data-tone-variant={resolvedVariant}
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
