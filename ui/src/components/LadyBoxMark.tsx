import logo from "../logo.png";

/**
 * Official LadyBox brand icon rendered from the high-resolution rounded app artwork,
 * tuned for crisp 18–24px titlebar and header legibility across light/dark surfaces.
 */
export function LadyBoxMark({ className }: { className?: string }) {
  return (
    <span
      className={`relative inline-flex items-center justify-center shrink-0 overflow-hidden rounded-[5px] ring-1 ring-inset ring-black/10 dark:ring-white/12 shadow-[var(--tone-shadow-xs)] ${className ?? "w-[18px] h-[18px]"}`.trim()}
      aria-hidden="true"
    >
      <img src={logo} alt="" draggable={false} className="h-full w-full object-cover select-none" />
    </span>
  );
}
