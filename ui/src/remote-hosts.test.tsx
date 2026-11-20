import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAppQueryClient } from "./api/query-client";
import { ClientRoot } from "./remote-hosts";

const mockApi = vi.fn();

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

describe("ClientRoot local gateway", () => {
  afterEach(() => {
    mockApi.mockReset();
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
});
