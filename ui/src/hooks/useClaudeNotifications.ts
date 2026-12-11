import { useEffect, useRef } from "react";
import { native, nativeAvailable } from "../api";
import type { IdeProjectsSessionsResponse } from "../features/ide/useIdeWorkspace";
import { type ProjectGroup, projectName } from "../workspace-state";

export type ClaudeSessionActivity = "idle" | "running" | "waiting_permission" | "completed";

export interface ClaudeNotifiableSession {
  id: string;
  title: string;
  running?: boolean;
  activity?: string;
  activity_summary?: string;
  pinned?: boolean;
  custom_title?: string;
}

export interface ClaudeNotificationClickDetail {
  project?: string;
  sessionId?: string;
  session_id?: string;
}

export interface UseClaudeNotificationsOptions {
  sessionsData: IdeProjectsSessionsResponse | undefined;
  groups?: readonly ProjectGroup[];
  windowVisible: boolean;
  enabled?: boolean;
  notifyWaitingPermission?: boolean;
  notifyCompleted?: boolean;
  onFocusSession?: (project: string, sessionId: string) => void;
}

export function normalizeClaudeActivity(session: ClaudeNotifiableSession): ClaudeSessionActivity {
  switch (session.activity) {
    case "waiting_permission":
      return "waiting_permission";
    case "running":
      return "running";
    case "completed":
      return "completed";
    case "idle":
      return "idle";
    default:
      return session.running ? "running" : "idle";
  }
}

function dispatchFallbackBrowserNotification(payload: {
  id: string;
  title: string;
  body: string;
  project: string;
  sessionId: string;
}): void {
  if (typeof globalThis.Notification !== "function") return;

  const show = () => {
    try {
      const instance = new globalThis.Notification(payload.title, {
        body: payload.body,
        tag: payload.id,
      });
      instance.onclick = () => {
        try {
          globalThis.window?.focus?.();
        } catch {
          // Ignore focus restrictions.
        }
        globalThis.window?.dispatchEvent(
          new CustomEvent("ladybox:notification-click", {
            detail: { project: payload.project, sessionId: payload.sessionId },
          }),
        );
        instance.close?.();
      };
    } catch {
      // Silently ignore unsupported browser Notification environments.
    }
  };

  try {
    if (globalThis.Notification.permission === "granted") {
      show();
    } else if (globalThis.Notification.permission === "default") {
      void Promise.resolve(globalThis.Notification.requestPermission?.())
        .then((perm) => {
          if (perm === "granted") show();
        })
        .catch(() => {});
    }
  } catch {
    // Silently ignore denied/restricted Notification permissions.
  }
}

/**
 * Watches `ideSessions` activity state transitions (`running -> completed` and
 * `* -> waiting_permission`), dispatches macOS native notifications (or Web Notification
 * fallback) when the workbench window is unfocused/hidden, and routes
 * `ladybox:notification-click` events directly back to the target project & session.
 */
