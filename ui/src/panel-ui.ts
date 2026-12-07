/* ============================================================================
 * LadyBox Shared Component Tokens — Tone UI v12.0 Architectural Studio
 * - Architectural Neutral Panels: Plain sharp surfaces (#FFFFFF / #0D0E10)
 * - Controls & Pills: Rounded-full capsule buttons & real WebGL2 glass controls
 * - Floating Overlays: Achromatic sculptural WebGL2 dialogs, popovers & docks
 * ============================================================================ */

export const BTN_BASE =
  "tone-pressable dh-press inline-flex items-center justify-center gap-1.5 cursor-[var(--control-cursor,pointer)] border border-[var(--tone-border-control)] rounded-full bg-[var(--tone-bg-surface)] text-[var(--tone-ink)] min-h-control-md px-4 py-1.5 text-sm font-medium leading-[1.25] whitespace-nowrap shadow-[var(--tone-shadow-xs)] transition-[background-color,border-color,color,box-shadow,transform] duration-[var(--tone-dur-micro)] hover:enabled:bg-[var(--tone-bg-hover)] hover:enabled:border-[var(--tone-border-hover)] disabled:opacity-45 disabled:cursor-default focus-visible:outline-none focus-visible:shadow-[var(--tone-shadow-focus)]";

export const BTN_BASE_DANGER =
  "tone-pressable dh-press inline-flex items-center justify-center gap-1.5 cursor-[var(--control-cursor,pointer)] border border-[var(--tone-border-control)] rounded-full bg-[var(--tone-bg-surface)] text-danger-ink min-h-control-md px-4 py-1.5 text-sm font-medium leading-[1.25] whitespace-nowrap shadow-[var(--tone-shadow-xs)] transition-[background-color,border-color,color,box-shadow,transform] duration-[var(--tone-dur-micro)] hover:enabled:bg-[var(--tone-danger-soft)] hover:enabled:border-[var(--tone-danger-border)] disabled:opacity-45 disabled:cursor-default focus-visible:outline-none focus-visible:shadow-[var(--tone-shadow-focus)]";

export const BTN_STONE =
  "tone-pressable dh-press inline-flex items-center justify-center gap-1.5 cursor-[var(--control-cursor,pointer)] border border-[var(--tone-border)] rounded-full bg-[var(--tone-bg-subtle)] text-[var(--tone-ink)] min-h-control-md px-4 py-1.5 text-sm font-medium leading-[1.25] whitespace-nowrap transition-[background-color,border-color,color,transform] duration-[var(--tone-dur-micro)] hover:enabled:bg-[var(--tone-bg-hover)] hover:enabled:border-[var(--tone-border-hover)] disabled:opacity-45 disabled:cursor-default focus-visible:outline-none focus-visible:shadow-[var(--tone-shadow-focus)]";

export const BTN_PRIMARY =
  "primary tone-pressable dh-press inline-flex items-center justify-center gap-1.5 cursor-[var(--control-cursor,pointer)] border border-transparent rounded-full bg-[var(--tone-primary)] text-[var(--tone-ink-on-primary)] min-h-control-md px-4 py-1.5 text-sm font-medium leading-[1.25] whitespace-nowrap shadow-[var(--tone-shadow-sm)] transition-[background-color,box-shadow,transform,opacity] duration-[var(--tone-dur-micro)] hover:enabled:bg-[var(--tone-primary-hover)] hover:enabled:shadow-[var(--tone-shadow-md)] disabled:opacity-45 dark:disabled:opacity-35 disabled:cursor-default focus-visible:outline-none focus-visible:shadow-[var(--tone-shadow-focus)]";

export const BTN_DANGER =
  "danger tone-pressable dh-press inline-flex items-center justify-center gap-1.5 cursor-[var(--control-cursor,pointer)] border border-transparent rounded-full bg-[var(--tone-danger-solid)] text-[var(--tone-ink-on-danger)] min-h-control-md px-4 py-1.5 text-sm font-medium leading-[1.25] whitespace-nowrap shadow-[var(--tone-shadow-sm)] transition-[background-color,box-shadow,transform,opacity] duration-[var(--tone-dur-micro)] hover:enabled:opacity-92 disabled:opacity-45 disabled:cursor-default focus-visible:outline-none focus-visible:shadow-[var(--tone-shadow-focus)]";

export const BTN_GLASS =
  "tone-glass-lens tone-glass-btn tone-glass-interactive dh-glass-btn dh-glass-interactive tone-pressable dh-press inline-flex items-center justify-center gap-1.5 cursor-[var(--control-cursor,pointer)] border rounded-full text-[var(--tone-ink)] min-h-control-md px-4 py-1.5 text-sm font-medium leading-[1.25] whitespace-nowrap disabled:opacity-45 disabled:cursor-default focus-visible:outline-none focus-visible:shadow-[var(--tone-shadow-focus)]";

