"use client";

import { AlertCircle, AlertTriangle, Bookmark, CheckCircle2, Info } from "lucide-react";
import * as React from "react";
import { WarmRayMark } from "../WarmRayMark";
import { TONE_ICON_STROKE } from "./icon";
import { toneCn } from "./utils";

export type ToneBadgeTone =
  | "neutral"
  | "accent"
  | "info"
  | "success"
  | "warning"
  | "destructive"
  | "ai";

export type ToneBadgeSize = "sm" | "md";

export interface ToneBadgeProps extends React.HTMLAttributes<HTMLSpanElement> {
  tone?: ToneBadgeTone;
  size?: ToneBadgeSize;
  /** Custom leading icon; pass `null` to suppress the default status micro-icon. */
  icon?: React.ReactNode | null;
}

function renderDefaultBadgeIcon(tone: ToneBadgeTone): React.ReactNode {
  switch (tone) {
    case "success":
      return <CheckCircle2 strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />;
    case "warning":
      return <AlertTriangle strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />;
    case "destructive":
      return <AlertCircle strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />;
    case "info":
      return <Info strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />;
    case "accent":
      return <Bookmark strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />;
    case "ai":
      return <WarmRayMark size={13} />;
    default:
      return null;
  }
}

export const ToneBadge = React.forwardRef<HTMLSpanElement, ToneBadgeProps>(function ToneBadge(
  { tone = "neutral", size = "sm", icon, className = "", style, children, ...rest },
  ref,
) {
  const resolvedIcon =
    icon === null ? null : icon !== undefined ? icon : renderDefaultBadgeIcon(tone);
  const isIconic = tone !== "neutral" || resolvedIcon !== null;

  return (
    <span
      ref={ref}
      data-slot="badge"
      data-tone={tone}
      data-size={size}
      data-iconic={isIconic ? "true" : undefined}
      style={{ fontFamily: "var(--tone-font-sans)", ...style }}
      className={toneCn("tone-badge tone-tabular", className)}
      {...rest}
    >
      {resolvedIcon !== null && (
        <span aria-hidden="true" className="tone-badge-icon">
          {resolvedIcon}
        </span>
      )}
      {children}
    </span>
  );
});

ToneBadge.displayName = "ToneBadge";

export const Badge = ToneBadge;
export type BadgeTone = ToneBadgeTone;
export type BadgeSize = ToneBadgeSize;
export type BadgeProps = ToneBadgeProps;
