import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAppQueryClient } from "./api/query-client";
import { ClientRoot } from "./remote-hosts";
import { useWorkbenchStore } from "./stores";

const mockApi = vi.fn();
let mockWsConnected = true;

vi.mock("./api", () => ({
  ApiError: class ApiError extends Error {
    status: number;
    constructor(status: number, message: string) {
      super(message);
      this.status = status;
    }
  },
  api: (...args: unknown[]) => mockApi(...args),
  native: vi.fn(async () => true),
  nativeAvailable: () => false,
}));

vi.mock("./api/control-ws", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./api/control-ws")>();
  return {
    ...actual,
    useControlWSConnected: () => mockWsConnected,
  };
});

describe("ClientRoot local gateway", () => {
  afterEach(() => {
    mockApi.mockReset();
    mockWsConnected = true;
    useWorkbenchStore.getState().reset();
  });

  it("renders workbench children directly in non-gateway local mode", async () => {
    mockApi.mockImplementation(async (path: string) => {
      if (path === "/client/context") {
        return {
          mode: "local",
          connection_id: "local",
          desktop_gateway: false,
        };
      }
      return {};
    });

    render(
      <QueryClientProvider client={createAppQueryClient()}>
        <ClientRoot>
          <div data-testid="workbench-child">Workbench Ready</div>
        </ClientRoot>
      </QueryClientProvider>,
    );

    expect(await screen.findByTestId("workbench-child")).toBeInTheDocument();
  });

  it("auto-connects local gateway on cold launch", async () => {
    let phase: "none" | "connected" = "none";
    mockApi.mockImplementation(async (path: string) => {
      if (path === "/client/context") {
        return phase === "connected"
          ? {
              mode: "local",
              connection_id: "gen-2",
              desktop_gateway: true,
              connection: { state: "connected" },
            }
          : {
              mode: "none",
              connection_id: "gen-1",
              desktop_gateway: true,
            };
      }
      if (path === "/client/local-status") {
        return { available: true, known: true, service_running: false };
      }
      if (path === "/client/candidate") {
        return {
          id: "gen-2",
          mode: "local",
          connection: { state: "connected" },
        };
      }
      if (path === "/client/commit") {
        phase = "connected";
        return {
          mode: "local",
          connection_id: "gen-2",
          desktop_gateway: true,
          connection: { state: "connected" },
        };
      }
      return {};
    });

    render(
      <QueryClientProvider client={createAppQueryClient()}>
        <ClientRoot>
          <div data-testid="workbench-child">Local Gateway Connected</div>
        </ClientRoot>
      </QueryClientProvider>,
    );

    expect(await screen.findByTestId("workbench-child")).toBeInTheDocument();
    expect(mockApi).toHaveBeenCalledWith("/client/candidate", {
      connection_id: "gen-1",
      mode: "local",
    });
    expect(mockApi).toHaveBeenCalledWith("/client/commit", {
      connection_id: "gen-1",
      candidate_id: "gen-2",
      local_action: "auto",
    });
  });

  it("shows local reconnect button when gateway session is disconnected", async () => {
    mockApi.mockImplementation(async (path: string) => {
      if (path === "/client/context") {
        return {
          mode: "local",
          connection_id: "gen-1",
          desktop_gateway: true,
          connection: { state: "failed", message: "本机工作台连接已断开" },
        };
      }
      if (path === "/client/local-status") {
        return { available: true, known: true, service_running: false };
      }
      return {};
    });

    render(
      <QueryClientProvider client={createAppQueryClient()}>
        <ClientRoot>
          <div data-testid="workbench-child">Should Not Render</div>
        </ClientRoot>
      </QueryClientProvider>,
    );

    expect(await screen.findByRole("heading", { name: "重新连接本机工作台" })).toBeInTheDocument();
    const retry = screen.getByRole("button", { name: "重新连接本机" });
    fireEvent.click(retry);
    await waitFor(() => {
      expect(mockApi).toHaveBeenCalledWith("/client/candidate", {
        connection_id: "gen-1",
        mode: "local",
      });
    });
  });

  it("stops 4s /client/context background polling once connected in local mode", async () => {
    vi.useFakeTimers();
    try {
      mockApi.mockImplementation(async (path: string) => {
        if (path === "/client/context") {
          return {
            mode: "local",
            connection_id: "local",
            desktop_gateway: true,
            connection: { state: "connected" },
          };
        }
        return {};
      });

      render(
        <QueryClientProvider client={createAppQueryClient()}>
          <ClientRoot>
            <div data-testid="workbench-child">Connected Local</div>
          </ClientRoot>
        </QueryClientProvider>,
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(screen.getByTestId("workbench-child")).toBeInTheDocument();
      const callsAfterReady = mockApi.mock.calls.filter(([p]) => p === "/client/context").length;
      expect(callsAfterReady).toBe(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(12_000);
      });
      expect(mockApi.mock.calls.filter(([p]) => p === "/client/context").length).toBe(
        callsAfterReady,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("immediately refreshes and resumes 4s /client/context polling when desktop gateway ControlWS drops or connectionError appears", async () => {
    vi.useFakeTimers();
    try {
      let connectionState: "connected" | "disconnected" = "connected";
      mockApi.mockImplementation(async (path: string) => {
        if (path === "/client/context") {
          return {
            mode: "local",
            connection_id: "gen-1",
            desktop_gateway: true,
            connection: {
              state: connectionState,
              ...(connectionState === "disconnected" ? { message: "本机服务已重启" } : {}),
            },
          };
        }
        if (path === "/client/local-status") {
          return { available: true, known: true, service_running: false };
        }
        return {};
      });

      const client = createAppQueryClient();
      const { rerender, unmount } = render(
        <QueryClientProvider client={client}>
          <ClientRoot>
            <div data-testid="workbench-child">Connected Local</div>
          </ClientRoot>
        </QueryClientProvider>,
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(screen.getByTestId("workbench-child")).toBeInTheDocument();
      expect(mockApi.mock.calls.filter(([p]) => p === "/client/context")).toHaveLength(1);

      // While WS is connected and no connectionError exists, 4s polling stays paused.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(8_000);
      });
      expect(mockApi.mock.calls.filter(([p]) => p === "/client/context")).toHaveLength(1);

      // ControlWS drops -> immediately probes /client/context and resumes 4s polling.
      mockWsConnected = false;
      rerender(
        <QueryClientProvider client={client}>
          <ClientRoot>
            <div data-testid="workbench-child">Connected Local</div>
          </ClientRoot>
        </QueryClientProvider>,
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });
      const callsAfterDrop = mockApi.mock.calls.filter(([p]) => p === "/client/context").length;
      expect(callsAfterDrop).toBe(2);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(4_050);
      });
      expect(mockApi.mock.calls.filter(([p]) => p === "/client/context").length).toBeGreaterThan(
        callsAfterDrop,
      );

      // Restoring WS pauses polling again until connectionError appears.
      mockWsConnected = true;
      rerender(
        <QueryClientProvider client={client}>
          <ClientRoot>
            <div data-testid="workbench-child">Connected Local</div>
          </ClientRoot>
        </QueryClientProvider>,
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });
      const callsAfterRestore = mockApi.mock.calls.filter(([p]) => p === "/client/context").length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(8_000);
      });
      expect(mockApi.mock.calls.filter(([p]) => p === "/client/context")).toHaveLength(
        callsAfterRestore,
      );

      // Setting connectionError triggers immediate probe and transitions UI when backend reports disconnected.
      connectionState = "disconnected";
      await act(async () => {
        useWorkbenchStore.getState().setConnectionError("backend unreachable");
        await vi.advanceTimersByTimeAsync(50);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(mockApi.mock.calls.filter(([p]) => p === "/client/context")).toHaveLength(
        callsAfterRestore + 1,
      );
      expect(screen.getByRole("heading", { name: "重新连接本机工作台" })).toBeInTheDocument();
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });
});
