import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InitializationGate } from "./initialization";
import { InitializationDetails } from "./initialization-checks";
import { useClientContextStore } from "./stores";

const mockApi = vi.fn();
const mockNative = vi.fn();

vi.mock("./api", () => ({
  api: (...args: unknown[]) => mockApi(...args),
  native: (...args: unknown[]) => mockNative(...args),
  nativeAvailable: () => false,
}));

function makeTestClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
}

describe("InitializationGate & InitializationDetails", () => {
  beforeEach(() => {
    useClientContextStore.getState().reset();
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
  });

  afterEach(() => {
    mockApi.mockReset();
    mockNative.mockReset();
    useClientContextStore.getState().reset();
  });

  it("retries /environment/initialization after connection error and transitions to workbench when not required", async () => {
    let calls = 0;
    mockApi.mockImplementation(async (path: string) => {
      if (path === "/environment/initialization") {
        calls += 1;
        if (calls === 1) throw new Error("后台暂不可达");
        return { required: false };
      }
      return {};
    });

    render(
      <QueryClientProvider client={makeTestClient()}>
        <InitializationGate>
          <div data-testid="workbench-child">Workbench Mounted</div>
        </InitializationGate>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("继续准备 Lady Box")).toBeInTheDocument();
    expect(screen.getByText("后台暂不可达")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "重新连接" }));

    expect(await screen.findByTestId("workbench-child")).toBeInTheDocument();
  });

  it("renders Onboarding Wizard for required initialization and renders InitializationDetails", async () => {
    mockApi.mockImplementation(async (path: string, body?: Record<string, unknown>) => {
      if (path === "/environment/initialization" && !body) {
        return { required: true };
      }
      if (path === "/status") {
        return { ready: false, vm_running: false, job: {} };
      }
      if (path === "/proxy") {
        return { active: false, running: false, core_available: true, port: 17896, sources: [] };
      }
      if (path === "/environment/storage") {
        return { directory: "/tmp/lb", suggested_directory: "/tmp/lb" };
      }
      if (path === "/environment/guest-profile") {
        return { editable: true, profile: {} };
      }
      return {};
    });

    render(
      <QueryClientProvider client={makeTestClient()}>
        <InitializationGate>
          <div>Done</div>
        </InitializationGate>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByRole("heading", { name: "为 Lady Box 准备独立环境" }),
    ).toBeInTheDocument();

    render(
      <InitializationDetails
        status={{
          job: { running: false, message: "检测失败", error: "出口不可达", log: "line1\nline2" },
          safety: {
            report: {
              checks: [
                {
                  id: "proxy",
                  title: "代理连通",
                  state: "failed",
                  evidence: "timeout",
                  remedy: "检查节点",
                },
              ],
            },
          },
        }}
      />,
    );
    expect(screen.getByText("代理连通 · 未通过")).toBeInTheDocument();
    expect(screen.getByText(/line1/)).toBeInTheDocument();
    await waitFor(() => {
      expect(mockApi).toHaveBeenCalledWith("/environment/initialization", { action: "begin" });
    });
  });
});
