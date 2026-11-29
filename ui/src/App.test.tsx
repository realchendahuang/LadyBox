import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppContent } from "./App";
import type { ControlEnvelope, ControlWSState } from "./api/control-ws";
import {
  useClientContextStore,
  useOverlayStore,
  useWorkbenchStore,
  useWorkspaceStore,
} from "./stores";

const mockApi = vi.fn<(path: string, ...args: unknown[]) => Promise<unknown>>();
const mockNative = vi.fn<(action: string, ...args: unknown[]) => Promise<unknown>>(
  async () => undefined,
);
let mockNativeAvailable = false;

type DispatchCallback = {
  onHello?: (payload: unknown) => void;
  onStatus?: (payload: unknown) => void;
  onBrowserClipboard?: (clipboard: unknown, kind: "clipboard" | "native-clipboard") => void;
};

let latestControlOptions: {
  enabled?: boolean;
  queryClient: QueryClient;
  callbacks?: DispatchCallback;
} | null = null;
let mockControlState: ControlWSState = {
  status: "connected",
  lastSeq: 0,
  reconnectAttempt: 0,
  lastHello: null,
};

vi.mock("./api", () => ({
  api: (path: string, ...args: unknown[]) => mockApi(path, ...args),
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
  unwrapApi: async <T,>(promise: Promise<{ data?: T }>) => (await promise).data as T,
  native: (action: string, ...args: unknown[]) => mockNative(action, ...args),
  nativeAvailable: () => mockNativeAvailable,
  normalizeURL: (url: string) => url,
}));

vi.mock("./api/control-ws", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./api/control-ws")>();
  return {
    ...actual,
    useControlWebSocket: (options: typeof latestControlOptions) => {
      latestControlOptions = options;
      return mockControlState;
    },
  };
});

vi.mock("./appearance", () => ({
  AppearanceProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  useAppearance: () => ({ appearance: { reducedMotion: "off" } }),
}));

vi.mock("./app-updates", () => ({
  useAppUpdates: () => ({
    state: { phase: "idle" },
    run: vi.fn(),
    available: false,
    startupFailure: "",
    coolingDown: false,
  }),
  AppUpdateButton: () => <button type="button">update</button>,
}));

vi.mock("./browser-downloads", () => ({
  useDownloadNotifications: vi.fn(),
}));

vi.mock("./browser-uploads", () => ({
  BrowserUploads: () => null,
}));

vi.mock("./claude-accounts", () => ({
  useClaudeAccounts: () => ({
    accounts: [],
    detected: null,
    detectionStatus: undefined,
    detectionError: undefined,
    usageRunning: false,
    usageUnavailable: undefined,
    sharedExitWarning: undefined,
    exitNodes: [],
    activeExitNode: "",
    load: vi.fn(),
    error: "",
  }),
  ClaudeAccountsPanel: () => <div data-testid="claude-accounts-panel" />,
}));

vi.mock("./cli-sessions", () => ({
  useCLISessions: () => ({ sessions: [], error: "", loading: false, refresh: vi.fn() }),
  sessionsChanged: vi.fn(),
}));

vi.mock("./setup-progress", () => ({
  SetupProgress: () => <div data-testid="setup-progress" />,
}));

vi.mock("./browser-settings", () => ({
  BrowserSettingsPage: () => <div data-testid="browser-settings-page" />,
}));

vi.mock("./settings", () => ({
  SettingsPanel: ({ initialSection }: { initialSection: string }) => (
    <div data-testid="settings-panel" data-section={initialSection} />
  ),
}));

vi.mock("./project-dialog", () => ({
  ProjectDialog: () => <div data-testid="project-dialog" />,
}));

vi.mock("./safety", () => ({
  SafetyPanel: () => <div data-testid="safety-panel" />,
}));

vi.mock("./project-recovery", () => ({
  ProjectRecovery: () => <div data-testid="project-recovery" />,
}));

vi.mock("./network-latency", () => ({
  NetworkLatency: () => <span data-testid="network-latency" />,
  useNetworkLatency: () => ({
    sample: null,
    displaySample: null,
    delayMs: null,
    isFetching: false,
    refresh: vi.fn(),
  }),
}));

