"use client";

import * as React from "react";
import { toneCn } from "./utils";

export type ToneKbdSize = "sm" | "md";

export interface ToneKbdProps extends React.HTMLAttributes<HTMLElement> {
  inverted?: boolean;
  size?: ToneKbdSize;
}

export const ToneKbd = React.forwardRef<HTMLElement, ToneKbdProps>(function ToneKbd(
  { children, inverted = false, size = "md", className = "", style, ...rest },
  ref,
) {
  return (
    <kbd
      ref={ref}
      data-slot="kbd"
      style={{ fontFamily: "var(--tone-font-kbd, var(--tone-font-mono))", ...style }}
      className={toneCn(
        "tone-tabular inline-flex items-center justify-center rounded-[var(--tone-radius-sm)] border align-middle text-[length:var(--tone-text-xs)] leading-none font-medium whitespace-nowrap select-none",
        size === "sm" ? "h-[18px] min-w-[18px] px-1" : "h-[22px] min-w-[22px] px-1.5",
        inverted
          ? "border-current/25 bg-current/12 text-current"
          : "tone-kbd border-[var(--tone-border-control)] text-[var(--tone-ink-secondary)]",
        className,
      )}
      {...rest}
    >
      {children}
    </kbd>
  );
});

ToneKbd.displayName = "ToneKbd";

export const Kbd = ToneKbd;
export type KbdProps = ToneKbdProps;
