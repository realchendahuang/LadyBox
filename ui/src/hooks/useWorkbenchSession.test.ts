import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ControlDispatchCallbacks, ControlWSState } from "../api/control-ws";
import { queryKeys } from "../api/query-client";
import {
  useClientContextStore,
  useIdeStore,
  useOverlayStore,
  useWorkbenchStore,
  useWorkspaceStore,
} from "../stores";
import { useWorkbenchSession } from "./useWorkbenchSession";

const mockApi = vi.fn<(path: string, body?: unknown, ...args: unknown[]) => Promise<unknown>>();
const mockNative = vi.fn<(action: string, ...args: unknown[]) => Promise<unknown>>(
  async () => true,
);
let mockNativeAvailable = false;
let latestCallbacks: ControlDispatchCallbacks | undefined;

const wsState: ControlWSState = {
  status: "connected",
  lastSeq: 0,
  reconnectAttempt: 0,
  lastHello: null,
};

vi.mock("../api", () => ({
  api: (path: string, body?: unknown, ...args: unknown[]) => mockApi(path, body, ...args),
  apiClient: {
    GET: async (url: string) => ({
      data: await mockApi(url.replace(/^\/api/, "")),
      response: { ok: true, status: 200 },
    }),
    POST: async (
      url: string,
      options?: { params?: { path?: Record<string, string> }; body?: unknown },
    ) => {
      let resolved = url.replace(/^\/api/, "");
      for (const [key, value] of Object.entries(options?.params?.path ?? {})) {
        resolved = resolved.replace(`{${key}}`, value);
      }
      return {
        data: await mockApi(resolved, options?.body ?? {}),
        response: { ok: true, status: 200 },
      };
    },
  },
  unwrapApi: async <T>(promise: Promise<{ data?: T }>) => (await promise).data as T,
  native: (action: string, ...args: unknown[]) => mockNative(action, ...args),
  nativeAvailable: () => mockNativeAvailable,
}));

vi.mock("../api/control-ws", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/control-ws")>();
  return {
    ...actual,
    useControlWebSocket: (options: { callbacks?: ControlDispatchCallbacks }) => {
      latestCallbacks = options.callbacks;
      return wsState;
    },
  };
});

function createWrapper(client: QueryClient) {
  return ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children);
}

