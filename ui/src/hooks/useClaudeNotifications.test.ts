import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { native, nativeAvailable } from "../api";
import type { IdeProjectsSessionsResponse } from "../features/ide/useIdeWorkspace";
import { useClaudeNotifications } from "./useClaudeNotifications";

vi.mock("../api", () => ({
  native: vi.fn(async () => undefined),
  nativeAvailable: vi.fn(() => true),
}));

type SessionInput = {
  id: string;
  title: string;
  updated_at: number;
  active?: boolean;
  running?: boolean;
  activity?: string;
  activity_summary?: string;
  custom_title?: string;
};

function makeSessions(sessions: SessionInput[]): IdeProjectsSessionsResponse {
  return {
    active_project: "/workspace/ladybox",
    updated_at: "2026-12-06T00:00:00Z",
    projects: [
      {
        workspace: "/workspace/ladybox",
        name: "ladybox",
        guest_folder: "/home/dev/Projects/ladybox",
        sessions: sessions.map((s) => ({
          active: false,
          running: s.activity === "running",
          ...s,
        })) as IdeProjectsSessionsResponse["projects"][number]["sessions"],
      },
    ],
  };
}

describe("useClaudeNotifications", () => {
  const originalNotification = globalThis.Notification;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(nativeAvailable).mockReturnValue(true);
  });

  afterEach(() => {
    globalThis.Notification = originalNotification;
  });

  it("suppresses initial hydration alerts and fires native('notify') on running -> completed and * -> waiting_permission when unfocused", () => {
    const { rerender } = renderHook(
      ({
        sessionsData,
        windowVisible,
      }: {
        sessionsData: IdeProjectsSessionsResponse | undefined;
        windowVisible: boolean;
      }) =>
        useClaudeNotifications({
          sessionsData,
          windowVisible,
        }),
      {
        initialProps: {
          windowVisible: false,
          sessionsData: makeSessions([
            {
              id: "sess-1",
              title: "重构代理网关",
              updated_at: 1000,
              activity: "running",
            },
            {
              id: "sess-old",
              title: "历史已完成会话",
              updated_at: 900,
              activity: "completed",
            },
          ]),
        },
      },
    );

    // 1. Initial hydration never spams notifications even when windowVisible is false
    expect(native).not.toHaveBeenCalled();

    // 2. While windowVisible is true, transitions update tracking without firing OS notifications
    rerender({
      windowVisible: true,
      sessionsData: makeSessions([
        {
          id: "sess-1",
          title: "重构代理网关",
          updated_at: 1010,
          activity: "completed",
        },
      ]),
    });
    expect(native).not.toHaveBeenCalled();

    // 3. Transition * -> waiting_permission while unfocused fires native("notify")
    rerender({
      windowVisible: false,
      sessionsData: makeSessions([
        {
          id: "sess-1",
          title: "重构代理网关",
          updated_at: 1020,
          activity: "waiting_permission",
          activity_summary: "Bash: go test ./...",
        },
      ]),
    });
    expect(native).toHaveBeenCalledTimes(1);
    expect(native).toHaveBeenCalledWith("notify", {
      id: "claude-waiting_permission-sess-1",
      title: "Claude 等待确认 · ladybox",
      body: "Bash: go test ./...",
      project: "/workspace/ladybox",
      session_id: "sess-1",
    });

    // 4. Transition running -> completed while unfocused fires native("notify") with custom_title
    rerender({
      windowVisible: false,
      sessionsData: makeSessions([
        {
          id: "sess-1",
          title: "重构代理网关",
          custom_title: "代理网关压测",
          updated_at: 1030,
          activity: "running",
        },
      ]),
    });
    expect(native).toHaveBeenCalledTimes(1);

    rerender({
      windowVisible: false,
      sessionsData: makeSessions([
        {
          id: "sess-1",
          title: "重构代理网关",
          custom_title: "代理网关压测",
          updated_at: 1040,
          activity: "completed",
        },
      ]),
    });
    expect(native).toHaveBeenCalledTimes(2);
    expect(native).toHaveBeenLastCalledWith("notify", {
      id: "claude-completed-sess-1",
      title: "Claude 已完成 · ladybox",
      body: "代理网关压测",
      project: "/workspace/ladybox",
      session_id: "sess-1",
    });
  });

  it("falls back to Web Notification when native bridge is unavailable, no-ops if denied, and routes ladybox:notification-click", () => {
    vi.mocked(nativeAvailable).mockReturnValue(false);
    const createdNotifications: Array<{
      title: string;
      options?: NotificationOptions;
      onclick: (() => void) | null;
      close: () => void;
    }> = [];

    class MockNotification {
      static permission: NotificationPermission = "granted";
      static requestPermission = vi.fn(async () => MockNotification.permission);
      title: string;
      options?: NotificationOptions;
      onclick: (() => void) | null = null;
      close = vi.fn();

      constructor(title: string, options?: NotificationOptions) {
        this.title = title;
        this.options = options;
        createdNotifications.push(this);
      }
    }
    globalThis.Notification = MockNotification as unknown as typeof Notification;

    const onFocusSession = vi.fn();
    const { rerender } = renderHook(
      ({ sessionsData }: { sessionsData: IdeProjectsSessionsResponse }) =>
        useClaudeNotifications({
          sessionsData,
          windowVisible: false,
          onFocusSession,
        }),
      {
        initialProps: {
          sessionsData: makeSessions([
            { id: "sess-web", title: "修复样式", updated_at: 100, activity: "running" },
          ]),
        },
      },
    );

    rerender({
      sessionsData: makeSessions([
        { id: "sess-web", title: "修复样式", updated_at: 120, activity: "completed" },
      ]),
    });

    expect(createdNotifications).toHaveLength(1);
    expect(createdNotifications[0]?.title).toBe("Claude 已完成 · ladybox");

    // Clicking Web Notification dispatches ladybox:notification-click -> invokes onFocusSession
    act(() => {
      createdNotifications[0]?.onclick?.();
    });
    expect(onFocusSession).toHaveBeenCalledWith("/workspace/ladybox", "sess-web");

    // Direct native macOS ladybox:notification-click custom event with session_id also routes cleanly
    act(() => {
      window.dispatchEvent(
        new CustomEvent("ladybox:notification-click", {
          detail: { project: "/workspace/other", session_id: "sess-native" },
        }),
      );
    });
    expect(onFocusSession).toHaveBeenCalledWith("/workspace/other", "sess-native");

    // Denied Web Notification silently no-ops
    MockNotification.permission = "denied";
    rerender({
      sessionsData: makeSessions([
        { id: "sess-web", title: "修复样式", updated_at: 130, activity: "waiting_permission" },
      ]),
    });
    expect(createdNotifications).toHaveLength(1);
  });

  it("fires notifications when window loses focus via Cmd+Tab (blur / cage-window-deactivated) while still visible, and respects iframe focus", () => {
    const { rerender } = renderHook(
      ({ sessionsData }: { sessionsData: IdeProjectsSessionsResponse }) =>
        useClaudeNotifications({
          sessionsData,
          windowVisible: true,
        }),
      {
        initialProps: {
          sessionsData: makeSessions([
            { id: "sess-cmdtab", title: "后台构建", updated_at: 200, activity: "running" },
          ]),
        },
      },
    );
    expect(native).not.toHaveBeenCalled();

    // 1. Clicking inside embedded code-server iframe blurs parent window while activeElement is IFRAME -> stays foreground
    const iframe = document.createElement("iframe");
    document.body.appendChild(iframe);
    iframe.focus();
    window.dispatchEvent(new Event("blur"));
    rerender({
      sessionsData: makeSessions([
        { id: "sess-cmdtab", title: "后台构建", updated_at: 210, activity: "completed" },
      ]),
    });
    expect(native).not.toHaveBeenCalled();

    // 2. Cmd+Tab away while iframe is focused fires Electron's cage-window-deactivated -> marks background and alerts
    rerender({
      sessionsData: makeSessions([
        { id: "sess-cmdtab", title: "后台构建", updated_at: 220, activity: "running" },
      ]),
    });
    window.dispatchEvent(new Event("cage-window-deactivated"));
    rerender({
      sessionsData: makeSessions([
        { id: "sess-cmdtab", title: "后台构建", updated_at: 230, activity: "completed" },
      ]),
    });
    expect(native).toHaveBeenCalledTimes(1);
    expect(native).toHaveBeenLastCalledWith(
      "notify",
      expect.objectContaining({
        id: "claude-completed-sess-cmdtab",
        title: "Claude 已完成 · ladybox",
      }),
    );

    // 3. Returning focus suppresses alerts again; plain window blur (non-iframe) alerts on waiting_permission
    iframe.remove();
    window.dispatchEvent(new Event("focus"));
    rerender({
      sessionsData: makeSessions([
        { id: "sess-cmdtab", title: "后台构建", updated_at: 240, activity: "waiting_permission" },
      ]),
    });
    expect(native).toHaveBeenCalledTimes(1);

    rerender({
      sessionsData: makeSessions([
        { id: "sess-cmdtab", title: "后台构建", updated_at: 250, activity: "running" },
      ]),
    });
    window.dispatchEvent(new Event("blur"));
    rerender({
      sessionsData: makeSessions([
        {
          id: "sess-cmdtab",
          title: "后台构建",
          updated_at: 260,
          activity: "waiting_permission",
          activity_summary: "Edit: App.tsx",
        },
      ]),
    });
    expect(native).toHaveBeenCalledTimes(2);
    expect(native).toHaveBeenLastCalledWith(
      "notify",
      expect.objectContaining({
        id: "claude-waiting_permission-sess-cmdtab",
        body: "Edit: App.tsx",
      }),
    );
  });
});