export const BTN_SM_GLASS =
  "tone-glass-lens tone-glass-btn tone-glass-interactive dh-glass-btn dh-glass-interactive tone-pressable dh-press inline-flex items-center justify-center gap-1.5 cursor-[var(--control-cursor,pointer)] border rounded-full text-[var(--tone-ink)] min-h-control-sm h-7 px-3 py-1 text-xs font-medium leading-[1.25] whitespace-nowrap disabled:opacity-45 disabled:cursor-default focus-visible:outline-none focus-visible:shadow-[var(--tone-shadow-focus)]";

export const BTN_SM_BASE =
  "tone-pressable dh-press inline-flex items-center justify-center gap-1.5 cursor-[var(--control-cursor,pointer)] border border-[var(--tone-border-control)] rounded-full bg-[var(--tone-bg-surface)] text-[var(--tone-ink)] min-h-control-sm h-7 px-3 py-1 text-xs font-medium leading-[1.25] whitespace-nowrap shadow-[var(--tone-shadow-xs)] transition-[background-color,border-color,color,transform] duration-[var(--tone-dur-micro)] hover:enabled:bg-[var(--tone-bg-hover)] hover:enabled:border-[var(--tone-border-hover)] disabled:opacity-45 disabled:cursor-default focus-visible:outline-none focus-visible:shadow-[var(--tone-shadow-focus)]";

export const BTN_SM_PRIMARY =
  "primary tone-pressable dh-press inline-flex items-center justify-center gap-1.5 cursor-[var(--control-cursor,pointer)] border border-transparent rounded-full bg-[var(--tone-primary)] text-[var(--tone-ink-on-primary)] min-h-control-sm h-7 px-3 py-1 text-xs font-medium leading-[1.25] whitespace-nowrap shadow-[var(--tone-shadow-xs)] transition-[background-color,box-shadow,transform] duration-[var(--tone-dur-micro)] hover:enabled:bg-[var(--tone-primary-hover)] disabled:opacity-45 dark:disabled:opacity-35 disabled:cursor-default focus-visible:outline-none focus-visible:shadow-[var(--tone-shadow-focus)]";

export const BTN_CLAY =
  "primary tone-pressable dh-press inline-flex items-center justify-center gap-1.5 cursor-[var(--control-cursor,pointer)] border border-transparent rounded-full bg-[var(--tone-primary)] text-[var(--tone-ink-on-primary)] min-h-control-sm px-3.5 py-1 text-xs font-medium leading-[1.25] whitespace-nowrap shadow-[var(--tone-shadow-xs)] transition-[background-color,box-shadow,transform] duration-[var(--tone-dur-micro)] hover:enabled:bg-[var(--tone-primary-hover)] disabled:opacity-45 disabled:cursor-default focus-visible:outline-none focus-visible:shadow-[var(--tone-shadow-focus)]";

export const BTN_QUIET =
  "quiet-button tone-pressable dh-press inline-flex items-center justify-center gap-1.5 cursor-[var(--control-cursor,pointer)] min-h-control-sm h-7 px-3 py-1 text-xs font-medium border border-[var(--tone-border-control)] rounded-full bg-[var(--tone-bg-surface)] text-[var(--tone-ink)] leading-[1.25] whitespace-nowrap transition-[background-color,border-color,color,transform] duration-[var(--tone-dur-micro)] hover:enabled:bg-[var(--tone-bg-hover)] hover:enabled:border-[var(--tone-border-hover)] disabled:opacity-45 disabled:cursor-default focus-visible:outline-none focus-visible:shadow-[var(--tone-shadow-focus)]";

export const BTN_QUIET_DANGER =
  "quiet-button tone-pressable dh-press inline-flex items-center justify-center gap-1.5 cursor-[var(--control-cursor,pointer)] min-h-control-sm h-7 px-3 py-1 text-xs font-medium border border-[var(--tone-border-control)] rounded-full bg-[var(--tone-bg-surface)] text-danger-ink leading-[1.25] whitespace-nowrap transition-[background-color,border-color,color,transform] duration-[var(--tone-dur-micro)] hover:enabled:bg-[var(--tone-danger-soft)] hover:enabled:border-[var(--tone-danger-border)] disabled:opacity-45 disabled:cursor-default focus-visible:outline-none focus-visible:shadow-[var(--tone-shadow-focus)]";

export const BTN_ICON =
  "icon-button tone-pressable dh-press inline-flex items-center justify-center h-control-sm min-h-control-sm w-control-sm p-0 shrink-0 border border-transparent rounded-full bg-transparent text-[var(--tone-ink-muted)] cursor-[var(--control-cursor,pointer)] transition-[background-color,color,transform] duration-[var(--tone-dur-instant)] hover:enabled:bg-[var(--tone-bg-hover)] hover:enabled:text-[var(--tone-ink)] disabled:opacity-45 disabled:cursor-default focus-visible:outline-none focus-visible:shadow-[var(--tone-shadow-focus)]";

export const BTN_TEXT =
  "text-button inline-flex items-center justify-center gap-1 border-0 rounded-full bg-transparent text-[var(--tone-accent-ink)] px-2 py-0.5 min-h-control-xs text-xs font-medium cursor-[var(--control-cursor,pointer)] transition-colors duration-[var(--tone-dur-micro)] hover:enabled:bg-[var(--tone-bg-hover)] disabled:opacity-100 disabled:text-subtle disabled:cursor-default focus-visible:outline-none focus-visible:shadow-[var(--tone-shadow-focus)]";

