import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ControlDispatchCallbacks, ControlWSState } from "../api/control-ws";
import {
  useClientContextStore,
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
      if (path === "/terminals") return [];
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

  it("migrates legacy terminal metadata from localStorage when terminal is ready", async () => {
    localStorage.setItem(
      "cage-tab-layout",
      JSON.stringify({
        "/workspace/demo": {
          "terminal:term-1": { title: "Custom CLI", pinned: true },
        },
      }),
    );
    mockApi.mockImplementation(async (path: string, body?: unknown) => {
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
      if (path === "/browser/tabs") return { tabs: [] };
      if (path === "/terminals") {
        return [
          {
            id: "term-1",
            kind: "claude",
            workspace: "/workspace/demo",
            cli_session_id: "sess-1",
            metadata_set: false,
            title: "Original",
          },
        ];
      }
      if (path === "/terminals/term-1/metadata") {
        return { ...(body as object), custom_title: "Custom CLI", metadata_set: true };
      }
      return {};
    });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const remoteRef = { current: null };
    const browserDismissedRef = { current: false };
    renderHook(() => useWorkbenchSession({ remoteRef, browserDismissedRef }), {
      wrapper: createWrapper(client),
    });

    await waitFor(() => {
      expect(mockApi).toHaveBeenCalledWith("/terminals/term-1/metadata", {
        title: "Custom CLI",
        pinned: true,
      });
    });
    await waitFor(() => {
      const termTab = useWorkspaceStore.getState().tabs.find((t) => t.id === "terminal:term-1");
      expect(termTab?.custom_title).toBe("Custom CLI");
      expect(termTab?.pinned).toBe(true);
    });
  });
});
