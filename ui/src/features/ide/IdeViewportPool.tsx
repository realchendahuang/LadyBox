import { FolderOpen, RefreshCw } from "lucide-react";
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import { ToneButton, ToneSkeleton } from "../../components/tone";
import { reducedMotionMode, useReducedMotionActive } from "../../motion";
import { getActiveTheme, useAppearanceStore, useWorkbenchStore } from "../../stores";
import type { IdeLayoutMode, IdeViewportEntry } from "../../stores/ide";
import { projectName } from "../../workspace-state";
import { selectSpriteImage } from "../box-status/boxAssets";
import { LADY_BOX_PROPS } from "../box-status/boxPropsAssets";

const READY_FALLBACK_TIMEOUT_MS = 6000;
const PROMPT_ACK_TIMEOUT_MS = 450;
let promptReqCounter = 0;

export interface IdeViewportPoolHandle {
  insertPrompt: (text: string, project?: string) => Promise<boolean>;
}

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

interface IdeTypographyMessagePayload {
  codeFontSize: number;
  codeFontFamily: string;
  claudeFontSize: number;
  claudeFontFamily: string;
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

function postTypographyToFrame(
  iframe: HTMLIFrameElement | null | undefined,
  ticketUrl: string,
  typography: IdeTypographyMessagePayload,
): void {
  if (!iframe?.contentWindow) return;
  try {
    const targetOrigin = new URL(ticketUrl, window.location.href).origin;
    iframe.contentWindow.postMessage({ type: "ladybox:typography", typography }, targetOrigin);
  } catch {
    // Ignore malformed ticket URLs or detached frame handles.
  }
}

/**
 * Maintains the LRU pool of warm code-server iframes.
 * CRITICAL: Inactive or obscured pooled iframes use `invisible pointer-events-none` (visibility: hidden),
 * NEVER `display: none` or `hidden`, so VS Code/Monaco preserves DOM measurements and scroll state.
 */
export const IdeViewportPool = forwardRef<IdeViewportPoolHandle, IdeViewportPoolProps>(
  function IdeViewportPool(
    {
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
    },
    ref,
  ) {
    const iframeRefs = useRef(new Map<string, HTMLIFrameElement>());
    const fallbackTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
    const pendingPromptResolversRef = useRef(
      new Map<
        string,
        { origin: string; resolve: (ok: boolean) => void; timer: ReturnType<typeof setTimeout> }
      >(),
    );
    const poolRef = useRef(pool);
    poolRef.current = pool;
    const activeProjectRef = useRef(activeProject);
    activeProjectRef.current = activeProject;
    const [readyFrames, setReadyFrames] = useState<Record<string, true>>({});
    const appearance = useAppearanceStore((state) => state.appearance);
    const systemDark = useAppearanceStore((state) => state.systemDark);
    const windowVisible = useWorkbenchStore((state) => state.windowVisible);
    const reducedMotion = useReducedMotionActive(reducedMotionMode(appearance));
    const animateCompanion = windowVisible && !obscured && !reducedMotion;

    const typographyPayload = useMemo<IdeTypographyMessagePayload>(() => {
      const theme = getActiveTheme(appearance, systemDark);
      const claudeFontFamily = theme.fonts?.claude?.trim() || theme.fonts?.ui?.trim() || "";
      return {
        codeFontSize: appearance.codeFontSize,
        codeFontFamily: theme.fonts?.code?.trim() || "",
        claudeFontSize: appearance.claudeFontSize,
        claudeFontFamily,
      };
    }, [appearance, systemDark]);
    const typographyRef = useRef(typographyPayload);
    typographyRef.current = typographyPayload;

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
      const promptPending = pendingPromptResolversRef.current;
      return () => {
        for (const timer of timers.values()) {
          globalThis.clearTimeout(timer);
        }
        timers.clear();
        for (const item of promptPending.values()) {
          globalThis.clearTimeout(item.timer);
          item.resolve(false);
        }
        promptPending.clear();
      };
    }, []);

    useImperativeHandle(
      ref,
      () => ({
        insertPrompt: (text: string, projectOverride?: string) =>
          new Promise<boolean>((resolve) => {
            const targetProject = projectOverride || activeProjectRef.current;
            if (!targetProject || !text) {
              resolve(false);
              return;
            }
            const entry = poolRef.current.find((item) => item.project === targetProject);
            const iframe = entry ? iframeRefs.current.get(entry.frameName) : null;
            if (!entry || !iframe?.contentWindow) {
              resolve(false);
              return;
            }
            let targetOrigin = "";
            try {
              targetOrigin = new URL(entry.ticketUrl, window.location.href).origin;
            } catch {
              resolve(false);
              return;
            }
            promptReqCounter += 1;
            const requestId = `ladybox-prompt-${Date.now()}-${promptReqCounter}`;
            const timer = globalThis.setTimeout(() => {
              pendingPromptResolversRef.current.delete(requestId);
              resolve(false);
            }, PROMPT_ACK_TIMEOUT_MS);
            pendingPromptResolversRef.current.set(requestId, {
              origin: targetOrigin,
              timer,
              resolve: (ok) => {
                if (ok) {
                  try {
                    iframe.focus();
                  } catch {
                    // Ignore focus failure in detached frames.
                  }
                }
                resolve(ok);
              },
            });
            try {
              iframe.contentWindow.postMessage(
                { type: "ladybox:insertPrompt", text, requestId },
                targetOrigin,
              );
            } catch {
              globalThis.clearTimeout(timer);
              pendingPromptResolversRef.current.delete(requestId);
              resolve(false);
            }
          }),
      }),
      [],
    );