export function useClaudeNotifications({
  sessionsData,
  groups = [],
  windowVisible,
  enabled = true,
  notifyWaitingPermission = true,
  notifyCompleted = true,
  onFocusSession,
}: UseClaudeNotificationsOptions): void {
  const prevActivitiesRef = useRef<Map<string, ClaudeSessionActivity>>(new Map());
  const hydratedRef = useRef(false);
  const windowFocusedRef = useRef<boolean>(
    typeof document !== "undefined" && typeof document.hasFocus === "function"
      ? document.hasFocus()
      : true,
  );
  const onFocusSessionRef = useRef(onFocusSession);
  onFocusSessionRef.current = onFocusSession;

  // Track window focus/deactivation so Cmd+Tab backgrounding (without minimizing) triggers alerts.
  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const onFocus = () => {
      windowFocusedRef.current = true;
    };
    const onBlur = () => {
      // Clicking into the embedded code-server iframe blurs the parent window while LadyBox stays active.
      if (typeof document !== "undefined" && document.activeElement?.tagName === "IFRAME") {
        return;
      }
      windowFocusedRef.current = false;
    };
    const onDeactivated = () => {
      windowFocusedRef.current = false;
    };
    const onVisibility = () => {
      if (
        window.cageWindowVisible === true &&
        (typeof document === "undefined" ||
          typeof document.hasFocus !== "function" ||
          document.hasFocus())
      ) {
        windowFocusedRef.current = true;
      }
    };
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    window.addEventListener("cage-window-deactivated", onDeactivated);
    window.addEventListener("cage-window-visibility", onVisibility);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("cage-window-deactivated", onDeactivated);
      window.removeEventListener("cage-window-visibility", onVisibility);
    };
  }, []);

  // Listen for native macOS / Web notification click events and focus target project & session.
  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const handleNotificationClick = (event: Event) => {
      const detail = (event as CustomEvent<ClaudeNotificationClickDetail | undefined>).detail;
      const project = typeof detail?.project === "string" ? detail.project.trim() : "";
      const rawSessionId =
        typeof detail?.sessionId === "string"
          ? detail.sessionId
          : typeof detail?.session_id === "string"
            ? detail.session_id
            : "";
      const sessionId = rawSessionId.trim();
      if (!project && !sessionId) return;
      onFocusSessionRef.current?.(project, sessionId);
    };
    window.addEventListener("ladybox:notification-click", handleNotificationClick);
    return () => window.removeEventListener("ladybox:notification-click", handleNotificationClick);
  }, []);

  // Track per-session Claude activity transitions without alerting on initial hydration.
  useEffect(() => {
    if (!enabled || !sessionsData?.projects) {
      hydratedRef.current = false;
      prevActivitiesRef.current.clear();
      return;
    }

    const nextMap = new Map<string, ClaudeSessionActivity>();
    const wasHydrated = hydratedRef.current;
    const prevMap = prevActivitiesRef.current;
    const documentHidden = typeof document !== "undefined" && document.visibilityState === "hidden";
    const documentFocused =
      typeof document === "undefined" ||
      typeof document.hasFocus !== "function" ||
      document.hasFocus() ||
      document.activeElement?.tagName === "IFRAME";
    const windowFocused = windowFocusedRef.current && documentFocused;
    const isBackground = !windowVisible || documentHidden || !windowFocused;

    for (const proj of sessionsData.projects) {
      const projLabel = proj.name || projectName(proj.workspace, groups as ProjectGroup[]) || "";
      for (const rawSession of proj.sessions as readonly ClaudeNotifiableSession[]) {
        if (!rawSession.id) continue;
        const key = `${proj.workspace}\0${rawSession.id}`;
        const nextActivity = normalizeClaudeActivity(rawSession);
        nextMap.set(key, nextActivity);

        if (!wasHydrated) continue;

        const prevActivity = prevMap.get(key);
        const becameWaiting =
          notifyWaitingPermission &&
          nextActivity === "waiting_permission" &&
          prevActivity !== "waiting_permission";
        const becameCompleted =
          notifyCompleted && nextActivity === "completed" && prevActivity === "running";

        if (!isBackground || (!becameWaiting && !becameCompleted)) continue;

        const sessionTitle = (rawSession.custom_title || rawSession.title || "").trim();
        const title = becameWaiting
          ? projLabel
            ? `Claude 等待确认 · ${projLabel}`
            : "Claude 等待确认"
          : projLabel
            ? `Claude 已完成 · ${projLabel}`
            : "Claude 已完成";
        const body = (
          rawSession.activity_summary ||
          sessionTitle ||
          (becameWaiting ? "需要确认工具执行权限" : "当前对话回复已完成")
        ).trim();
        const id = `claude-${nextActivity}-${rawSession.id}`;

        if (nativeAvailable()) {
          void native("notify", {
            id,
            title,
            body,
            project: proj.workspace,
            session_id: rawSession.id,
          }).catch(() => {});
        } else {
          dispatchFallbackBrowserNotification({
            id,
            title,
            body,
            project: proj.workspace,
            sessionId: rawSession.id,
          });
        }
      }
    }

    prevActivitiesRef.current = nextMap;
    hydratedRef.current = true;
  }, [enabled, groups, notifyCompleted, notifyWaitingPermission, sessionsData, windowVisible]);
}
