import { QueryClientContext } from "@tanstack/react-query";
import { type KeyboardEvent as ReactKeyboardEvent, useContext } from "react";
import { queryClient as defaultQueryClient } from "./api/query-client";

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

/** @deprecated Transitional section heading classes (`exit-policy.tsx`, `proxy-settings.tsx`). */
export const SECTION_TITLE =
  "section-title mt-4 first:mt-0 mb-2 [&_h3]:m-0 [&_h3]:text-sm [&_h3]:font-semibold [&_h3]:text-[var(--tone-ink)]";

/** @deprecated Transitional section heading classes (`exit-policy.tsx`). */
export const SECTION_HEADING =
  "m-0 text-[length:var(--tone-text-base)] font-sans font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)]";
