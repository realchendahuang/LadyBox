import { QueryClientContext } from "@tanstack/react-query";
import { type KeyboardEvent as ReactKeyboardEvent, useContext } from "react";
import { queryClient as defaultQueryClient } from "./api/query-client";

export * from "./panel-ui";

/**
 * Returns the nearest context QueryClient, falling back to the app singleton when
 * rendered outside a provider (e.g. DiagnosticBoundary in desktop-entry).
 */
export function useActiveQueryClient() {
  return useContext(QueryClientContext) ?? defaultQueryClient;
}

/**
 * CJK IME composition guard: prevents committing Enter-to-submit forms/inputs
 * while the user is confirming an IME candidate.
 */
export function isImeComposing(event: ReactKeyboardEvent<unknown> | KeyboardEvent): boolean {
  const native = "nativeEvent" in event ? event.nativeEvent : event;
  return Boolean(native.isComposing || event.keyCode === 229);
}

export const INPUT_BASE =
  "border border-[var(--tone-border-control)] rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-input)] text-[var(--tone-ink)] transition-[border-color,background-color,color,box-shadow] duration-[var(--tone-dur-micro)] placeholder:text-[var(--tone-ink-faint)] hover:enabled:border-[var(--tone-border-hover)] focus-visible:outline-none focus-visible:border-[var(--tone-accent)] focus-visible:shadow-[var(--tone-shadow-focus)] disabled:opacity-55";

export const TEXTAREA_BASE =
  "border border-[var(--tone-border-control)] rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-input)] text-[var(--tone-ink)] transition-[border-color,background-color,color,box-shadow] duration-[var(--tone-dur-micro)] placeholder:text-[var(--tone-ink-faint)] hover:enabled:border-[var(--tone-border-hover)] focus-visible:outline-none focus-visible:border-[var(--tone-accent)] focus-visible:shadow-[var(--tone-shadow-focus)] disabled:opacity-55";

export const SWITCH_BASE =
  "appearance-none relative flex-none w-[40px] h-[22px] p-0 m-0 border border-transparent rounded-full bg-[var(--tone-switch-track)] cursor-[var(--control-cursor,pointer)] transition-[background-color,border-color] duration-[var(--tone-dur-control)] ease-[var(--tone-ease-out)] motion-reduce:transition-none after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:w-[16px] after:h-[16px] after:rounded-full after:bg-white after:shadow-[0_1px_3px_rgba(0,0,0,0.2)] after:origin-left after:transition-[transform] after:duration-[var(--tone-dur-spring)] after:ease-[var(--tone-ease-spring-snappy)] motion-reduce:after:transition-none active:not-disabled:after:scale-x-[1.2] checked:bg-[var(--tone-control-accent,#3291ff)] checked:after:origin-right checked:after:translate-x-[18px] focus-visible:outline-none focus-visible:shadow-[var(--tone-shadow-focus)] disabled:opacity-45 disabled:cursor-default";

export const CARD_SURFACE =
  "tone-card dh-card border border-[var(--tone-border)] rounded-[20px] bg-[var(--tone-bg-surface)] text-[var(--tone-ink)]";

export const FOOTNOTE_TEXT =
  "footnote text-xs leading-[1.55] text-[var(--tone-ink-muted)] mt-1.5 mb-3 mx-0";

export const INLINE_INFO =
  "inline-info flex items-start gap-2 rounded-[14px] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink)] px-3 py-2 text-xs leading-[1.55]";

export const SUMMARY_ROW =
  "setting-summary-row flex items-baseline justify-between flex-wrap gap-2 pb-2 mb-2 border-b border-[var(--tone-border-subtle)] text-sm font-medium text-[var(--tone-ink)] [&>strong]:text-sm [&>strong]:font-semibold [&>strong]:text-[var(--tone-ink)] [&>strong]:[overflow-wrap:anywhere]";

export const SECTION_TITLE =
  "section-title mt-4 first:mt-0 mb-2 [&_h3]:m-0 [&_h3]:text-sm [&_h3]:font-semibold [&_h3]:text-[var(--tone-ink)]";

export const SECTION_HEADING =
  "m-0 text-md font-sans font-semibold tracking-[-0.015em] text-[var(--tone-ink)]";
