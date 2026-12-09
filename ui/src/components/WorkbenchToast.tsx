import { X } from "lucide-react";
import { AnimatePresence, m, TONE_EXIT_TRANSITION, TONE_SPRING_SNAPPY } from "../motion";
import { SafetyMessage } from "../safety-message";
import { TONE_ICON_STROKE, useToneGlassGlint } from "./tone";

export interface WorkbenchToastProps {
  message: string;
  onDismiss: () => void;
}

/**
 * Global floating Tier 4 Liquid Glass notification pill anchored in the bottom-right corner.
 */
export function WorkbenchToast({ message, onDismiss }: WorkbenchToastProps) {
  const glint = useToneGlassGlint(Boolean(message), { mode: "both" });

  return (
    <div
      className="workbench-toast-host pointer-events-none fixed right-[calc(1rem+var(--dh-native-browser-toast-inset-right,0px))] bottom-[calc(1rem+var(--tone-safe-bottom,0px))] z-[var(--tone-z-toast,70)] flex max-w-[min(420px,calc(100vw-32px-var(--dh-native-browser-toast-inset-right,0px)))] justify-end transition-[right] duration-150"
      aria-live="polite"
    >
      <AnimatePresence mode="wait" initial={false}>
        {message && (
          <m.div
            key={message}
            role="status"
            data-tone-glass-surface="true"
            data-tone-glass-tier="floating"
            initial={{ opacity: 0, y: 8, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 6, scale: 0.97, transition: TONE_EXIT_TRANSITION }}
            transition={TONE_SPRING_SNAPPY}
            onPointerMove={glint.onPointerMove}
            onPointerDown={glint.onPointerDown}
            onPointerUp={glint.onPointerUp}
            onPointerCancel={glint.onPointerCancel}
            onPointerLeave={glint.onPointerLeave}
            className="workbench-toast tone-glass-floating tone-floating-bar dh-floating-bar tone-glass-interactive dh-glass-interactive pointer-events-auto inline-flex items-center gap-2 border px-3.5 py-2 text-[length:var(--tone-text-sm)] text-[var(--tone-ink)] has-[.safety-checklist-link]:flex-wrap"
          >
            <span className="min-w-0 leading-[1.4]">
              <SafetyMessage message={message} />
            </span>
            <button
              type="button"
              onClick={onDismiss}
              aria-label="关闭提示"
              className="tone-touch-target dh-touch-target -mr-1 inline-flex h-4 w-4 shrink-0 cursor-[var(--control-cursor,default)] items-center justify-center rounded-full border-0 bg-transparent text-[var(--tone-ink-muted)] transition-colors duration-[var(--tone-dur-instant)] hover:bg-[var(--tone-glass-nested-bg)] hover:text-[var(--tone-ink)]"
            >
              <X size={11} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" />
            </button>
          </m.div>
        )}
      </AnimatePresence>
    </div>
  );
}
