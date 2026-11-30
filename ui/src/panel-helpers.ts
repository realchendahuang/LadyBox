import { QueryClientContext } from "@tanstack/react-query";
import { useContext } from "react";
import { queryClient as defaultQueryClient } from "./api/query-client";

export * from "./panel-ui";

/**
 * Returns the nearest context QueryClient, falling back to the app singleton when
 * rendered outside a provider (e.g. DiagnosticBoundary in desktop-entry).
 */
export function useActiveQueryClient() {
  return useContext(QueryClientContext) ?? defaultQueryClient;
}

export const INPUT_BASE =
  "border border-[var(--claude-border-strong)] rounded-md bg-input text-ink transition-[border-color,background-color,color,box-shadow] duration-[80ms] placeholder:text-subtle hover:enabled:border-[var(--claude-border-primary)] focus-visible:outline-none focus-visible:border-focus focus-visible:ring-2 focus-visible:ring-focus/30 disabled:bg-chrome disabled:text-muted disabled:opacity-60";

export const TEXTAREA_BASE =
  "border border-[var(--claude-border-strong)] rounded-md bg-input text-ink transition-[border-color,background-color,color,box-shadow] duration-[80ms] placeholder:text-subtle hover:enabled:border-[var(--claude-border-primary)] focus-visible:outline-none focus-visible:border-focus focus-visible:ring-2 focus-visible:ring-focus/30 disabled:opacity-55";

export const SWITCH_BASE =
  "appearance-none relative flex-none w-9 h-5 p-0 m-0 border-0 rounded-full bg-[var(--claude-switch-bg)] ring-1 ring-inset ring-ds-hairline/75 cursor-[var(--control-cursor,pointer)] transition-colors duration-150 motion-reduce:transition-none after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:w-4 after:h-4 after:rounded-full after:bg-[var(--claude-switch-thumb)] after:shadow-[0_1px_2px_rgba(0,0,0,0.22)] after:transition-[transform,background-color] after:duration-[180ms] after:ease-[var(--claude-btn-spring)] motion-reduce:after:transition-none checked:bg-[var(--claude-switch-primary-on)] checked:ring-transparent checked:after:bg-[var(--claude-switch-thumb-on)] checked:after:translate-x-4 focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-2 disabled:opacity-45 disabled:cursor-default";

export const CARD_SURFACE =
  "border border-ds-card-border rounded-lg bg-ds-card shadow-[var(--ds-card-inset-highlight)]";

export const FOOTNOTE_TEXT = "footnote text-xs leading-[1.55] text-muted mt-1.5 mb-3 mx-0";

export const INLINE_INFO =
  "inline-info flex items-start gap-2 rounded-md bg-chrome border border-ds-card-border text-ink px-3 py-2 text-xs leading-[1.55]";

export const SUMMARY_ROW =
  "setting-summary-row flex items-baseline justify-between flex-wrap gap-2 pb-2 mb-2 border-b border-line text-sm font-medium text-ink [&>strong]:text-sm [&>strong]:font-medium [&>strong]:text-strong [&>strong]:[overflow-wrap:anywhere]";

export const SECTION_TITLE =
  "section-title mt-4 first:mt-0 mb-2 [&_h3]:m-0 [&_h3]:text-sm [&_h3]:font-medium [&_h3]:text-strong";

export const SECTION_HEADING = "m-0 text-md font-serif font-medium text-strong";
