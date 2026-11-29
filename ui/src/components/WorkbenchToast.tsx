import { X } from "lucide-react";
import { AnimatePresence, MOTION_EASE, m } from "../motion";
import { SafetyMessage } from "../safety-message";

export interface WorkbenchToastProps {
  message: string;
  onDismiss: () => void;
}

/**
 * Global floating transient notification pill anchored beneath the top titlebar.
 * Works consistently across both Classic Workbench and Claude IDE Workspace modes
 * without obstructing bottom terminal prompts or chat composers.
 */
export function WorkbenchToast({ message, onDismiss }: WorkbenchToastProps) {
  return (
    <div
      className="workbench-toast-host fixed top-[44px] left-1/2 -translate-x-1/2 z-50 pointer-events-none flex justify-center max-w-[min(460px,calc(100vw-32px))]"
      aria-live="polite"
    >
      <AnimatePresence mode="wait" initial={false}>
        {message && (
          <m.div
            key={message}
            role="status"
            initial={{ opacity: 0, y: -8, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -6, scale: 0.97 }}
            transition={{ duration: 0.18, ease: MOTION_EASE }}
            className="workbench-toast pointer-events-auto inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full border border-[var(--claude-border-strong)] bg-paper dark:bg-chrome text-strong text-xs shadow-popover has-[.safety-checklist-link]:flex-wrap"
          >
            <span className="min-w-0 leading-[1.4]">
              <SafetyMessage message={message} />
            </span>
            <button
              type="button"
              onClick={onDismiss}
              aria-label="关闭提示"
              className="inline-flex items-center justify-center w-4 h-4 -mr-1 rounded-full border-0 bg-transparent text-muted hover:text-strong hover:bg-hover cursor-pointer shrink-0"
            >
              <X size={11} strokeWidth={1.75} aria-hidden="true" />
            </button>
          </m.div>
        )}
      </AnimatePresence>
    </div>
  );
}
