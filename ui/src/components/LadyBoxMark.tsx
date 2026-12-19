import logo from "../logo.png";

/**
 * Official LadyBox brand icon rendered from the high-resolution rounded app artwork,
 * tuned for crisp 18–24px titlebar and header legibility across light/dark surfaces.
 */
export function LadyBoxMark({ className }: { className?: string }) {
  return (
    <span
      data-slot="brand-mark"
      className={`relative inline-flex items-center justify-center shrink-0 overflow-hidden rounded-[var(--tone-radius-sm)] ring-1 ring-inset ring-[color-mix(in_srgb,var(--tone-accent)_22%,var(--tone-border))] shadow-[var(--tone-shadow-xs)] ${className ?? "w-[18px] h-[18px]"}`.trim()}
      aria-hidden="true"
    >
      <img src={logo} alt="" draggable={false} className="h-full w-full object-cover select-none" />
    </span>
  );
}
