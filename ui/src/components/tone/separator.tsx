"use client";

import { Separator as BaseSeparator } from "@base-ui/react/separator";
import * as React from "react";
import { toneCn } from "./utils";

export interface ToneSeparatorProps extends React.HTMLAttributes<HTMLDivElement> {
  orientation?: "horizontal" | "vertical";
  label?: React.ReactNode;
  decorative?: boolean;
}

/**
 * Hairline horizontal or vertical divider backed by Base UI Separator.
 * Supports an optional centered label for horizontal dividers and forwards all
 * pointer/keyboard attributes when used as an interactive split-pane handle.
 */
export const ToneSeparator = React.forwardRef<HTMLDivElement, ToneSeparatorProps>(
  function ToneSeparator(
    { orientation = "horizontal", label, decorative = false, className = "", children, ...rest },
    ref,
  ) {
    const resolvedLabel = label ?? children;
    const isVertical = orientation === "vertical";

    if (!isVertical && resolvedLabel !== undefined && resolvedLabel !== null) {
      const labelContent = (
        <>
          <span aria-hidden="true" className="h-px flex-1 bg-[var(--tone-border)]" />
          <span className="shrink-0 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
            {resolvedLabel}
          </span>
          <span aria-hidden="true" className="h-px flex-1 bg-[var(--tone-border)]" />
        </>
      );
      if (decorative) {
        return (
          <div
            ref={ref}
            data-slot="separator"
            data-orientation="horizontal"
            role="none"
            className={toneCn("flex w-full items-center gap-3 select-none", className)}
            {...rest}
          >
            {labelContent}
          </div>
        );
      }
      return (
        <BaseSeparator
          ref={ref}
          orientation="horizontal"
          data-slot="separator"
          className={toneCn("flex w-full items-center gap-3 select-none", className)}
          {...rest}
        >
          {labelContent}
        </BaseSeparator>
      );
    }

    return (
      <BaseSeparator
        ref={ref}
        orientation={orientation}
        data-slot="separator"
        {...(decorative ? { role: "none", "aria-hidden": true } : {})}
        className={toneCn(
          "shrink-0 bg-[var(--tone-border)]",
          isVertical ? "h-full w-px" : "h-px w-full",
          className,
        )}
        {...rest}
      />
    );
  },
);

ToneSeparator.displayName = "ToneSeparator";

export const Separator = ToneSeparator;
export type SeparatorProps = ToneSeparatorProps;
