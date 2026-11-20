import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InitializationGate } from "./initialization";
import {
  InitializationChecks,
  InitializationDetails,
  initializationRecovery,
} from "./initialization-checks";
import { useClientContextStore } from "./stores";

const mockApi = vi.fn();
const mockNative = vi.fn();

vi.mock("./api", () => ({
  api: (...args: unknown[]) => mockApi(...args),
  native: (...args: unknown[]) => mockNative(...args),
  nativeAvailable: () => false,
}));

vi.mock("./macos-first-setup", () => ({
  MacOSFirstSetup: ({ onComplete }: { onComplete: () => void }) => (
    <div data-testid="mac-first-setup">
      <button type="button" onClick={onComplete}>
        完成初次设置
      </button>
    </div>
  ),
}));

vi.mock("./remote-hosts", () => ({
  useSSHNavigation: () => ({ open: vi.fn() }),
}));

function makeTestClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
}

describe("InitializationGate & InitializationChecks", () => {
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

  it("bypasses onboarding immediately in remote client mode", () => {
    useClientContextStore.getState().setContext({
      mode: "remote",
      connection_id: "conn-remote",
    });

    render(
      <QueryClientProvider client={makeTestClient()}>
        <InitializationGate>
          <div data-testid="workbench-child">Ready</div>
        </InitializationGate>
      </QueryClientProvider>,
    );

    expect(screen.getByTestId("workbench-child")).toBeInTheDocument();
    expect(mockApi).not.toHaveBeenCalled();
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

  it("renders MacOSFirstSetup when initial_mac_setup is true and moves to wizard once complete", async () => {
    mockApi.mockImplementation(async (path: string, body?: Record<string, unknown>) => {
      if (path === "/environment/initialization" && !body) {
        return { initial_mac_setup: true, required: true };
      }
      if (path === "/status") {
        return { ready: false, vm_running: false, job: {} };
      }
      if (path === "/proxy") {
        return { active: false, running: false, core_available: true, port: 17896, sources: [] };
      }
      if (path === "/environment/guest-systems") {
        return {
          fresh: true,
          system: "debian-13",
          available: true,
          linux_systems: ["debian-13", "ubuntu-24.04"],
        };
      }
      if (path === "/environment/storage") {
        return { directory: "/tmp/lb", suggested_directory: "/tmp/lb" };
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

    expect(await screen.findByTestId("mac-first-setup")).toBeInTheDocument();

    mockApi.mockImplementation(async (path: string) => {
      if (path === "/environment/initialization") return { required: false };
      return {};
    });

    fireEvent.click(screen.getByRole("button", { name: "完成初次设置" }));
    await waitFor(() => {
      expect(screen.getByText("Done")).toBeInTheDocument();
    });
  });

  it("extracts macOS recovery info and triggers check/workspace/update callbacks in InitializationChecks", () => {
    expect(initializationRecovery({ guest_system: "debian-13" })).toBeNull();
    expect(
      initializationRecovery({
        guest_system: "macos",
        workspace: "/Users/dev/proj",
        project_errors: [
          { path: "/Users/dev/proj", recovery: "project-approval", message: "等待工作区授权" },
        ],
      }),
    ).toEqual({
      path: "/Users/dev/proj",
      recovery: "project-approval",
      message: "等待工作区授权",
      workspace: "/Users/dev/proj",
    });

    const onWorkspace = vi.fn();
    const onCheck = vi.fn();
    const onUpdate = vi.fn();

    const { rerender } = render(
      <InitializationChecks
        status={{
          guest_system: "macos",
          ready: true,
          workspace: "/Users/dev/proj",
          project_errors: [
            { path: "/Users/dev/proj", recovery: "project-approval", message: "需要授权" },
          ],
        }}
        onWorkspace={onWorkspace}
        onCheck={onCheck}
        onStart={vi.fn()}
        onRestart={vi.fn()}
        onUpdate={onUpdate}
        onDiagnostics={vi.fn()}
      />,
    );

    expect(screen.getByText("允许虚拟 Mac 访问工作区")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "打开工作区授权" }));
    expect(onWorkspace).toHaveBeenCalledWith("/Users/dev/proj");

    rerender(
      <InitializationChecks
        status={{
          guest_system: "macos",
          ready: true,
          job: { error: "环境组件需同步", recovery: "environment-update" },
        }}
        onWorkspace={onWorkspace}
        onCheck={onCheck}
        onStart={vi.fn()}
        onRestart={vi.fn()}
        onUpdate={onUpdate}
        onDiagnostics={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "同步环境组件" }));
    expect(onUpdate).toHaveBeenCalledTimes(1);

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
  });
});
