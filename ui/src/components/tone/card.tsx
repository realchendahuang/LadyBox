"use client";

import * as React from "react";
import { ToneGlassTierContext } from "./glass";
import { toneCn } from "./utils";

export type ToneCardVariant = "default" | "subtle" | "outline" | "glass" | "soft";
export type ToneCardRadius = "xl" | "2xl" | "3xl";

export interface ToneCardProps extends React.HTMLAttributes<HTMLDivElement> {
  variant?: ToneCardVariant;
  /** Concentric outer radius step (defaults to sculptural `24px`, or `28px` on `variant="glass"`). */
  radius?: ToneCardRadius;
  elevated?: boolean;
  interactive?: boolean;
  /** @deprecated Legacy optical layer prop retained as a no-op for backward compatibility. */
  live?: boolean;
  /** @deprecated Legacy optical layer prop retained as a no-op for backward compatibility. */
  backdrop?: string;
  /** @deprecated Legacy optical layer prop retained as a no-op for backward compatibility. */
  backdropRef?: React.RefObject<HTMLElement | null>;
}

export const ToneCard = React.forwardRef<HTMLDivElement, ToneCardProps>(function ToneCard(
  {
    variant = "default",
    radius,
    elevated = false,
    interactive = false,
    live = false,
    backdrop,
    backdropRef,
    className = "",
    children,
    style,
    ...props
  },
  ref,
) {
  void live;
  void backdrop;
  void backdropRef;

  const isGlass = variant === "glass";
  const variantClass = isGlass
    ? "tone-glass-vessel relative overflow-visible border"
    : variant === "soft" || variant === "subtle"
      ? "border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)]"
      : variant === "outline"
        ? "border border-[var(--tone-border-strong)] bg-transparent"
        : elevated
          ? "border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] shadow-[var(--tone-shadow-md)]"
          : "border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]";

  const radiusVar =
    radius === "3xl"
      ? "calc(var(--tone-radius-xl) + 8px)"
      : radius === "2xl"
        ? "calc(var(--tone-radius-xl) + 4px)"
        : radius === "xl"
          ? "var(--tone-radius-xl)"
          : isGlass
            ? "var(--tone-radius-xl)"
            : "var(--tone-radius-lg)";

  const radiusClass =
    radius === "3xl"
      ? "rounded-[calc(var(--tone-radius-xl)+8px)]"
      : radius === "2xl"
        ? "rounded-[calc(var(--tone-radius-xl)+4px)]"
        : radius === "xl"
          ? "rounded-[var(--tone-radius-xl)]"
          : isGlass
            ? "rounded-[var(--tone-radius-xl)]"
            : "rounded-[var(--tone-radius-lg)]";

  const content = isGlass ? (
    <ToneGlassTierContext.Provider value="vessel">{children}</ToneGlassTierContext.Provider>
  ) : (
    children
  );

  return (
    <div
      ref={ref}
      data-tone-glass-tier={isGlass ? "vessel" : undefined}
      style={
        {
          "--tone-parent-radius": radiusVar,
          "--tone-parent-pad": radius === "3xl" || isGlass ? "6px" : "4px",
          "--tone-radius-concentric": `max(calc(${radiusVar} - ${radius === "3xl" || isGlass ? "6px" : "4px"}), 2px)`,
          ...style,
        } as React.CSSProperties
      }
      className={toneCn(
        "min-w-0 text-[var(--tone-ink)]",
        radiusClass,
        variantClass,
        interactive && "tone-hover-card cursor-pointer",
        className,
      )}
      {...props}
    >
      {content}
    </div>
  );
});

ToneCard.displayName = "ToneCard";

export const ToneCardHeader = React.forwardRef<
  HTMLDivElement,
  React.HTMLAttributes<HTMLDivElement>
>(function ToneCardHeader({ className = "", children, ...props }, ref) {
  return (
    <div
      ref={ref}
      className={toneCn(
        "flex items-start justify-between gap-3 px-[var(--tone-card-p)] pt-[calc(var(--tone-card-p)*0.8)] pb-[calc(var(--tone-card-p)*0.4)]",
        className,
      )}
      {...props}
    >
      {children}
    </div>
  );
});

ToneCardHeader.displayName = "ToneCardHeader";

export const ToneCardTitle = React.forwardRef<
  HTMLHeadingElement,
  React.HTMLAttributes<HTMLHeadingElement>
>(function ToneCardTitle({ className = "", children, ...props }, ref) {
  return (
    <h3
      ref={ref}
      className={toneCn(
        "text-[length:var(--tone-text-base)] font-semibold tracking-[-0.01em] text-[var(--tone-ink)]",
        className,
      )}
      {...props}
    >
      {children}
    </h3>
  );
});

ToneCardTitle.displayName = "ToneCardTitle";

export const ToneCardDescription = React.forwardRef<
  HTMLParagraphElement,
  React.HTMLAttributes<HTMLParagraphElement>
>(function ToneCardDescription({ className = "", children, ...props }, ref) {
  return (
    <p
      ref={ref}
      className={toneCn(
        "text-[length:var(--tone-text-caption)] leading-relaxed text-[var(--tone-ink-muted)]",
        className,
      )}
      {...props}
    >
      {children}
    </p>
  );
});

ToneCardDescription.displayName = "ToneCardDescription";

export const ToneCardAction = React.forwardRef<
  HTMLDivElement,
  React.HTMLAttributes<HTMLDivElement>
>(function ToneCardAction({ className = "", children, ...props }, ref) {
  return (
    <div ref={ref} className={toneCn("flex shrink-0 items-center gap-1.5", className)} {...props}>
      {children}
    </div>
  );
});

ToneCardAction.displayName = "ToneCardAction";

export const ToneCardContent = React.forwardRef<
  HTMLDivElement,
  React.HTMLAttributes<HTMLDivElement>
>(function ToneCardContent({ className = "", children, ...props }, ref) {
  return (
    <div
      ref={ref}
      className={toneCn("px-[var(--tone-card-p)] pb-[calc(var(--tone-card-p)*0.85)]", className)}
      {...props}
    >
      {children}
    </div>
  );
});

ToneCardContent.displayName = "ToneCardContent";

export const ToneCardFooter = React.forwardRef<
  HTMLDivElement,
  React.HTMLAttributes<HTMLDivElement>
>(function ToneCardFooter({ className = "", children, ...props }, ref) {
  return (
    <div
      ref={ref}
      className={toneCn(
        "flex flex-wrap items-center justify-between gap-2 border-t border-[var(--tone-border)] px-[var(--tone-card-p)] py-[calc(var(--tone-card-p)*0.6)]",
        className,
      )}
      {...props}
    >
      {children}
    </div>
  );
});

ToneCardFooter.displayName = "ToneCardFooter";

export const Card = ToneCard;
export const CardHeader = ToneCardHeader;
export const CardTitle = ToneCardTitle;
export const CardDescription = ToneCardDescription;
export const CardAction = ToneCardAction;
export const CardContent = ToneCardContent;
export const CardFooter = ToneCardFooter;
export type CardVariant = ToneCardVariant;
export type CardRadius = ToneCardRadius;
export type CardProps = ToneCardProps;