vi.mock("./environment-clock", () => ({
  EnvironmentClock: ({ timezone }: { timezone?: string }) => (
    <time data-testid="env-clock">{timezone || "UTC"}</time>
  ),
}));

vi.mock("./environment-shield", () => ({
  EnvironmentShield: () => <span data-testid="env-shield" />,
}));

vi.mock("./terminal-menu", () => ({
  TerminalMenu: () => <div data-testid="terminal-menu" />,
}));

vi.mock("./pane-headers", () => ({
  ExpandSidebar: ({ onClick }: { onClick: () => void }) => (
    <button type="button" onClick={onClick}>
      expand-sidebar
    </button>
  ),
  ExpandPane: ({ onClick }: { onClick: () => void }) => (
    <button type="button" onClick={onClick}>
      expand-pane
    </button>
  ),
  TerminalHeader: ({ project }: { project: string }) => (
    <div data-testid="terminal-header">{project}</div>
  ),
  BrowserTabRail: () => <aside data-testid="browser-tab-rail" />,
  BrowserHeader: ({ tab }: { tab: { title?: string } }) => (
    <div data-testid="browser-header">{tab.title}</div>
  ),
}));

vi.mock("./workspace-sidebar", () => ({
  WorkspaceSidebar: () => <aside className="workspace-sidebar" data-testid="workspace-sidebar" />,
}));

vi.mock("./features/remote/RemoteView", async () => {
  const React = await import("react");
  return {
    RemoteView: React.forwardRef(function MockRemoteView(
      props: { tabId?: string; visible: boolean },
      _ref: unknown,
    ) {
      return (
        <div
          data-testid="remote-view"
          data-tab-id={props.tabId || ""}
          data-visible={String(props.visible)}
        />
      );
    }),
  };
});

vi.mock("./features/terminal/TerminalView", () => ({
  TerminalView: () => <div data-testid="terminal-view" />,
}));

vi.mock("./views", async () => {
  const React = await import("react");
  return {
    RemoteView: React.forwardRef(function MockRemoteView(
      props: { tabId?: string; visible: boolean },
      _ref: unknown,
    ) {
      return (
        <div
          data-testid="remote-view"
          data-tab-id={props.tabId || ""}
          data-visible={String(props.visible)}
        />
      );
    }),
    TerminalView: () => <div data-testid="terminal-view" />,
  };
});

function makeQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
}

function renderApp(client = makeQueryClient()) {
  return {
    client,
    ...render(
      <QueryClientProvider client={client}>
        <AppContent />
      </QueryClientProvider>,
    ),
  };
}

