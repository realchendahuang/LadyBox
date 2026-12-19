"use client";

import {
  AlertCircle,
  AlertTriangle,
  Bookmark,
  CheckCircle2,
  Circle,
  Info,
  LoaderCircle,
  type LucideIcon,
  type LucideProps,
} from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import * as React from "react";
import { isWindowCurrentlyVisible, TONE_EASE_OUT, TONE_SPRING_TACTILE } from "../../motion";
import { WarmRayMark } from "../WarmRayMark";
import { useReducedMotion } from "./portal";
import { TONE_ICON_SIZES, TONE_ICON_STROKE, toneCn } from "./utils";

export { TONE_ICON_SIZES, TONE_ICON_STROKE };

export type ToneIconSize = keyof typeof TONE_ICON_SIZES;
export type ToneIconWeight = "outline" | "duotone" | "filled";

export interface ToneIconProps extends Omit<LucideProps, "size"> {
  icon: LucideIcon;
  size?: ToneIconSize | number;
  weight?: ToneIconWeight;
  label?: string;
}

/**
 * Unified Tone UI optical icon wrapper enforcing 1.5px strokeWidth + `absoluteStrokeWidth`
 * so every UI glyph shares identical visual weight across 12px–24px scales.
 */
export type ToneStatusIconTone =
  | "neutral"
  | "info"
  | "success"
  | "warning"
  | "destructive"
  | "accent"
  | "ai"
  | "loading";

export interface ToneStatusIconProps {
  tone?: ToneStatusIconTone;
  size?: number;
  label?: string;
  animated?: boolean;
  className?: string;
}

export interface ToneSpinnerProps {
  size?: number;
  label?: string;
  animated?: boolean;
  className?: string;
}

/**
 * Chromeless 1.5px optical spinner gated on reduced-motion and window visibility.
 */
