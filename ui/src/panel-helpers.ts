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
  "border border-ds-card-border rounded-sm bg-input text-ink focus-visible:outline-none focus-visible:border-focus focus-visible:shadow-[0_0_0_2px_color-mix(in_srgb,var(--focus)_16%,transparent)] disabled:bg-chrome disabled:text-muted";

export const TEXTAREA_BASE =
  "border border-ds-card-border rounded-sm bg-input text-ink focus-visible:outline-none focus-visible:border-focus focus-visible:shadow-[0_0_0_2px_color-mix(in_srgb,var(--focus)_16%,transparent)] disabled:opacity-60";

export const SWITCH_BASE =
  "appearance-none relative flex-none w-8 h-[18px] p-0 m-0 border-0 rounded-pill bg-line cursor-[var(--control-cursor,pointer)] transition-colors duration-150 motion-reduce:transition-none after:content-[''] after:absolute after:top-0.5 after:left-0.5 after:w-3.5 after:h-3.5 after:rounded-full after:bg-paper after:shadow-xs after:transition-transform after:duration-150 motion-reduce:after:transition-none checked:bg-accent checked:after:translate-x-3.5 disabled:opacity-45 disabled:cursor-default";

export const CARD_SURFACE = "border border-ds-card-border rounded-lg bg-ds-card";

export const FOOTNOTE_TEXT = "footnote text-xs leading-[1.5] text-muted mt-1.5 mb-3 mx-0";

export const INLINE_INFO =
  "inline-info flex items-start gap-2 rounded-lg bg-chrome border border-ds-card-border text-ink";

export const SUMMARY_ROW =
  "setting-summary-row flex items-baseline justify-between flex-wrap gap-2 pb-2 mb-2 border-b border-line text-sm font-medium text-ink [&>strong]:text-sm [&>strong]:font-semibold [&>strong]:text-strong [&>strong]:[overflow-wrap:anywhere]";

export const SECTION_TITLE =
  "section-title mt-4 first:mt-0 mb-2 [&_h3]:m-0 [&_h3]:text-sm [&_h3]:font-semibold [&_h3]:text-strong";

export const SECTION_HEADING = "m-0 text-md font-semibold text-strong";