export const BTN_MENU_ITEM =
  "flex items-center justify-start w-full min-h-control-md gap-2 border-0 rounded-[var(--tone-radius-md)] bg-transparent px-2.5 py-1.5 text-sm font-medium text-[var(--tone-ink)] text-left whitespace-nowrap cursor-[var(--control-cursor,pointer)] transition-colors duration-[var(--tone-dur-instant)] hover:enabled:bg-[var(--tone-bg-hover)] hover:enabled:text-[var(--tone-ink)] focus-visible:bg-[var(--tone-bg-hover)] focus-visible:outline-none disabled:opacity-45 disabled:cursor-default";

/** Razor-clean architectural neutral surface card (zero milky CSS blur). */
export const TONE_CARD =
  "tone-card border border-[var(--tone-border)] rounded-[20px] bg-[var(--tone-bg-surface)] text-[var(--tone-ink)]";

/** Recessed neutral subtle container card. */
export const TONE_CARD_SUBTLE =
  "border border-[var(--tone-border)] rounded-[14px] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink)]";

/** Floating translucent chrome bar (auto-solid when `data-tone-surface="solid"`). */
export const GLASS_BAR =
  "tone-glass-bar tone-chrome-glass-bar dh-chrome-glass-bar border-[var(--tone-rail)] text-[var(--tone-ink)]";

/** Floating elevated Liquid Glass overlay for modals, popovers, selects, menus, and toasts. */
export const GLASS_ELEVATED =
  "tone-glass-floating tone-chrome-glass-elevated dh-chrome-glass-elevated border text-[var(--tone-ink)]";

/** Floating Liquid Glass capsule pill for HUD overlays and detached action docks. */
export const GLASS_PILL =
  "tone-glass-floating tone-glass-interactive dh-chrome-glass dh-glass-interactive border rounded-full text-[var(--tone-ink)]";

/** Subtle footer well inside floating glass dialogs, sheets, and search overlays. */
export const GLASS_FOOTER =
  "tone-chrome-glass-footer dh-chrome-glass-footer border-t border-[var(--tone-border)]";

/** Modal backdrop scrim (zero backdrop-filter to prevent muddy double blur). */
export const MODAL_SCRIM = "tone-modal-scrim dh-modal-scrim bg-[var(--tone-scrim)]";

/** Borderless calm status badge with tabular numeric alignment. */
export const STATUS_BADGE =
  "inline-flex items-center gap-1.5 text-xs font-medium text-[var(--tone-ink-secondary)] tone-tabular dh-tabular tabular-nums whitespace-nowrap";

export const TONE_TABULAR = "tone-tabular dh-tabular tabular-nums";

export const INPUT_MD =
  "w-full min-w-0 h-control-md border border-[var(--tone-border-control)] rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-input)] text-[var(--tone-ink)] px-3 text-sm font-normal transition-[border-color,background-color,color,box-shadow] duration-[var(--tone-dur-micro)] placeholder:text-[var(--tone-ink-faint)] hover:enabled:border-[var(--tone-border-hover)] focus-visible:outline-none focus-visible:border-[var(--tone-accent)] focus-visible:shadow-[var(--tone-shadow-focus)] disabled:opacity-55";

export const INPUT_LG =
  "w-full min-w-0 h-control-lg border border-[var(--tone-border-control)] rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-input)] text-[var(--tone-ink)] px-3 py-1.5 text-base font-normal transition-[border-color,background-color,color,box-shadow] duration-[var(--tone-dur-micro)] placeholder:text-[var(--tone-ink-faint)] hover:enabled:border-[var(--tone-border-hover)] focus-visible:outline-none focus-visible:border-[var(--tone-accent)] focus-visible:shadow-[var(--tone-shadow-focus)] disabled:opacity-55";

export const ERROR_BANNER =
  "error-message border border-[var(--tone-danger-border)] bg-[var(--tone-danger-soft)] text-[var(--tone-danger-ink)] px-3.5 py-2.5 rounded-[var(--tone-radius-lg)] text-xs leading-[1.55] mt-2.5";

export const CONNECTION_BANNER =
  "connection-banner flex items-center justify-center gap-2.5 bg-[var(--tone-danger-soft)] border-b border-[var(--tone-danger-border)] text-[var(--tone-danger-ink)] text-xs text-center px-3 py-1.5 z-[6]";

export const FIELD_HELP = "field-help text-xs leading-[1.55] text-[var(--tone-ink-muted)] m-0";

export const JOB_LOG =
  "job-log tone-code-surface font-mono text-[11.5px] leading-[1.6] tone-tabular dh-tabular tabular-nums text-[var(--tone-ink)] border border-[var(--tone-border)] rounded-[16px] bg-[var(--tone-bg-subtle)] px-3.5 py-2.5 mt-2.5 mb-0 h-[54dvh] max-h-[520px] overflow-auto whitespace-pre-wrap break-words";
