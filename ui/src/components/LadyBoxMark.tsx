/**
 * Minimal two-tone geometric brand mark tuned for crisp 16–24px legibility.
 * Pairs a warm terracotta terrarium outline with a six-petal daisy & stamen,
 * adapting automatically to light/dark modes and active theme accents.
 */
export function LadyBoxMark({ className }: { className?: string }) {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      className={`shrink-0 ${className ?? ""}`.trim()}
      aria-hidden="true"
    >
      {/* Warm geometric glass terrarium box outline with subtle accent tint */}
      <rect
        x="2.25"
        y="2.25"
        width="19.5"
        height="19.5"
        rx="5.5"
        fill="var(--accent)"
        fillOpacity="0.14"
        stroke="var(--accent)"
        strokeWidth="1.75"
      />
      {/* Subtle curved glass corner highlight */}
      <path
        d="M5.75 8.1A2.35 2.35 0 0 1 8.1 5.75"
        stroke="var(--accent)"
        strokeOpacity="0.5"
        strokeWidth="1.35"
        strokeLinecap="round"
      />
      {/* Six symmetrical daisy petals in crisp foreground contrast */}
      <g fill="currentColor">
        <ellipse cx="12" cy="7.75" rx="1.5" ry="2.15" />
        <ellipse cx="12" cy="7.75" rx="1.5" ry="2.15" transform="rotate(60 12 12)" />
        <ellipse cx="12" cy="7.75" rx="1.5" ry="2.15" transform="rotate(120 12 12)" />
        <ellipse cx="12" cy="7.75" rx="1.5" ry="2.15" transform="rotate(180 12 12)" />
        <ellipse cx="12" cy="7.75" rx="1.5" ry="2.15" transform="rotate(240 12 12)" />
        <ellipse cx="12" cy="7.75" rx="1.5" ry="2.15" transform="rotate(300 12 12)" />
      </g>
      {/* Warm accent daisy stamen center */}
      <circle cx="12" cy="12" r="2.35" fill="var(--accent)" />
    </svg>
  );
}