export function ToneSpinner({
  size = 14,
  label,
  animated = true,
  className = "",
}: ToneSpinnerProps) {
  const reduced = useReducedMotion();
  const shouldSpin = animated && !reduced && isWindowCurrentlyVisible();
  return (
    <LoaderCircle
      size={size}
      strokeWidth={TONE_ICON_STROKE}
      absoluteStrokeWidth
      role={label ? "status" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      data-slot="spinner"
      className={toneCn("shrink-0", shouldSpin && "tone-spinner", className)}
    />
  );
}

/**
 * Chromeless 1.5px optical linear status glyph replacing decorative status dots.
 */
export function ToneStatusIcon({
  tone = "neutral",
  size = 14,
  label,
  animated = true,
  className = "",
}: ToneStatusIconProps) {
  if (tone === "loading") {
    return (
      <ToneSpinner
        size={size}
        label={label}
        animated={animated}
        className={toneCn("text-[var(--tone-accent)]", className)}
      />
    );
  }
  if (tone === "ai") {
    return (
      <WarmRayMark
        size={size}
        className={toneCn("shrink-0 text-[var(--tone-ai,var(--tone-accent))]", className)}
      />
    );
  }
  const map: Record<
    Exclude<ToneStatusIconTone, "loading" | "ai">,
    { Icon: LucideIcon; colorClass: string }
  > = {
    neutral: { Icon: Circle, colorClass: "text-[var(--tone-ink-muted)]" },
    info: { Icon: Info, colorClass: "text-[var(--tone-info)]" },
    success: { Icon: CheckCircle2, colorClass: "text-[var(--tone-success)]" },
    warning: { Icon: AlertTriangle, colorClass: "text-[var(--tone-warning)]" },
    destructive: { Icon: AlertCircle, colorClass: "text-[var(--tone-danger)]" },
    accent: { Icon: Bookmark, colorClass: "text-[var(--tone-accent)]" },
  };
  const { Icon, colorClass } = map[tone];
  return (
    <Icon
      size={size}
      strokeWidth={TONE_ICON_STROKE}
      absoluteStrokeWidth
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      data-slot="status-icon"
      data-tone={tone}
      className={toneCn("shrink-0", colorClass, className)}
    />
  );
}

export const StatusIcon = ToneStatusIcon;
export const Spinner = ToneSpinner;

export const ToneIcon = React.forwardRef<SVGSVGElement, ToneIconProps>(function ToneIcon(
  {
    icon: Icon,
    size = "md",
    strokeWidth = TONE_ICON_STROKE,
    weight = "outline",
    absoluteStrokeWidth = true,
    className = "",
    "aria-hidden": ariaHidden,
    label,
    ...rest
  },
  ref,
) {
  const resolvedSize = typeof size === "number" ? size : TONE_ICON_SIZES[size];
  const fillProps =
    weight === "filled"
      ? { fill: "currentColor" }
      : weight === "duotone"
        ? { fill: "currentColor", fillOpacity: 0.14 }
        : { fill: "none" };
  return (
    <Icon
      ref={ref}
      size={resolvedSize}
      strokeWidth={strokeWidth}
      absoluteStrokeWidth={absoluteStrokeWidth}
      {...fillProps}
      aria-label={label}
      role={label ? "img" : undefined}
      aria-hidden={label ? ariaHidden : (ariaHidden ?? true)}
      data-tone-icon-weight={weight !== "outline" ? weight : undefined}
      className={toneCn("shrink-0", className)}
      {...rest}
    />
  );
});

export interface ToneAnimatedIconProps {
  size?: number;
  strokeWidth?: number;
  absoluteStrokeWidth?: boolean;
  active?: boolean;
  hovered?: boolean;
  className?: string;
}

const ICON_INSTANT_TRANSITION = { duration: 0 } as const;

function iconSw(size: number, sw: number, abs = true): number {
  return abs && size > 0 ? Number(((sw * 24) / size).toFixed(2)) : sw;
}

function useIconActive(hovered?: boolean, active?: boolean) {
  const [selfHover, setSelfHover] = React.useState(false);
  const reduced = useReducedMotion();
  return {
    isOn: Boolean(active || hovered || selfHover),
    reduced,
    handlers: {
      onMouseEnter: () => setSelfHover(true),
      onMouseLeave: () => setSelfHover(false),
    },
  };
}

export function ToneIconCheck({
  size = 16,
  strokeWidth = TONE_ICON_STROKE,
  absoluteStrokeWidth: abs = true,
  active = true,
  hovered,
  className = "",
}: ToneAnimatedIconProps) {
  const { isOn, reduced, handlers } = useIconActive(hovered, active);
  return (
    <motion.svg
      {...handlers}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={iconSw(size, strokeWidth, abs)}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={toneCn("shrink-0", className)}
      aria-hidden="true"
    >
      <motion.path
        d="M4 12.5 9.5 18 20 6.5"
        initial={reduced ? false : { pathLength: active ? 0 : 1, opacity: active ? 0 : 1 }}
        animate={{ pathLength: reduced || isOn ? 1 : 0.85, opacity: 1 }}
        transition={reduced ? ICON_INSTANT_TRANSITION : { duration: 0.28, ease: TONE_EASE_OUT }}
      />
    </motion.svg>
  );
}

export function ToneIconCopy({
  size = 16,
  strokeWidth = TONE_ICON_STROKE,
  absoluteStrokeWidth: abs = true,
  active,
  hovered,
  className = "",
}: ToneAnimatedIconProps) {
  const { isOn, reduced, handlers } = useIconActive(hovered, false);
  return (
    <motion.svg
      {...handlers}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={iconSw(size, strokeWidth, abs)}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={toneCn("shrink-0", active && "text-[var(--tone-success)]", className)}
      aria-hidden="true"
    >
      <AnimatePresence mode="wait" initial={false}>
        {active ? (
          <motion.g
            key="checked"
            initial={reduced ? { opacity: 1 } : { opacity: 0, scale: 0.7 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.7 }}
            transition={reduced ? ICON_INSTANT_TRANSITION : { duration: 0.16, ease: TONE_EASE_OUT }}
            style={{ originX: "12px", originY: "12px", transformBox: "view-box" }}
          >
            <motion.path
              d="M4 12.5 9.5 18 20 6.5"
              initial={reduced ? false : { pathLength: 0 }}
              animate={{ pathLength: 1 }}
              transition={
                reduced ? ICON_INSTANT_TRANSITION : { duration: 0.24, ease: TONE_EASE_OUT }
              }
            />
          </motion.g>
        ) : (
          <motion.g
            key="copy"
            initial={reduced ? { opacity: 1 } : { opacity: 0, scale: 0.8 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.8 }}
            transition={reduced ? ICON_INSTANT_TRANSITION : { duration: 0.14, ease: TONE_EASE_OUT }}
            style={{ originX: "12px", originY: "12px", transformBox: "view-box" }}
          >
            <motion.rect
              width="14"
              height="14"
              x="8"
              y="8"
              rx="2"
              ry="2"
              animate={!reduced && isOn ? { x: -1.5, y: -1.5 } : { x: 0, y: 0 }}
              transition={reduced ? ICON_INSTANT_TRANSITION : TONE_SPRING_TACTILE}
            />
            <motion.path
              d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"
              animate={!reduced && isOn ? { x: 1.2, y: 1.2 } : { x: 0, y: 0 }}
              transition={reduced ? ICON_INSTANT_TRANSITION : TONE_SPRING_TACTILE}
            />
          </motion.g>
        )}
      </AnimatePresence>
    </motion.svg>
  );
}

export function ToneIconSearch({
  size = 16,
  strokeWidth = TONE_ICON_STROKE,
  absoluteStrokeWidth: abs = true,
  active,
  hovered,
  className = "",
}: ToneAnimatedIconProps) {
  const { isOn, reduced, handlers } = useIconActive(hovered, active);
  return (
    <motion.svg
      {...handlers}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={iconSw(size, strokeWidth, abs)}
      strokeLinecap="round"
      strokeLinejoin="round"
      animate={
        !reduced && isOn
          ? { x: [0, -1, 1.5, 0], y: [0, -1.2, 0.5, 0], scale: 1.06 }
          : { x: 0, y: 0, scale: 1 }
      }
      transition={reduced ? ICON_INSTANT_TRANSITION : { duration: 0.45, ease: TONE_EASE_OUT }}
      className={toneCn("shrink-0", className)}
      aria-hidden="true"
    >
      <circle cx="11" cy="11" r="8" />
      <path d="m21 21-4.3-4.3" />
    </motion.svg>
  );
}

export function ToneIconTrash({
  size = 16,
  strokeWidth = TONE_ICON_STROKE,
  absoluteStrokeWidth: abs = true,
  active,
  hovered,
  className = "",
}: ToneAnimatedIconProps) {
  const { isOn, reduced, handlers } = useIconActive(hovered, active);
  return (
    <motion.svg
      {...handlers}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={iconSw(size, strokeWidth, abs)}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={toneCn("shrink-0", className)}
      aria-hidden="true"
    >
      <motion.g
        animate={!reduced && isOn ? { y: -1.6, rotate: -10 } : { y: 0, rotate: 0 }}
        transition={reduced ? ICON_INSTANT_TRANSITION : TONE_SPRING_TACTILE}
        style={{ originX: "12px", originY: "6px", transformBox: "view-box" }}
      >
        <path d="M3 6h18" />
        <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
      </motion.g>
      <motion.g
        animate={!reduced && isOn ? { y: 0.6 } : { y: 0 }}
        transition={reduced ? ICON_INSTANT_TRANSITION : TONE_SPRING_TACTILE}
      >
        <path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" />
        <line x1="10" x2="10" y1="11" y2="17" />
        <line x1="14" x2="14" y1="11" y2="17" />
      </motion.g>
    </motion.svg>
  );
}

export function ToneIconUpload({
  size = 16,
  strokeWidth = TONE_ICON_STROKE,
  absoluteStrokeWidth: abs = true,
  active,
  hovered,
  className = "",
}: ToneAnimatedIconProps) {
  const { isOn, reduced, handlers } = useIconActive(hovered, active);
  return (
    <motion.svg
      {...handlers}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={iconSw(size, strokeWidth, abs)}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={toneCn("shrink-0", className)}
      aria-hidden="true"
    >
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <motion.g
        animate={!reduced && isOn ? { y: -2.4 } : { y: 0 }}
        transition={reduced ? ICON_INSTANT_TRANSITION : TONE_SPRING_TACTILE}
      >
        <polyline points="17 8 12 3 7 8" />
        <line x1="12" x2="12" y1="3" y2="15" />
      </motion.g>
    </motion.svg>
  );
}
