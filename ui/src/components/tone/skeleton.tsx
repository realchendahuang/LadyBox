"use client";

import * as React from "react";
import { toneCn } from "./utils";

export interface ToneSkeletonProps extends React.HTMLAttributes<HTMLDivElement> {
  rounded?: "sm" | "md" | "lg" | "full";
  variant?: "default" | "text" | "circle" | "card";
  lines?: number;
}

export const ToneSkeleton = React.forwardRef<HTMLDivElement, ToneSkeletonProps>(
  function ToneSkeleton(
    { className = "", rounded = "md", variant = "default", lines = 3, ...rest },
    ref,
  ) {
    const rClass = {
      sm: "rounded-[var(--tone-radius-sm)]",
      md: "rounded-[var(--tone-radius-md)]",
      lg: "rounded-[var(--tone-radius-lg)]",
      full: "rounded-full",
    }[rounded];

    if (variant === "text") {
      const count = Math.max(1, Math.min(8, Math.round(lines)));
      const lineSpecs = Array.from({ length: count }, (_, idx) => ({
        id: `skel-line-${idx}`,
        delayMs: Math.min(idx, 5) * 90,
        isShortTail: idx === count - 1 && count > 1,
      }));
      return (
        <div
          ref={ref}
          data-slot="skeleton"
          aria-hidden="true"
          className={toneCn("w-full space-y-2", className)}
          {...rest}
        >
          {lineSpecs.map((spec) => (
            <div
              key={spec.id}
              style={
                {
                  "--tone-skel-delay": `${spec.delayMs}ms`,
                } as React.CSSProperties
              }
              className={toneCn(
                "tone-skeleton h-3.5 after:opacity-80 after:[animation-delay:var(--tone-skel-delay)]",
                rClass,
                spec.isShortTail ? "w-3/4" : "w-full",
              )}
            />
          ))}
        </div>
      );
    }

    if (variant === "circle") {
      return (
        <div
          ref={ref}
          data-slot="skeleton"
          aria-hidden="true"
          className={toneCn("tone-skeleton h-10 w-10 shrink-0 rounded-full", className)}
          {...rest}
        />
      );
    }

    if (variant === "card") {
      return (
        <div
          ref={ref}
          data-slot="skeleton"
          aria-hidden="true"
          className={toneCn(
            "space-y-3 rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-4",
            className,
          )}
          {...rest}
        >
          <div className="flex items-center gap-3">
            <div className="tone-skeleton h-9 w-9 shrink-0 rounded-full after:opacity-80" />
            <div className="flex-1 space-y-2">
              <div className="tone-skeleton h-3.5 w-2/5 rounded-[var(--tone-radius-sm)] after:opacity-80 after:[animation-delay:60ms]" />
              <div className="tone-skeleton h-3 w-1/4 rounded-[var(--tone-radius-sm)] after:opacity-80 after:[animation-delay:120ms]" />
            </div>
          </div>
          <div className="space-y-2">
            <div className="tone-skeleton h-3 w-full rounded-[var(--tone-radius-sm)] after:opacity-80 after:[animation-delay:160ms]" />
            <div className="tone-skeleton h-3 w-4/5 rounded-[var(--tone-radius-sm)] after:opacity-80 after:[animation-delay:220ms]" />
          </div>
        </div>
      );
    }

    return (
      <div
        ref={ref}
        data-slot="skeleton"
        aria-hidden="true"
        className={toneCn("tone-skeleton after:opacity-80", rClass, className || "h-4 w-full")}
        {...rest}
      />
    );
  },
);

ToneSkeleton.displayName = "ToneSkeleton";

export const Skeleton = ToneSkeleton;
export type SkeletonProps = ToneSkeletonProps;
