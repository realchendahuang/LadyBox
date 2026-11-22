import { LoaderCircle, RefreshCw } from "lucide-react";
import { BTN_PRIMARY } from "../../panel-ui";
import type { IdeViewportEntry } from "../../stores/ide";
import { projectName } from "../../workspace-state";

export interface IdeViewportPoolProps {
  pool: readonly IdeViewportEntry[];
  activeProject: string;
  ideRunning: boolean;
  obscured?: boolean;
  ticketPending?: boolean;
  ticketError?: string;
  onFrameLoaded: (project: string) => void;
  onRetry: () => void;
}

/**
 * Maintains the LRU pool of warm code-server iframes.
 * CRITICAL: Inactive or obscured pooled iframes use `invisible pointer-events-none` (visibility: hidden),
 * NEVER `display: none` or `hidden`, so VS Code/Monaco preserves DOM measurements and scroll state.
 */
export function IdeViewportPool({
  pool,
  activeProject,
  ideRunning,
  obscured = false,
  ticketPending = false,
  ticketError = "",
  onFrameLoaded,
  onRetry,
}: IdeViewportPoolProps) {
  const activeEntry = pool.find((item) => item.project === activeProject);
  const showLoadingSkeleton =
    !ticketError && (!activeEntry?.loaded || ticketPending || !ideRunning);

  return (
    <div className="ide-viewport-pool relative flex-1 min-w-0 min-h-0 h-full overflow-hidden bg-paper">
      {pool.map((entry) => {
        const isActive = entry.project === activeProject;
        const isVisible = isActive && !obscured;
        return (
          <iframe
            key={entry.frameName}
            name={entry.frameName}
            src={entry.ticketUrl}
            title={`Claude 工作区 · ${projectName(entry.project)}`}
            allow="clipboard-read; clipboard-write"
            className={`absolute inset-0 w-full h-full border-0 ${
              isVisible
                ? "opacity-100 visible pointer-events-auto z-10"
                : "invisible pointer-events-none z-0"
            }`}
            onLoad={() => onFrameLoaded(entry.project)}
          />
        );
      })}

      {showLoadingSkeleton && (
        <div
          className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-3 bg-paper/95 text-center px-6"
          role="status"
          aria-live="polite"
        >
          <LoaderCircle size={22} className="animate-spin text-accent" aria-hidden="true" />
          <div className="space-y-1 max-w-sm">
            <p className="m-0 text-sm font-medium text-strong">
              正在唤醒 {activeProject ? projectName(activeProject) : "Claude"} 工作区…
            </p>
            <p className="m-0 text-xs text-muted">
              首次启动客机 code-server 与 Claude Code 扩展通常需要 2–3 秒，之后切换对话可实现 0
              延迟。
            </p>
          </div>
        </div>
      )}

      {ticketError && (
        <div
          className="absolute inset-0 z-30 flex flex-col items-center justify-center gap-3 bg-paper text-center px-6"
          role="alert"
        >
          <p className="m-0 text-sm font-medium text-strong">无法打开 Claude 工作区</p>
          <p className="m-0 text-xs text-muted max-w-md">{ticketError}</p>
          <button type="button" className={BTN_PRIMARY} onClick={onRetry}>
            <RefreshCw size={13} aria-hidden="true" />
            <span>重试连接</span>
          </button>
        </div>
      )}
    </div>
  );
}