describe("AppContent workbench decomposition", () => {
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
    latestControlOptions = null;
    mockControlState = {
      status: "connected",
      lastSeq: 0,
      reconnectAttempt: 0,
      lastHello: null,
    };
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("shows FatalBootScreen when initial /settings handshake fails", async () => {
    mockNativeAvailable = true;
    mockApi.mockImplementation(async (path: string) => {
      if (path === "/settings") throw new Error("握手失败");
      return {};
    });

    renderApp();

    await waitFor(() => {
      expect(screen.getByText("连接 Lady Box 工作台")).toBeInTheDocument();
    });
    expect(screen.getByText("握手失败")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "重新连接" }));
    expect(mockNative).toHaveBeenCalledWith("reconnect");
  });

  it("boots via QueryClient and Control WS without creating EventSource", async () => {
    const eventSourceSpy = vi.fn();
    vi.stubGlobal("EventSource", eventSourceSpy);

    mockApi.mockImplementation(async (path: string) => {
      if (path === "/settings") {
        return { timezone: "Asia/Shanghai", browser_home_url: "https://www.bing.com/" };
      }
      if (path === "/proxy") return { active: true, selected: "node-1" };
      if (path === "/status") {
        return {
          ready: false,
          vm_running: false,
          workspace: "/workspace/demo",
          projects: ["/workspace/demo"],
          job: { running: false },
        };
      }
      return {};
    });

    renderApp();

    await waitFor(() => {
      expect(screen.getByText("先启动 Lady Box 环境")).toBeInTheDocument();
    });
    const statusPill = screen.getByRole("button", { name: /盒子状态：/ });
    expect(statusPill).toBeInTheDocument();
    fireEvent.click(statusPill);
    expect(screen.getByRole("dialog", { name: "Lady Box 控制中心" })).toBeInTheDocument();
    expect(screen.getByTestId("env-clock")).toHaveTextContent("Asia/Shanghai");
    expect(screen.getByTestId("workspace-sidebar")).toBeInTheDocument();
    expect(eventSourceSpy).not.toHaveBeenCalled();
    expect(latestControlOptions?.enabled).toBe(true);
  });

  it("receives live status & browser snapshot via Control WS dispatchControlEnvelope", async () => {
    const { dispatchControlEnvelope } = await import("./api/control-ws");
    const client = makeQueryClient();

    mockApi.mockImplementation(async (path: string) => {
      if (path === "/settings")
        return { timezone: "UTC", browser_home_url: "https://example.com/" };
      if (path === "/proxy") return { active: true, selected: "node-1" };
      if (path === "/status") {
        return {
          ready: true,
          vm_running: true,
          workspace: "/workspace/app",
          projects: ["/workspace/app"],
          job: { running: false },
        };
      }
      if (path === "/browser/tabs") return { tabs: [] };
      if (path === "/terminals") return [];
      return {};
    });

    renderApp(client);

    await waitFor(() => {
      expect(screen.getByText("Lady Box 环境已就绪")).toBeInTheDocument();
    });

    const snapshotEnvelope: ControlEnvelope = {
      seq: 1,
      type: "browser.event",
      timestamp: new Date().toISOString(),
      payload: {
        kind: "snapshot",
        state: {
          active: "tab-1",
          focus: true,
          tabs: [
            {
              id: "tab-1",
              kind: "web",
              title: "Control WS Docs",
              url: "https://example.com/docs",
            },
          ],
        },
      },
    };

    await act(async () => {
      dispatchControlEnvelope(snapshotEnvelope, client);
    });

    await waitFor(() => {
      expect(screen.getByTestId("browser-header")).toHaveTextContent("Control WS Docs");
    });
    expect(screen.getByTestId("remote-view")).toHaveAttribute("data-tab-id", "tab-1");
    expect(document.title).toBe("Control WS Docs · Lady Box");
  });

  it("handles environment update banner, quit dialog, and tab rename dialog", async () => {
    mockApi.mockImplementation(async (path: string) => {
      if (path === "/settings") return { timezone: "UTC" };
      if (path === "/proxy") return { active: true, selected: "node-1" };
      if (path === "/status") {
        return {
          ready: true,
          vm_running: true,
          workspace: "/workspace/app",
          projects: ["/workspace/app"],
          environment_update_required: true,
          environment_update_error: "请更新客机组件",
          job: { running: false },
        };
      }
      if (path === "/terminals") return [];
      return {};
    });

    renderApp();

    await waitFor(() => {
      expect(screen.getByText("请更新客机组件")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "查看并更新" }));
    await waitFor(() => {
      expect(screen.getByTestId("settings-panel")).toHaveAttribute("data-section", "project");
    });

    await act(async () => {
      useWorkbenchStore.getState().closeSettings();
      useWorkspaceStore.setState({
        tabs: [{ id: "tab-r", kind: "web", title: "Old Title" }],
        layout: { active: "tab-r" },
      });
      useOverlayStore.getState().openRename({ id: "tab-r", title: "Old Title" });
    });

    const input = screen.getByLabelText("标签名称") as HTMLInputElement;
    expect(document.activeElement).toBe(input);

    fireEvent.change(input, { target: { value: "Renamed Page" } });
    fireEvent.click(screen.getByRole("button", { name: "保存名称" }));

    await waitFor(() => {
      expect(useOverlayStore.getState().rename).toBeNull();
    });

    await act(async () => {
      await window.cageWorkbenchAction?.("quit");
    });

    expect(screen.getByText("退出 Lady Box")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "停止环境并退出" })).toBeInTheDocument();
  });
});