    // Wait for chrome.js `ladybox:ready` and `ladybox:insertPromptResult` postMessages.
    useEffect(() => {
      const onMessage = (event: MessageEvent) => {
        const data = event.data as
          | { type?: unknown; frameName?: unknown; requestId?: unknown; ok?: unknown }
          | null
          | undefined;
        if (!data || typeof data !== "object") return;
        if (data.type === "ladybox:insertPromptResult" && typeof data.requestId === "string") {
          const pending = pendingPromptResolversRef.current.get(data.requestId);
          if (!pending) return;
          if (pending.origin && event.origin && event.origin !== pending.origin) return;
          pendingPromptResolversRef.current.delete(data.requestId);
          globalThis.clearTimeout(pending.timer);
          pending.resolve(Boolean(data.ok));
          return;
        }
        if (data.type !== "ladybox:ready") return;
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
            postTypographyToFrame(iframe, entry.ticketUrl, typographyRef.current);
          }
        }
      };
      window.addEventListener("message", onMessage);
      return () => window.removeEventListener("message", onMessage);
    }, [markFrameUiReady]);

    const activeEntry = pool.find((item) => item.project === activeProject);
    const isEmptyWorkspace = pool.length === 0 && !activeProject && !ticketPending && !ticketError;
    const activeEntryReady = Boolean(
      activeEntry?.loaded && readyFrames[entryReadyKey(activeEntry)],
    );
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

    // Push 0ms in-place typography updates to every warm pooled iframe (code-server + Claude Code webview).
    useEffect(() => {
      for (const entry of pool) {
        if (!entry.loaded) continue;
        postTypographyToFrame(
          iframeRefs.current.get(entry.frameName),
          entry.ticketUrl,
          typographyPayload,
        );
      }
    }, [typographyPayload, pool]);

    return (
      <div className="ide-viewport-pool relative h-full min-h-0 min-w-0 flex-1 overflow-hidden bg-[var(--tone-bg)]">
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
              className={`absolute inset-0 h-full w-full border-0 bg-[var(--tone-bg)] ${
                isVisible
                  ? "pointer-events-auto visible z-10 opacity-100"
                  : "pointer-events-none invisible z-0"
              }`}
              onLoad={(event) => {
                postLayoutModeToFrame(event.currentTarget, entry.ticketUrl, layoutMode);
                postTypographyToFrame(event.currentTarget, entry.ticketUrl, typographyRef.current);
                onFrameLoaded(entry.project);
                scheduleReadyFallback(entryReadyKey(entry));
              }}
            />
          );
        })}

        {isEmptyWorkspace && (
          <div className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-3.5 bg-[var(--tone-bg)] px-6 text-center">
            <span className="inline-flex h-20 w-20 items-center justify-center rounded-2xl border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]">
              <img
                src={LADY_BOX_PROPS.projectTray}
                alt=""
                aria-hidden="true"
                draggable={false}
                className={`h-14 w-14 object-contain select-none ${
                  animateCompanion ? "ladybox-sticker-float" : ""
                }`}
              />
            </span>
            <p className="m-0 text-sm font-medium text-[var(--tone-ink)]">尚未连接工作项目</p>
            {onAddProject && (
              <ToneButton variant="primary" size="sm" onClick={onAddProject}>
                <FolderOpen size={14} strokeWidth={1.5} aria-hidden="true" />
                <span>添加第一个项目</span>
              </ToneButton>
            )}
          </div>
        )}

        {showLoadingSkeleton && (
          <div
            className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-5 bg-[var(--tone-bg)] px-6 text-center"
            role="status"
            aria-live="polite"
          >
            <div className="tone-card flex w-full max-w-md flex-col items-center gap-3.5 rounded-xl border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-6">
              <div className="relative inline-flex h-24 w-24 items-center justify-center overflow-hidden rounded-2xl border border-[color-mix(in_srgb,var(--tone-warning)_28%,var(--tone-border))] bg-[var(--tone-bg-subtle)]">
                <img
                  src={selectSpriteImage(sourceSwitching ? "thinking" : "booting", {
                    animated: animateCompanion,
                  })}
                  alt=""
                  aria-hidden="true"
                  draggable={false}
                  className="h-20 w-20 object-contain select-none"
                />
              </div>
              <p className="m-0 max-w-sm text-sm font-medium text-[var(--tone-ink)]">
                {sourceSwitching
                  ? switchingLabel || "正在切换模型来源…"
                  : `正在启动 ${activeProject ? projectName(activeProject) : "Claude"} 工作区…`}
              </p>
              <div className="w-full space-y-2 pt-1" aria-hidden="true">
                <ToneSkeleton rounded="full" className="mx-auto h-2.5 w-3/4" />
                <ToneSkeleton rounded="full" className="mx-auto h-2.5 w-1/2" />
              </div>
            </div>
          </div>
        )}

        {ticketError && (
          <div
            className="absolute inset-0 z-30 flex flex-col items-center justify-center gap-3 bg-[var(--tone-bg)] px-6 text-center"
            role="alert"
          >
            <span className="inline-flex h-20 w-20 items-center justify-center rounded-2xl border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]">
              <img
                src={selectSpriteImage("locked", { animated: false })}
                alt=""
                aria-hidden="true"
                draggable={false}
                className="h-16 w-16 object-contain select-none"
              />
            </span>
            <p className="m-0 text-sm font-medium text-[var(--tone-ink)]">无法打开 Claude 工作区</p>
            <p className="m-0 max-w-md text-xs text-[var(--tone-ink-muted)]">{ticketError}</p>
            <ToneButton variant="primary" size="sm" onClick={onRetry}>
              <RefreshCw size={13} strokeWidth={1.5} aria-hidden="true" />
              <span>重试连接</span>
            </ToneButton>
          </div>
        )}
      </div>
    );
  },
);
