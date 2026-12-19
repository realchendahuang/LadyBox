import { isWindowCurrentlyVisible, useReducedMotionActive } from "../motion";
import { toneCn } from "./tone/utils";

/**
 * Clean-room geometric emblem inspired by Claude's warm editorial rays.
 * Replaces generic Sparkles clichés across workbench triggers and badges.
 */
export function WarmRayMark({
  size = 14,
  className = "",
  animated = false,
}: {
  size?: number;
  className?: string;
  animated?: boolean;
}) {
  const reduced = useReducedMotionActive();
  const shouldAnimate = animated && !reduced && isWindowCurrentlyVisible();

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      data-slot="warm-ray-mark"
      className={toneCn(
        "shrink-0 transition-colors duration-[var(--tone-dur-micro)]",
        shouldAnimate && "animate-[spin_3.2s_ease-in-out_infinite] motion-reduce:animate-none",
        className,
      )}
      aria-hidden="true"
    >
      <g stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
        <line x1="12" y1="2.5" x2="12" y2="7.5" />
        <line x1="12" y1="16.5" x2="12" y2="21.5" />
        <line x1="3.8" y1="7.2" x2="8.1" y2="9.7" />
        <line x1="15.9" y1="14.3" x2="20.2" y2="16.8" />
        <line x1="20.2" y1="7.2" x2="15.9" y2="9.7" />
        <line x1="8.1" y1="14.3" x2="3.8" y2="16.8" />
      </g>
    </svg>
  );
}
