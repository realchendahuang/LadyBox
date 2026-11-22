export const BTN_BASE =
  "inline-flex items-center justify-center gap-1.5 cursor-[var(--control-cursor,default)] border border-ds-card-border rounded-md bg-transparent text-ink min-h-control-md px-3 py-1 text-sm font-medium leading-[1.25] whitespace-nowrap transition-[background-color,border-color,color] duration-120 hover:enabled:bg-hover hover:enabled:border-strong/25 disabled:opacity-45 disabled:cursor-default focus-visible:outline-none focus-visible:border-strong/35";

export const BTN_PRIMARY =
  "primary inline-flex items-center justify-center gap-1.5 cursor-[var(--control-cursor,default)] border border-transparent rounded-md bg-button text-button-ink min-h-control-md px-3 py-1 text-sm font-medium leading-[1.25] whitespace-nowrap transition-[background-color,border-color,color,opacity] duration-120 hover:enabled:opacity-90 disabled:opacity-40 disabled:cursor-default focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-strong/25";

export const BTN_QUIET =
  "quiet-button inline-flex items-center justify-center gap-1.5 cursor-[var(--control-cursor,default)] min-h-control-sm h-7 px-2.5 py-1 text-xs font-medium bg-transparent border border-ds-card-border rounded-md text-ink leading-[1.25] whitespace-nowrap transition-[background-color,border-color,color] duration-120 hover:enabled:bg-hover hover:enabled:text-strong hover:enabled:border-strong/25 disabled:opacity-45 disabled:cursor-default focus-visible:outline-none focus-visible:border-strong/35";

export const BTN_ICON =
  "icon-button inline-flex items-center justify-center h-control-sm min-h-control-sm w-control-sm p-0 shrink-0 border-0 rounded-md bg-transparent text-muted cursor-[var(--control-cursor,default)] transition-[background-color,color] duration-120 hover:enabled:bg-hover hover:enabled:text-strong disabled:opacity-45 disabled:cursor-default focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-strong/30";

export const BTN_TEXT =
  "text-button inline-flex items-center justify-center gap-1 border-0 rounded-sm bg-transparent text-link px-1.5 py-0.5 min-h-control-xs text-xs font-medium cursor-[var(--control-cursor,default)] hover:enabled:bg-hover disabled:opacity-100 disabled:text-subtle disabled:cursor-default focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-strong/30";

export const BTN_MENU_ITEM =
  "flex items-center justify-start w-full min-h-control-md gap-2 border-0 rounded-sm bg-transparent px-2.5 py-1.5 text-sm font-medium text-ink text-left whitespace-nowrap cursor-[var(--control-cursor,default)] hover:enabled:bg-hover focus-visible:bg-hover focus-visible:outline-none disabled:opacity-45 disabled:cursor-default";

export const INPUT_MD =
  "w-full min-w-0 h-control-md border border-ds-card-border rounded-md bg-input text-ink px-2.5 text-sm font-normal focus-visible:outline-none focus-visible:border-strong/35 disabled:opacity-60";

export const INPUT_LG =
  "w-full min-w-0 h-control-lg border border-ds-card-border rounded-md bg-input text-ink px-2.5 py-[5px] text-base font-normal focus-visible:outline-none focus-visible:border-strong/35 disabled:opacity-60";

export const ERROR_BANNER =
  "error-message border border-[color-mix(in_srgb,var(--danger)_28%,var(--line))] bg-[color-mix(in_srgb,var(--danger)_5%,transparent)] text-danger px-2.5 py-2 rounded-sm text-xs leading-[1.5] mt-2.5";

export const CONNECTION_BANNER =
  "connection-banner flex items-center justify-center gap-2 bg-[color-mix(in_srgb,var(--danger)_6%,transparent)] border-b border-[color-mix(in_srgb,var(--danger)_20%,var(--line))] text-danger text-xs text-center px-2.5 py-[5px] z-[6]";

export const FIELD_HELP = "field-help text-xs leading-[1.5] text-muted m-0";

export const JOB_LOG =
  "job-log font-mono text-[11px] leading-[1.55] text-ink bg-chrome border border-line rounded-sm px-3 py-2.5 mt-2.5 mb-0 h-[54dvh] max-h-[520px] overflow-auto whitespace-pre-wrap break-words";
