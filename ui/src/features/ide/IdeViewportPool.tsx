import { FolderOpen, LoaderCircle, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { BTN_PRIMARY } from "../../panel-ui";
import type { IdeLayoutMode, IdeViewportEntry } from "../../stores/ide";
import { projectName } from "../../workspace-state";

const READY_FALLBACK_TIMEOUT_MS = 6000;

function entryReadyKey(entry: Pick<IdeViewportEntry, "frameName" | "ticketUrl">): string {
  return `${entry.frameName}:${entry.ticketUrl}`;
}

export interface IdeViewportPoolProps {
  pool: readonly IdeViewportEntry[];
  activeProject: string;
  ideRunning: boolean;
  layoutMode?: IdeLayoutMode;
  obscured?: boolean;
  sourceSwitching?: boolean;
  switchingLabel?: string;
  ticketPending?: boolean;
  ticketError?: string;
  onFrameLoaded: (project: string) => void;
  onRetry: () => void;
  onAddProject?: () => void;
}

function postLayoutModeToFrame(
  iframe: HTMLIFrameElement | null | undefined,
  ticketUrl: string,
  mode: IdeLayoutMode,
): void {
  if (!iframe?.contentWindow) return;
  try {
    const targetOrigin = new URL(ticketUrl, window.location.href).origin;
    iframe.contentWindow.postMessage({ type: "ladybox:layoutMode", mode }, targetOrigin);
  } catch {
    // Ignore malformed ticket URLs or detached frame handles.
  }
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
  layoutMode = "pure",
  obscured = false,
  sourceSwitching = false,
  switchingLabel = "",
  ticketPending = false,
  ticketError = "",
  onFrameLoaded,
  onRetry,
  onAddProject,
}: IdeViewportPoolProps) {
  const iframeRefs = useRef(new Map<string, HTMLIFrameElement>());
  const fallbackTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const poolRef = useRef(pool);
  poolRef.current = pool;
  const [readyFrames, setReadyFrames] = useState<Record<string, true>>({});

  const markFrameUiReady = useCallback((key: string) => {
    const timer = fallbackTimersRef.current.get(key);
    if (timer !== undefined) {
      globalThis.clearTimeout(timer);
      fallbackTimersRef.current.delete(key);
    }
    setReadyFrames((prev) => (prev[key] ? prev : { ...prev, [key]: true }));
  }, []);

  const scheduleReadyFallback = useCallback((key: string) => {
    if (fallbackTimersRef.current.has(key)) return;
    const timer = globalThis.setTimeout(() => {
      fallbackTimersRef.current.delete(key);
      setReadyFrames((prev) => (prev[key] ? prev : { ...prev, [key]: true }));
    }, READY_FALLBACK_TIMEOUT_MS);
    fallbackTimersRef.current.set(key, timer);
  }, []);

  // Clean up timers and stale ready entries when pool entries are evicted or reloaded.
  useEffect(() => {
    const activeKeys = new Set(pool.map((entry) => entryReadyKey(entry)));
    for (const [key, timer] of fallbackTimersRef.current.entries()) {
      if (!activeKeys.has(key)) {
        globalThis.clearTimeout(timer);
        fallbackTimersRef.current.delete(key);
      }
    }
    setReadyFrames((prev) => {
      let changed = false;
      const next: Record<string, true> = {};
      for (const key of Object.keys(prev)) {
        if (activeKeys.has(key)) {
          next[key] = true;
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [pool]);

  useEffect(() => {
    const timers = fallbackTimersRef.current;
    return () => {
      for (const timer of timers.values()) {
        globalThis.clearTimeout(timer);
      }
      timers.clear();
    };
  }, []);

  // Wait for chrome.js `ladybox:ready` postMessage before dismissing the loading skeleton so
  // users never see a 2-3s blank white canvas between HTML load and VS Code workbench paint.
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { type?: unknown; frameName?: unknown } | null | undefined;
      if (!data || typeof data !== "object" || data.type !== "ladybox:ready") return;
      const reportedFrameName = typeof data.frameName === "string" ? data.frameName : "";
      for (const entry of poolRef.current) {
        let entryOrigin = "";
        try {
          entryOrigin = new URL(entry.ticketUrl, window.location.href).origin;
        } catch {
          entryOrigin = "";
        }
        if (entryOrigin && event.origin && event.origin !== entryOrigin) continue;
        const iframe = iframeRefs.current.get(entry.frameName);
        const matchesSource = Boolean(
          iframe?.contentWindow && event.source === iframe.contentWindow,
        );
        const matchesName = Boolean(reportedFrameName && reportedFrameName === entry.frameName);
        if (matchesSource || matchesName) {
          markFrameUiReady(entryReadyKey(entry));
        }
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [markFrameUiReady]);

  const activeEntry = pool.find((item) => item.project === activeProject);
  const isEmptyWorkspace = pool.length === 0 && !activeProject && !ticketPending && !ticketError;
  const activeEntryReady = Boolean(activeEntry?.loaded && readyFrames[entryReadyKey(activeEntry)]);
  const showLoadingSkeleton =
    !ticketError &&
    !isEmptyWorkspace &&
    (sourceSwitching || ticketPending || !activeEntryReady || (!ideRunning && !activeEntry));

  // Push 0ms in-place layoutMode updates to every warm pooled iframe via chrome.js postMessage bridge.
  useEffect(() => {
    for (const entry of pool) {
      if (!entry.loaded) continue;
      postLayoutModeToFrame(iframeRefs.current.get(entry.frameName), entry.ticketUrl, layoutMode);
    }
  }, [layoutMode, pool]);

  return (
    <div className="ide-viewport-pool relative flex-1 min-w-0 min-h-0 h-full overflow-hidden bg-paper">
      {pool.map((entry) => {
        const isActive = entry.project === activeProject;
        const isVisible = isActive && !obscured;
        return (
          <iframe
            key={entry.frameName}
            ref={(node) => {
              if (node) iframeRefs.current.set(entry.frameName, node);
              else iframeRefs.current.delete(entry.frameName);
            }}
            name={entry.frameName}
            src={entry.ticketUrl}
            title={`Claude 工作区 · ${projectName(entry.project)}`}
            allow="clipboard-write"
            className={`absolute inset-0 w-full h-full border-0 bg-paper ${
              isVisible
                ? "opacity-100 visible pointer-events-auto z-10"
                : "invisible pointer-events-none z-0"
            }`}
            onLoad={(event) => {
              postLayoutModeToFrame(event.currentTarget, entry.ticketUrl, layoutMode);
              onFrameLoaded(entry.project);
              scheduleReadyFallback(entryReadyKey(entry));
            }}
          />
        );
      })}

      {isEmptyWorkspace && (
        <div className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-3.5 bg-paper text-center px-6">
          <span className="inline-flex items-center justify-center w-11 h-11 rounded-xl border border-ds-card-border bg-chrome/65 dark:bg-chrome-dark/65 text-accent">
            <FolderOpen size={20} strokeWidth={1.6} aria-hidden="true" />
          </span>
          <p className="m-0 text-sm font-medium text-strong">尚未连接工作项目</p>
          {onAddProject && (
            <button type="button" className={BTN_PRIMARY} onClick={onAddProject}>
              <FolderOpen size={14} strokeWidth={1.7} aria-hidden="true" />
              <span>添加第一个项目</span>
            </button>
          )}
        </div>
      )}

      {showLoadingSkeleton && (
        <div
          className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-5 bg-paper text-center px-6"
          role="status"
          aria-live="polite"
        >
          <div className="w-full max-w-md rounded-xl border border-ds-card-border bg-ds-card/70 p-5 flex flex-col items-center gap-3.5 shadow-xs">
            <LoaderCircle
              size={22}
              className="animate-spin motion-reduce:animate-none text-accent"
              aria-hidden="true"
            />
            <p className="m-0 text-sm font-medium text-strong max-w-sm">
              {sourceSwitching
                ? switchingLabel || "正在切换模型来源…"
                : `正在启动 ${activeProject ? projectName(activeProject) : "Claude"} 工作区…`}
            </p>
            <div className="w-full space-y-2 pt-1" aria-hidden="true">
              <div className="claude-skeleton h-2.5 w-3/4 mx-auto rounded-full" />
              <div className="claude-skeleton h-2.5 w-1/2 mx-auto rounded-full" />
            </div>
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
