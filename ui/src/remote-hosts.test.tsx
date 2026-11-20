import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAppQueryClient } from "./api/query-client";
import { ClientRoot, useSSHNavigation } from "./remote-hosts";

const mockApi = vi.fn();

vi.mock("./api", () => ({
  ApiError: class ApiError extends Error {
    status = 0;
  },
  api: (...args: unknown[]) => mockApi(...args),
  native: vi.fn(async () => false),
  nativeAvailable: () => false,
}));

function ChildHarness() {
  const ssh = useSSHNavigation();
  return (
    <div>
      <span>工作台就绪</span>
      {ssh && (
        <button type="button" onClick={ssh.open}>
          切换远程
        </button>
      )}
    </div>
  );
}

describe("ClientRoot & remote-hosts", () => {
  afterEach(() => {
    mockApi.mockReset();
    localStorage.clear();
    sessionStorage.clear();
  });

  it("connects local mode via /client/context query and exposes useSSHNavigation", async () => {
    mockApi.mockImplementation(async (path: string) => {
      if (path === "/client/context") {
        return {
          mode: "local",
          connection_id: "conn-local",
          desktop_gateway: false,
        };
      }
      if (path === "/client/hosts") {
        return {
          hosts: [
            {
              id: "h1",
              name: "Tokyo Dev",
              host: "10.0.0.5",
              port: 22,
              user: "cage",
              auth: { kind: "agent" },
            },
          ],
        };
      }
      if (path === "/client/local-status") {
        return { known: true, running: false, service_running: true };
      }
      return {};
    });

    const client = createAppQueryClient();
    render(
      <QueryClientProvider client={client}>
        <ClientRoot>
          <ChildHarness />
        </ClientRoot>
      </QueryClientProvider>,
    );

    expect(screen.getByText("正在连接 Lady Box…")).toBeInTheDocument();

    await waitFor(() => {
      expect(screen.getByText("工作台就绪")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "切换远程" }));
    expect(screen.getByRole("complementary", { name: "SSH 主机" })).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByText("Tokyo Dev")).toBeInTheDocument();
    });
  });

  it("renders SSH host picker in disconnected remote state and opens new host form", async () => {
    mockApi.mockImplementation(async (path: string) => {
      if (path === "/client/context") {
        return {
          mode: "remote",
          connection_id: "conn-none",
          desktop_gateway: true,
          client_only: true,
          connection: { state: "disconnected" },
        };
      }
      if (path === "/client/hosts") {
        return { hosts: [] };
      }
      if (path === "/client/local-status") {
        return { known: true, available: false };
      }
      return {};
    });

    const client = createAppQueryClient();
    render(
      <QueryClientProvider client={client}>
        <ClientRoot>
          <ChildHarness />
        </ClientRoot>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole("complementary", { name: "SSH 主机" })).toBeInTheDocument();
      expect(screen.getByText("还没有远程主机")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "添加主机" }));
    expect(screen.getByRole("dialog", { name: "添加远程主机" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "保存主机" })).toBeInTheDocument();
  });
});
