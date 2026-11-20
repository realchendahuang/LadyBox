import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useWorkbenchStore } from "../stores";
import { useTailnetLoginMonitor } from "./useTailnetLoginMonitor";

const mockApi = vi.fn();

vi.mock("../api", () => ({
  api: (...args: unknown[]) => mockApi(...args),
}));

function createWrapper() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children);
}

describe("useTailnetLoginMonitor", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useWorkbenchStore.getState().reset();
  });

  it("opens tailscale management page once tailnet backend transitions to Running", async () => {
    mockApi.mockResolvedValue({
      enabled: true,
      backend: "Running",
      return_id: "ret-1",
    });
    useWorkbenchStore.setState({
      tailnetLogin: { tabId: "tab-ts", returnID: "ret-1" },
      settingsOpen: false,
      managementPage: "",
      desktopOpen: false,
    });

    renderHook(() => useTailnetLoginMonitor({ ready: true, showHome: false }), {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      expect(useWorkbenchStore.getState().managementPage).toBe("tailscale");
    });
    expect(useWorkbenchStore.getState().tailnetLogin).toBeNull();
  });

  it("clears tailnetLogin when backend reports tailscale disabled", async () => {
    mockApi.mockResolvedValue({ enabled: false });
    useWorkbenchStore.setState({
      tailnetLogin: { tabId: "tab-ts", returnID: "ret-1" },
    });

    renderHook(() => useTailnetLoginMonitor({ ready: true, showHome: false }), {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      expect(useWorkbenchStore.getState().tailnetLogin).toBeNull();
    });
    expect(useWorkbenchStore.getState().managementPage).toBe("");
  });
});