describe("useWorkbenchSession", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    useWorkbenchStore.getState().reset();
    useWorkspaceStore.getState().reset();
    useIdeStore.getState().reset();
    useOverlayStore.getState().reset();
    useClientContextStore.setState({
      context: { mode: "local", connection_id: "local" },
    });
    mockNativeAvailable = false;
    latestCallbacks = undefined;
  });

  afterEach(() => {
    history.replaceState(null, "", "/");
  });

  it("exchanges hash session token, acknowledges native workbenchReady, and forwards WS clipboard", async () => {
    mockNativeAvailable = true;
    history.replaceState(null, "", "/#secret-token");
    mockApi.mockImplementation(async (path: string) => {
      if (path === "/session") return {};
      if (path === "/settings") return { timezone: "UTC" };
      if (path === "/proxy") return { active: true, selected: "n1" };
      if (path === "/status") {
        return {
          ready: true,
          vm_running: true,
          workspace: "/workspace/demo",
          job: { running: false },
        };
      }
      if (path === "/browser/tabs") {
        return { active: "b1", tabs: [{ id: "b1", kind: "web", title: "Home" }] };
      }
      return {};
    });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const receiveCopy = vi.fn(async () => {});
    const remoteRef = {
      current: {
        focus: vi.fn(),
        edit: vi.fn(() => false),
        copy: vi.fn(),
        paste: vi.fn(),
        pasteText: vi.fn(),
        transfer: vi.fn(),
        receiveCopy,
      },
    };
    const browserDismissedRef = { current: false };

    const { result } = renderHook(() => useWorkbenchSession({ remoteRef, browserDismissedRef }), {
      wrapper: createWrapper(client),
    });

    await waitFor(() => {
      expect(result.current.status?.ready).toBe(true);
    });
    expect(mockApi).toHaveBeenCalledWith("/session", { token: "secret-token" });
    expect(location.hash).toBe("");
    await waitFor(() => {
      expect(mockNative).toHaveBeenCalledWith("workbenchReady");
    });

    await waitFor(() => {
      expect(useWorkspaceStore.getState().tabs).toHaveLength(1);
    });

    act(() => {
      latestCallbacks?.onBrowserClipboard?.({ text: "copied" }, "clipboard");
    });
    expect(receiveCopy).toHaveBeenCalledWith({ text: "copied" });
  });

  it("automatically reveals right-side browser drawer when guest opens a new active browser tab (e.g. OAuth)", async () => {
    mockApi.mockImplementation(async (path: string) => {
      if (path === "/settings") return { timezone: "UTC" };
      if (path === "/proxy") return null;
      if (path === "/status") {
        return {
          ready: true,
          vm_running: true,
          workspace: "/workspace/demo",
          job: { running: false },
        };
      }
      if (path === "/browser/tabs") {
        return { active: "b1", tabs: [{ id: "b1", kind: "web", title: "Home" }] };
      }
      return {};
    });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    renderHook(
      () =>
        useWorkbenchSession({
          remoteRef: { current: null },
          browserDismissedRef: { current: false },
        }),
      { wrapper: createWrapper(client) },
    );

    await waitFor(() => {
      expect(useWorkspaceStore.getState().tabs.map((t) => t.id)).toEqual(["b1"]);
    });
    expect(useIdeStore.getState().browserDrawerOpen).toBe(false);

    // Guest Chromium opens a brand-new OAuth tab -> right-side browser drawer opens automatically
    act(() => {
      useWorkspaceStore.getState().setBrowser({
        active: "b-oauth",
        tabs: [
          { id: "b1", kind: "web", title: "Home" },
          { id: "b-oauth", kind: "web", title: "Claude Sign In", url: "https://claude.ai/oauth" },
        ],
      });
    });

    await waitFor(() => {
      expect(useIdeStore.getState().browserDrawerOpen).toBe(true);
      expect(useWorkspaceStore.getState().tabs.map((t) => t.id)).toEqual(["b1", "b-oauth"]);
    });
  });

  it("sets connectionError when /status refetch fails after initial success and syncs data-window-visible", async () => {
    let failStatus = false;
    mockApi.mockImplementation(async (path: string) => {
      if (path === "/settings") return { timezone: "UTC" };
      if (path === "/proxy") return null;
      if (path === "/status") {
        if (failStatus) throw new Error("backend unreachable");
        return {
          ready: true,
          vm_running: true,
          workspace: "/workspace/demo",
          job: { running: false },
        };
      }
      if (path === "/browser/tabs") return { tabs: [] };
      return {};
    });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const remoteRef = { current: null };
    const browserDismissedRef = { current: false };
    const { result } = renderHook(() => useWorkbenchSession({ remoteRef, browserDismissedRef }), {
      wrapper: createWrapper(client),
    });

    await waitFor(() => {
      expect(result.current.status?.ready).toBe(true);
      expect(useWorkbenchStore.getState().connectionError).toBe("");
    });
    expect(document.documentElement.dataset.windowVisible).toBe("true");

    act(() => {
      (window as { cageWindowVisible?: boolean }).cageWindowVisible = false;
      window.dispatchEvent(new Event("cage-window-visibility"));
    });
    expect(document.documentElement.dataset.windowVisible).toBe("false");
    act(() => {
      (window as { cageWindowVisible?: boolean }).cageWindowVisible = true;
      window.dispatchEvent(new Event("cage-window-visibility"));
    });
    expect(document.documentElement.dataset.windowVisible).toBe("true");

    failStatus = true;
    await act(async () => {
      await result.current.refreshStatus();
    });
    await waitFor(() => {
      expect(useWorkbenchStore.getState().connectionError).toContain("backend unreachable");
    });
  });

  it("clears stale browser snapshot, tabs, and infinite browser.tabs cache across Stop -> Start", async () => {
    let phase: "running1" | "stopped" | "running2" = "running1";
    let browserTabsFetchCount = 0;

    mockApi.mockImplementation(async (path: string) => {
      if (path === "/settings") return { timezone: "UTC" };
      if (path === "/proxy") return null;
      if (path === "/status") {
        return {
          ready: phase !== "stopped",
          vm_running: phase !== "stopped",
          workspace: "/workspace/demo",
          job: { running: false },
        };
      }
      if (path === "/browser/tabs") {
        browserTabsFetchCount += 1;
        if (phase === "running1") {
          return {
            active: "old-cdp-tab",
            tabs: [
              { id: "old-cdp-tab", kind: "web", title: "Preview", url: "http://localhost:18999/" },
            ],
          };
        }
        return {
          active: "new-cdp-tab",
          tabs: [{ id: "new-cdp-tab", kind: "web", title: "Bing", url: "https://www.bing.com/" }],
        };
      }
      return {};
    });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const remoteRef = { current: null };
    const browserDismissedRef = { current: false };
    const { result } = renderHook(() => useWorkbenchSession({ remoteRef, browserDismissedRef }), {
      wrapper: createWrapper(client),
    });

    await waitFor(() => {
      expect(useWorkspaceStore.getState().tabs.map((t) => t.id)).toEqual(["old-cdp-tab"]);
      expect(useWorkspaceStore.getState().browser.tabs.map((t) => t.id)).toEqual(["old-cdp-tab"]);
    });
    expect(browserTabsFetchCount).toBe(1);

    phase = "stopped";
    act(() => {
      client.setQueryData(queryKeys.status(), {
        ready: false,
        vm_running: false,
        workspace: "/workspace/demo",
        job: { running: false },
      });
    });
    await waitFor(() => {
      expect(result.current.status?.vm_running).toBe(false);
      expect(useWorkspaceStore.getState().tabs).toEqual([]);
      expect(useWorkspaceStore.getState().browser.tabs).toEqual([]);
      expect(useWorkspaceStore.getState().browser.active).toBeUndefined();
      expect(client.getQueryData(queryKeys.browser.tabs())).toBeUndefined();
    });
    expect(browserTabsFetchCount).toBe(1);

    phase = "running2";
    act(() => {
      client.setQueryData(queryKeys.status(), {
        ready: true,
        vm_running: true,
        workspace: "/workspace/demo",
        job: { running: false },
      });
    });
    await waitFor(() => {
      expect(result.current.status?.ready).toBe(true);
      expect(useWorkspaceStore.getState().tabs.map((t) => t.id)).toEqual(["new-cdp-tab"]);
      expect(useWorkspaceStore.getState().browser.tabs.map((t) => t.id)).toEqual(["new-cdp-tab"]);
    });
    expect(browserTabsFetchCount).toBe(2);
  });

  it("clears optimistic startRequest when superseded by a stop job", async () => {
    mockApi.mockImplementation(async (path: string) => {
      if (path === "/settings") return { timezone: "UTC" };
      if (path === "/proxy") return null;
      if (path === "/status") {
        return {
          ready: true,
          vm_running: true,
          workspace: "/workspace/demo",
          job: { id: "job-prev", running: false, kind: "start" },
        };
      }
      if (path === "/browser/tabs") return { tabs: [] };
      return {};
    });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { result } = renderHook(
      () =>
        useWorkbenchSession({
          remoteRef: { current: null },
          browserDismissedRef: { current: false },
        }),
      { wrapper: createWrapper(client) },
    );

    await waitFor(() => {
      expect(result.current.status?.ready).toBe(true);
    });

    act(() => {
      useWorkbenchStore.getState().setStartRequest({ id: "job-start-A" });
    });
    expect(result.current.status?.job?.kind).toBe("start");

    act(() => {
      client.setQueryData(queryKeys.status(), {
        ready: false,
        vm_running: true,
        workspace: "/workspace/demo",
        job: { id: "job-stop-B", running: true, kind: "stop", message: "正在停止…" },
      });
    });

    await waitFor(() => {
      expect(useWorkbenchStore.getState().startRequest).toBeNull();
      expect(result.current.status?.job?.id).toBe("job-stop-B");
      expect(result.current.status?.job?.kind).toBe("stop");
    });
  });
});
