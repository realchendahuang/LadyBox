import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ControlEnvelope, ControlWSState } from "./api/control-ws";
import { AppContent } from "./App";
import { toneToast } from "./components/tone";
import {
  useClientContextStore,
  useIdeStore,
  useOverlayStore,
  useWorkbenchStore,
  useWorkspaceStore,
} from "./stores";

const mockApi = vi.fn<(path: string, ...args: unknown[]) => Promise<unknown>>();
const mockNative = vi.fn<(action: string, ...args: unknown[]) => Promise<unknown>>(
  async () => undefined,
);
const mockClaudeAccountsLoad = vi.fn<(body?: unknown) => Promise<unknown>>(async () => undefined);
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
  BrowserDownloads: () => null,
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
    load: mockClaudeAccountsLoad,
    error: "",
  }),
  ClaudeAccountsPanel: () => <div data-testid="claude-accounts-panel" />,
}));

vi.mock("./setup-progress", () => ({
  SetupProgress: () => <div data-testid="setup-progress" />,
}));

vi.mock("./browser-settings", () => ({
  BrowserSettingsPage: () => <div data-testid="browser-settings-page" />,
}));

vi.mock("./settings", () => ({
  SettingsPanel: ({
    initialSection,
    initialIntent,
    autoOpenAddSource,
    onLoginClaudeAccount,
  }: {
    initialSection: string;
    initialIntent?: string;
    autoOpenAddSource?: boolean;
    onLoginClaudeAccount?: (id?: string) => Promise<unknown>;
  }) => (
    <div
      data-testid="settings-panel"
      data-section={initialSection}
      data-intent={initialIntent || ""}
      data-auto-open={String(Boolean(autoOpenAddSource))}
    >
      {onLoginClaudeAccount && (
        <button type="button" onClick={() => void onLoginClaudeAccount()}>
          mock-login-claude-account
        </button>
      )}
    </div>
  ),
}));

vi.mock("./project-dialog", () => ({
  ProjectDialog: ({
    onOpened,
    onRemoved,
  }: {
    onOpened?: (path: string) => Promise<void> | void;
    onRemoved?: (removed: string, nextWorkspace?: string) => Promise<void> | void;
  }) => (
    <div data-testid="project-dialog">
      {onOpened && (
        <button type="button" onClick={() => void onOpened("/workspace/hot-project")}>
          mock-open-hot-project
        </button>
      )}
      {onRemoved && (
        <button type="button" onClick={() => void onRemoved("/workspace/app", "")}>
          mock-remove-last-project
        </button>
      )}
    </div>
  ),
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

function mockReadyWorkspaceApi(options?: {
  proxy?: unknown;
  networkMode?: "open" | "closed";
  projects?: string[];
  ideAvailable?: boolean;
  extra?: (path: string, body?: unknown) => unknown;
}) {
  const projects = options?.projects ?? ["/workspace/app"];
  const ideAvailable = options?.ideAvailable ?? true;
  const networkMode = options?.networkMode ?? "open";

  mockApi.mockImplementation(async (path: string, body?: unknown) => {
    if (options?.extra) {
      const custom = options.extra(path, body);
      if (custom !== undefined) return custom;
    }
    if (path === "/settings") {
      return { timezone: "Asia/Shanghai", browser_home_url: "https://www.bing.com/" };
    }
    if (path === "/proxy") {
      return options && "proxy" in options ? options.proxy : { active: true, selected: "node-1" };
    }
    if (path === "/status") {
      return {
        ready: true,
        vm_running: true,
        workspace: projects[0] || "",
        projects,
        project_groups: projects.map((p) => ({
          workspace: p,
          name: p.split("/").pop() || p,
          folders: [p],
        })),
        safety: {
          gate: {
            mode: networkMode,
            until: new Date(Date.now() + 60_000).toISOString(),
          },
        },
        job: { running: false },
      };
    }
    if (path === "/ide/status") {
      return ideAvailable
        ? {
            available: true,
            running: true,
            mode: "pure",
            origin: "http://localhost:18444",
            port: 18444,
            active_project: projects[0] || "",
            active_account_id: "default",
          }
        : { available: false, running: false, error: "请更新环境组件" };
    }
    if (path === "/ide/projects/sessions") {
      return {
        active_project: projects[0] || "",
        projects: projects.map((p) => ({
          workspace: p,
          name: p.split("/").pop() || p,
          guest_folder: `/home/dev/Projects/${p.split("/").pop() || "app"}`,
          sessions: [],
        })),
      };
    }
    if (path === "/ide/ticket") {
      return {
        url: "http://localhost:18444/?ticket=tok-app",
        origin: "http://localhost:18444",
        port: 18444,
        project: projects[0] || "/workspace/app",
        guest_folder: "/home/dev/Projects/app",
        mode: "pure",
        expires_at: "2026-11-29T12:05:00Z",
      };
    }
    if (path === "/providers") {
      return {
        active_mode: "subscription",
        active_provider_id: "",
        bridge_running: false,
        providers: [],
        presets: [],
      };
    }
    if (path === "/browser/tabs") {
      return {
        active: "tab-bing",
        tabs: [{ id: "tab-bing", kind: "web", url: "https://www.bing.com/", title: "Bing" }],
      };
    }
    return {};
  });
}

describe("AppContent unified code-server workbench", () => {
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
      expect(screen.getByText("连接 LadyBox 工作台")).toBeInTheDocument();
    });
    expect(screen.getByText("握手失败")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "重新连接" }));
    expect(mockNative).toHaveBeenCalledWith("reconnect");
  });

  it("boots via QueryClient and Control WS without creating EventSource or classic workspace sidebar", async () => {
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
      expect(screen.getByText("启动 LadyBox 隔离环境")).toBeInTheDocument();
    });
    const statusPill = screen.getByRole("button", { name: /环境状态：/ });
    expect(statusPill).toBeInTheDocument();
    fireEvent.click(statusPill);
    expect(screen.getByRole("dialog", { name: "LadyBox 控制中心" })).toBeInTheDocument();
    expect(screen.getByTestId("env-clock")).toHaveTextContent("Asia/Shanghai");
    expect(document.querySelector(".workspace-sidebar")).toBeNull();
    expect(eventSourceSpy).not.toHaveBeenCalled();
    expect(latestControlOptions?.enabled).toBe(true);
  });

  it("allows first-time users to start offline isolated environment directly without proxy gate", async () => {
    mockApi.mockImplementation(async (path: string) => {
      if (path === "/settings") {
        return { timezone: "Asia/Shanghai", browser_home_url: "https://www.bing.com/" };
      }
      if (path === "/proxy") return { active: false, selected: "" };
      if (path === "/status") {
        return {
          ready: false,
          vm_running: false,
          workspace: "",
          projects: [],
          job: { running: false },
        };
      }
      if (path === "/start") return { id: "job-start-offline" };
      return {};
    });

    renderApp();

    await waitFor(() => {
      expect(screen.getByText("启动 LadyBox 隔离环境")).toBeInTheDocument();
    });
    expect(screen.getByRole("heading", { name: "启动 LadyBox 隔离环境" })).toHaveClass("sr-only");
    expect(screen.queryByText("LADYBOX")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "环境状态：未启动" })).toBeInTheDocument();
    expect(screen.getAllByText("未启动")).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "启动隔离环境" }));
    await waitFor(() => {
      expect(mockApi).toHaveBeenCalledWith("/start", {});
    });

    // Users can still configure proxy voluntarily from the right-hand network proxy card.
    fireEvent.click(screen.getByRole("button", { name: /未配置代理（离线）/ }));
    await waitFor(() => {
      const panel = screen.getByTestId("settings-panel");
      expect(panel).toHaveAttribute("data-section", "network");
      expect(panel).toHaveAttribute("data-auto-open", "true");
    });
  });

  it("toggles right-side split browser via Control Center in offline mode and guides proxy setup before official Claude login", async () => {
    mockReadyWorkspaceApi({
      proxy: { active: false, selected: "" },
      networkMode: "closed",
    });

    renderApp();

    await waitFor(() => {
      expect(document.title).toBe("app · LadyBox");
    });
    const pill = screen.getByRole("button", { name: "环境状态：离线运行中" });
    expect(pill).toBeInTheDocument();

    // 1. Default topbar right zone keeps only the minimal status pill (no browser/split/⌘K clutter)
    expect(useIdeStore.getState().browserDrawerOpen).toBe(false);
    expect(
      screen.queryByRole("button", { name: /隔离浏览器|分屏对照|收起分屏浏览器|全局命令面板/ }),
    ).not.toBeInTheDocument();

    // Opening Control Center exposes offline quick actions + split browser toggle and hides dead claude.ai shortcut
    fireEvent.click(pill);
    expect(screen.queryByRole("button", { name: "claude.ai" })).not.toBeInTheDocument();
    expect(screen.getByText("未配置")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "配置自定义供应商" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "查看网络检查" })).toBeInTheDocument();

    // Trigger split browser from Control Center -> surfaces minimal single-icon collapse button in topbar
    fireEvent.click(screen.getByRole("button", { name: "分屏对照" }));
    expect(useIdeStore.getState().browserDrawerOpen).toBe(true);
    expect(useIdeStore.getState().browserDisplayMode).toBe("docked");
    const collapseSplitBtn = screen.getByRole("button", { name: "收起分屏浏览器" });
    expect(collapseSplitBtn).toBeInTheDocument();
    fireEvent.click(collapseSplitBtn);
    expect(useIdeStore.getState().browserDrawerOpen).toBe(false);

    // 2. Logging in official Claude account without proxy shows prompt and routes to network setup
    fireEvent.click(pill);
    fireEvent.click(screen.getByRole("button", { name: /Claude 账号/ }));
    await waitFor(() => {
      expect(screen.getByTestId("settings-panel")).toHaveAttribute(
        "data-section",
        "claude-accounts",
      );
    });

    fireEvent.click(screen.getByRole("button", { name: "mock-login-claude-account" }));
    expect(await screen.findByRole("dialog", { name: "请先配置代理" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "去配置代理" }));
    await waitFor(() => {
      const panel = screen.getByTestId("settings-panel");
      expect(panel).toHaveAttribute("data-section", "network");
      expect(panel).toHaveAttribute("data-auto-open", "true");
    });
  });

  it("opens SafetyPanel when network is closed and runs prepare_login directly inside workspace when network is open", async () => {
    let networkMode: "open" | "closed" = "closed";
    mockApi.mockImplementation(async (path: string) => {
      if (path === "/settings") return { timezone: "UTC" };
      if (path === "/proxy") return { active: true, selected: "node-1" };
      if (path === "/status") {
        return {
          ready: true,
          vm_running: true,
          workspace: "/workspace/app",
          projects: ["/workspace/app"],
          project_groups: [
            { workspace: "/workspace/app", name: "app", folders: ["/workspace/app"] },
          ],
          safety: {
            gate: {
              mode: networkMode,
              until: new Date(Date.now() + 60_000).toISOString(),
            },
          },
          job: { running: false },
        };
      }
      if (path === "/ide/status") {
        return {
          available: true,
          running: true,
          mode: "pure",
          origin: "http://localhost:18444",
          port: 18444,
          active_project: "/workspace/app",
          active_account_id: "default",
        };
      }
      if (path === "/ide/projects/sessions") {
        return {
          active_project: "/workspace/app",
          projects: [
            {
              workspace: "/workspace/app",
              name: "app",
              guest_folder: "/home/dev/Projects/app",
              sessions: [],
            },
          ],
        };
      }
      if (path === "/ide/ticket") {
        return {
          url: "http://localhost:18444/?ticket=tok-app",
          origin: "http://localhost:18444",
          port: 18444,
          project: "/workspace/app",
          guest_folder: "/home/dev/Projects/app",
          mode: "pure",
          expires_at: "2026-11-29T12:05:00Z",
        };
      }
      if (path === "/providers") {
        return { active_mode: "subscription", providers: [], presets: [] };
      }
      if (path === "/browser/tabs") return { tabs: [] };
      return {};
    });

    const { client } = renderApp();

    // 1. Network closed -> opens SafetyPanel
    const pill = await screen.findByRole("button", { name: "环境状态：外网已关闭" });
    fireEvent.click(pill);
    fireEvent.click(screen.getByRole("button", { name: /Claude 账号/ }));
    await waitFor(() => {
      expect(screen.getByTestId("settings-panel")).toHaveAttribute(
        "data-section",
        "claude-accounts",
      );
    });
    fireEvent.click(screen.getByRole("button", { name: "mock-login-claude-account" }));
    await waitFor(() => {
      expect(screen.getByTestId("safety-panel")).toBeInTheDocument();
    });

    // 2. Network open -> invokes prepare_login, closes Settings, and returns to code-server
    networkMode = "open";
    await act(async () => {
      useOverlayStore.getState().setSafetyOpen(false);
      client.setQueryData(["ladybox", "status"], {
        ready: true,
        vm_running: true,
        workspace: "/workspace/app",
        projects: ["/workspace/app"],
        project_groups: [{ workspace: "/workspace/app", name: "app", folders: ["/workspace/app"] }],
        safety: {
          gate: { mode: "open", until: new Date(Date.now() + 60_000).toISOString() },
        },
        job: { running: false },
      });
      useWorkbenchStore.getState().openSettings("claude-accounts");
    });

    fireEvent.click(await screen.findByRole("button", { name: "mock-login-claude-account" }));
    await waitFor(() => {
      expect(mockClaudeAccountsLoad).toHaveBeenCalledWith({ action: "prepare_login" });
      expect(useWorkbenchStore.getState().settingsOpen).toBe(false);
    });
  });

  it("reveals right-side browser drawer automatically on new Control WS browser snapshot while keeping workspace project title", async () => {
    const { dispatchControlEnvelope } = await import("./api/control-ws");
    const client = makeQueryClient();
    mockReadyWorkspaceApi({ projects: ["/workspace/app"] });

    renderApp(client);

    await waitFor(() => {
      expect(document.title).toBe("app · LadyBox");
    });
    expect(useIdeStore.getState().browserDrawerOpen).toBe(false);

    const snapshotEnvelope: ControlEnvelope = {
      seq: 1,
      type: "browser.event",
      timestamp: new Date().toISOString(),
      payload: {
        kind: "snapshot",
        state: {
          active: "tab-oauth",
          focus: true,
          tabs: [
            { id: "tab-bing", kind: "web", title: "Bing", url: "https://www.bing.com/" },
            {
              id: "tab-oauth",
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
      expect(useIdeStore.getState().browserDrawerOpen).toBe(true);
      expect(screen.getByTestId("remote-view")).toHaveAttribute("data-tab-id", "tab-oauth");
    });
    expect(document.title).toBe("app · LadyBox");
  });

  it("renders workspace component recovery card when code-server is unavailable and handles quit confirmation", async () => {
    mockReadyWorkspaceApi({ ideAvailable: false });

    renderApp();

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "工作区组件尚未就绪" })).toBeInTheDocument();
      expect(screen.getByText("请更新环境组件")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "检查并更新组件" }));
    await waitFor(() => {
      expect(screen.getByTestId("settings-panel")).toHaveAttribute("data-section", "maintenance");
    });

    await act(async () => {
      useWorkbenchStore.getState().closeSettings();
      await window.cageWorkbenchAction?.("quit");
    });

    expect(screen.getByText("退出 LadyBox")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "停止环境并退出" })).toBeInTheDocument();
  });

  it("displays restarting welcome title and topbar status when job kind is restart", async () => {
    mockApi.mockImplementation(async (path: string) => {
      if (path === "/settings") return { timezone: "UTC" };
      if (path === "/proxy") return { active: true, selected: "node-1" };
      if (path === "/status") {
        return {
          ready: false,
          vm_running: true,
          workspace: "/workspace/app",
          projects: ["/workspace/app"],
          job: { running: true, kind: "restart", message: "正在重启隔离环境以切换原生直通…" },
        };
      }
      return {};
    });

    renderApp();

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "正在重启 LadyBox 环境" })).toBeInTheDocument();
    });
    expect(screen.getByRole("heading", { name: "正在重启 LadyBox 环境" })).not.toHaveClass(
      "sr-only",
    );
    expect(screen.queryByText("LADYBOX")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "环境状态：重启中" })).toBeInTheDocument();
  });

  it("invalidates IDE viewport pool when VM stops and cleans pool + activeProject when removing last project", async () => {
    let ready = true;
    let projects = ["/workspace/app"];
    mockApi.mockImplementation(async (path: string) => {
      if (path === "/settings") return { timezone: "UTC" };
      if (path === "/proxy") return { active: true, selected: "node-1" };
      if (path === "/status") {
        return {
          ready,
          vm_running: ready,
          workspace: projects[0] || "",
          projects,
          project_groups: projects.map((p) => ({ workspace: p, name: "my-app", folders: [p] })),
          job: { running: false },
        };
      }
      if (path === "/ide/status") {
        return {
          available: true,
          running: true,
          mode: "pure",
          origin: "http://localhost:18444",
          port: 18444,
          active_project: projects[0] || "",
          active_account_id: "default",
        };
      }
      if (path === "/ide/projects/sessions") {
        return {
          active_project: projects[0] || "",
          projects: projects.map((p) => ({
            workspace: p,
            name: "my-app",
            guest_folder: "/home/dev/Projects/my-app",
            sessions: [],
          })),
        };
      }
      if (path === "/ide/ticket") {
        return {
          url: "http://localhost:18444/?ticket=tok-app",
          origin: "http://localhost:18444",
          port: 18444,
          project: "/workspace/app",
          guest_folder: "/home/dev/Projects/my-app",
          mode: "pure",
          expires_at: "2026-11-29T12:05:00Z",
        };
      }
      if (path === "/providers") return { active_mode: "subscription", providers: [], presets: [] };
      if (path === "/browser/tabs") return { tabs: [] };
      return {};
    });

    const { client } = renderApp();

    await waitFor(() => {
      expect(document.title).toBe("my-app · LadyBox");
      expect(useIdeStore.getState().pool).toHaveLength(1);
    });

    await act(async () => {
      useOverlayStore.getState().openProjectDialog("/workspace/app");
    });
    const sessionCallsBeforeRemove = mockApi.mock.calls.filter(
      ([path]) => path === "/ide/projects/sessions",
    ).length;
    projects = [];
    fireEvent.click(await screen.findByRole("button", { name: "mock-remove-last-project" }));
    await waitFor(() => {
      expect(useIdeStore.getState().pool).toHaveLength(0);
      expect(useIdeStore.getState().activeProject).toBe("");
      expect(
        mockApi.mock.calls.filter(([path]) => path === "/ide/projects/sessions").length,
      ).toBeGreaterThan(sessionCallsBeforeRemove);
      expect(client.isFetching({ queryKey: ["ladybox", "ide", "sessions"] })).toBe(0);
    });

    act(() => {
      useIdeStore
        .getState()
        .ensurePoolEntry("/workspace/app", "/home/dev/app", "http://localhost:18444/?ticket=stale");
    });
    expect(useIdeStore.getState().pool).toHaveLength(1);

    ready = false;
    await act(async () => {
      client.setQueryData(["ladybox", "status"], {
        ready: false,
        vm_running: false,
        workspace: "",
        projects: [],
        job: { running: false },
      });
    });
    await waitFor(() => {
      expect(useIdeStore.getState().pool).toHaveLength(0);
    });
  });

  it("navigates between unified code-server workspace, box-status, full-stage browser tabs, and unified browser settings while keeping warm IDE iframes alive", async () => {
    mockReadyWorkspaceApi({
      projects: ["/workspace/app"],
      extra: (path) => {
        if (path === "/browser/tabs") {
          return {
            active: "tab-docs",
            tabs: [
              {
                id: "tab-docs",
                kind: "web",
                title: "Claude Docs",
                url: "https://docs.anthropic.com/",
                favicon:
                  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
              },
            ],
          };
        }
        return undefined;
      },
    });

    renderApp();

    await waitFor(() => {
      expect(document.title).toBe("app · LadyBox");
      expect(useIdeStore.getState().pool).toHaveLength(1);
    });
    expect(screen.getByRole("button", { name: "收起侧栏" })).toBeInTheDocument();

    // 1. Clicking a topbar browser tab opens full-stage browser while keeping warm IDE pool alive
    const topbarTab = await screen.findByRole("tab", { name: "Claude Docs" });
    fireEvent.click(topbarTab);
    await waitFor(() => {
      expect(useIdeStore.getState().browserDrawerOpen).toBe(true);
      expect(useIdeStore.getState().browserDisplayMode).toBe("full");
      expect(useIdeStore.getState().pool).toHaveLength(1);
    });
    // Clicking pinned workspace tab returns smoothly to workspace without reloading IDE
    fireEvent.click(screen.getByRole("tab", { name: "工作区 app" }));
    await waitFor(() => {
      expect(useIdeStore.getState().browserDrawerOpen).toBe(false);
      expect(useIdeStore.getState().pool).toHaveLength(1);
    });

    // 2. Clicking LadyBox brand button opens box-status while keeping warm IDE pool alive
    fireEvent.click(screen.getByRole("button", { name: "LadyBox" }));
    await waitFor(() => {
      expect(useWorkbenchStore.getState().managementPage).toBe("box-status");
      expect(document.title).toBe("环境状态 · LadyBox");
      expect(useIdeStore.getState().pool).toHaveLength(1);
    });
    expect(screen.queryByRole("button", { name: /侧栏/ })).not.toBeInTheDocument();

    // Clicking "返回工作区" returns straight to code-server
    fireEvent.click(await screen.findByRole("button", { name: "返回工作区" }));
    await waitFor(() => {
      expect(useWorkbenchStore.getState().managementPage).toBe("");
      expect(document.title).toBe("app · LadyBox");
    });
    expect(screen.getByRole("button", { name: "收起侧栏" })).toBeInTheDocument();

    // 3. Opening Browser Settings from browser overflow menu opens unified SettingsPanel on "browser" section
    act(() => {
      useIdeStore.getState().setBrowserDisplayMode("docked");
      useIdeStore.getState().setBrowserDrawerOpen(true);
    });
    fireEvent.click(await screen.findByRole("button", { name: "更多浏览器操作" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "浏览器设置" }));
    await waitFor(() => {
      expect(useWorkbenchStore.getState().settingsOpen).toBe(true);
      expect(useWorkbenchStore.getState().settingsSection).toBe("browser");
      expect(useWorkbenchStore.getState().managementPage).toBe("");
      expect(useIdeStore.getState().pool).toHaveLength(1);
    });
  });

  it("syncs active connection_id to macOS cageConnection bridge, opens ProjectDialog on stopped Terrarium project click, and renders FatalBootScreen cleanly", async () => {
    const postMessage = vi.fn();
    const prevWebkit = (window as unknown as { webkit?: unknown }).webkit;
    (window as unknown as { webkit?: unknown }).webkit = {
      messageHandlers: {
        cageConnection: { postMessage },
      },
    };

    try {
      useClientContextStore.getState().setContext({
        mode: "local",
        connection_id: "remote-conn-42",
      });

      mockApi.mockImplementation(async (path: string) => {
        if (path === "/settings") return { browser_home_url: "https://example.com" };
        if (path === "/proxy") return { sources: [], nodes: [], active: false, selected: "" };
        if (path === "/status") {
          return {
            ready: false,
            vm_running: false,
            workspace: "/workspace/app",
            projects: ["/workspace/app"],
            project_groups: [
              { workspace: "/workspace/app", name: "app", folders: ["/workspace/app"] },
            ],
            job: { running: false },
          };
        }
        if (path === "/ide/status") return { available: true, running: false };
        if (path === "/providers") {
          return { active_mode: "subscription", providers: [], presets: [] };
        }
        return {};
      });

      renderApp();

      // 1. Active connection_id is synced to macOS cageConnection bridge
      await waitFor(() => {
        expect(postMessage).toHaveBeenCalledWith({ connection_id: "remote-conn-42" });
      });

      // 2. Clicking a Terrarium project chip while stopped opens ProjectDialog, and sidebar toggle stays hidden
      const projectBtn = await screen.findByRole("button", { name: "app" });
      expect(screen.queryByRole("button", { name: /侧栏/ })).not.toBeInTheDocument();
      fireEvent.click(projectBtn);
      expect(await screen.findByTestId("project-dialog")).toBeInTheDocument();

      // 3. Fatal boot screen renders cleanly without CLI startup prompt
      act(() => {
        useWorkbenchStore.getState().setFatal("连接已断开");
      });
      expect(await screen.findByText("连接 LadyBox 工作台")).toBeInTheDocument();
      expect(screen.queryByText("ladybox desktop")).toBeNull();
    } finally {
      (window as unknown as { webkit?: unknown }).webkit = prevWebkit;
    }
  });

  it("opens GlobalCommandPalette via Control Center entry or Mod+K without topbar ⌘K pill and routes ladybox:notification-click to target session", async () => {
    mockReadyWorkspaceApi({
      projects: ["/workspace/app"],
      extra: (path) => {
        if (path === "/ide/projects/sessions") {
          return {
            active_project: "/workspace/app",
            projects: [
              {
                workspace: "/workspace/app",
                name: "app",
                guest_folder: "/home/dev/Projects/app",
                sessions: [
                  {
                    id: "sess-target",
                    title: "审查出口指纹",
                    updated_at: Math.floor(Date.now() / 1000) - 60,
                    activity: "completed",
                  },
                ],
              },
            ],
          };
        }
        return undefined;
      },
    });

    renderApp();

    await waitFor(() => {
      expect(document.title).toBe("app · LadyBox");
    });

    // 1. Topbar has no permanent ⌘K pill; Control Center exposes 命令面板 ⌘K entry
    expect(screen.queryByRole("button", { name: "全局命令面板" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "环境状态：运行中" }));
    fireEvent.click(screen.getByTestId("control-center-command-palette"));
    const palette = screen.getByRole("dialog", { name: "全局命令面板" });
    expect(palette).toBeInTheDocument();
    expect(within(palette).getByText("审查出口指纹")).toBeInTheDocument();

    // Pressing Mod+K toggles GlobalCommandPalette closed
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    expect(screen.queryByRole("dialog", { name: "全局命令面板" })).not.toBeInTheDocument();

    // 2. Clicking a macOS native notification while on BoxStatusPage focuses the target session in IDE workspace
    act(() => {
      useWorkbenchStore.getState().setManagementPage("box-status");
    });
    expect(useWorkbenchStore.getState().managementPage).toBe("box-status");

    act(() => {
      window.dispatchEvent(
        new CustomEvent("ladybox:notification-click", {
          detail: { project: "/workspace/app", sessionId: "sess-target" },
        }),
      );
    });

    await waitFor(() => {
      expect(useWorkbenchStore.getState().managementPage).toBe("");
      expect(useIdeStore.getState().activeSessionId).toBe("sess-target");
    });
  });

  it("keeps full-stage mode on topbar context menu open-full-width (no stale-closure overwrite) and closes Settings when opening browser from Cmd+K", async () => {
    mockReadyWorkspaceApi({
      projects: ["/workspace/app"],
      extra: (path) => {
        if (path === "/browser/tabs") {
          return {
            active: "tab-docs",
            tabs: [
              {
                id: "tab-docs",
                kind: "web",
                title: "Claude Docs",
                url: "https://docs.anthropic.com/",
              },
            ],
          };
        }
        return undefined;
      },
    });

    renderApp();

    await waitFor(() => {
      expect(document.title).toBe("app · LadyBox");
    });

    // 1. Browser drawer is closed and user preferred mode is "docked":
    // Right-clicking a tab and choosing "独立全幅打开" must stay "full" (never overwritten back to "docked")
    act(() => {
      useIdeStore.getState().setBrowserPreferredMode("docked", false);
      useIdeStore.getState().setBrowserDisplayMode("docked");
      useIdeStore.getState().setBrowserDrawerOpen(false);
    });

    const topbarTab = await screen.findByRole("tab", { name: "Claude Docs" });
    fireEvent.contextMenu(topbarTab);
    fireEvent.click(screen.getByRole("menuitem", { name: "独立全幅打开" }));
    await waitFor(() => {
      expect(useIdeStore.getState().browserDrawerOpen).toBe(true);
      expect(useIdeStore.getState().browserDisplayMode).toBe("full");
    });

    // 2. While on Settings page, choosing "打开内置浏览器" from Cmd+K must close Settings and open browser
    act(() => {
      useWorkbenchStore.getState().openSettings("network");
    });
    expect(useWorkbenchStore.getState().settingsOpen).toBe(true);

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const palette = await screen.findByRole("dialog", { name: "全局命令面板" });
    const searchInput = within(palette).getByRole("textbox", { name: "搜索全局命令" });
    fireEvent.change(searchInput, { target: { value: "打开内置浏览器" } });
    fireEvent.click(within(palette).getByRole("option", { name: /打开内置浏览器/ }));

    await waitFor(() => {
      expect(useWorkbenchStore.getState().settingsOpen).toBe(false);
      expect(useIdeStore.getState().browserDrawerOpen).toBe(true);
      expect(useIdeStore.getState().browserDisplayMode).toBe("docked");
    });
  });

  it("closes all other browser tabs sequentially and reflects real browserDrawerOpen & bridge status in Cmd+K and topbar", async () => {
    const closedIds: string[] = [];
    let currentBridgeState = {
      active_mode: "provider",
      active_provider_id: "prov-1",
      bridge_running: false,
      bridge_error: "反向隧道握手超时",
      providers: [
        {
          id: "prov-1",
          name: "Magpie",
          base_url: "http://127.0.0.1:8080",
          auth_mode: "auth_token",
          network_mode: "auto",
          default_model: "deepseek-v4",
          has_api_key: true,
        },
      ],
      presets: [],
    };

    mockReadyWorkspaceApi({
      projects: ["/workspace/app"],
      extra: (path, body) => {
        if (path === "/status") {
          return {
            vm_running: true,
            ready: true,
            workspace: "/workspace/app",
            projects: ["/workspace/app"],
            safety: { gate: { mode: "closed" }, report: { checks: [] } },
            job: { running: false },
          };
        }
        if (path === "/proxy") {
          return { active: false, running: false, core_available: true, sources: [] };
        }
        if (path === "/providers") {
          return currentBridgeState;
        }
        if (path === "/browser/tabs") {
          return {
            active: "tab-1",
            tabs: [
              { id: "tab-1", kind: "web", title: "Tab One", url: "https://one.example/" },
              { id: "tab-2", kind: "web", title: "Tab Two", url: "https://two.example/" },
              { id: "tab-3", kind: "web", title: "Tab Three", url: "https://three.example/" },
            ],
          };
        }
        if (path === "/browser/close") {
          closedIds.push(String((body as { id?: string } | undefined)?.id ?? ""));
          return { ok: true };
        }
        return undefined;
      },
    });

    renderApp();

    // 1. Bridge error surfaces accurate "桥接异常" label instead of hardcoded "桥接运行中"
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "环境状态：桥接异常" })).toBeInTheDocument();
    });

    // 2. When browser drawer is collapsed despite an active background tab, Cmd+K shows "打开内置浏览器" (not "收起内置浏览器")
    act(() => {
      useIdeStore.getState().setBrowserDrawerOpen(false);
    });
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const paletteClosed = await screen.findByRole("dialog", { name: "全局命令面板" });
    expect(
      within(paletteClosed).getByRole("option", { name: /打开内置浏览器/ }),
    ).toBeInTheDocument();
    expect(within(paletteClosed).queryByRole("option", { name: /收起内置浏览器/ })).toBeNull();
    fireEvent.click(within(paletteClosed).getByRole("option", { name: /打开内置浏览器/ }));
    expect(useIdeStore.getState().browserDrawerOpen).toBe(true);

    // Re-open Cmd+K while drawer IS open -> now shows "收起内置浏览器" and clicking collapses it
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const paletteOpen = await screen.findByRole("dialog", { name: "全局命令面板" });
    fireEvent.click(within(paletteOpen).getByRole("option", { name: /收起内置浏览器/ }));
    expect(useIdeStore.getState().browserDrawerOpen).toBe(false);

    // 3. "关闭其他标签页" closes BOTH tab-2 and tab-3 sequentially without dropping the second due to closingTabRef lock
    const tabOne = await screen.findByRole("tab", { name: "Tab One" });
    fireEvent.contextMenu(tabOne);
    fireEvent.click(screen.getByRole("menuitem", { name: "关闭其他标签页" }));
    await waitFor(() => {
      expect(closedIds).toEqual(["tab-2", "tab-3"]);
    });

    // Ensure healthy bridge state updates cleanly
    currentBridgeState = { ...currentBridgeState, bridge_running: true, bridge_error: "" };
  });

  it("opens maintenance.restore settings target when clicking 查看恢复选项 on welcome startup error", async () => {
    mockApi.mockImplementation(async (path: string) => {
      if (path === "/settings") {
        return { timezone: "Asia/Shanghai", browser_home_url: "https://www.bing.com/" };
      }
      if (path === "/status") {
        return {
          vm_running: false,
          ready: false,
          can_restore: true,
          projects: [],
          project_groups: [],
          safety: { gate: { mode: "closed" }, report: { checks: [] } },
          job: {
            running: false,
            kind: "start",
            message: "启动隔离环境失败",
            error: "配置校验未通过",
          },
        };
      }
      if (path === "/proxy") {
        return { active: false, running: false, core_available: true, sources: [] };
      }
      if (path === "/providers") {
        return { active_mode: "subscription", providers: [], presets: [] };
      }
      return {};
    });

    renderApp();

    const restoreBtn = await screen.findByRole("button", { name: "查看恢复选项" });
    fireEvent.click(restoreBtn);

    const settingsPanel = await screen.findByTestId("settings-panel");
    expect(settingsPanel).toHaveAttribute("data-section", "maintenance");
    expect(settingsPanel).toHaveAttribute("data-intent", "maintenance.restore");
  });

  it("routes cage-open-external-url globally when viewing management page and notifies on background-account-tab-opened", async () => {
    const openedUrls: string[] = [];
    const bridgeListeners = new Set<(event: Record<string, unknown>) => void>();
    const prevBridge = window.ladyboxBrowser;
    window.ladyboxBrowser = {
      available: true,
      onStateChange: (cb: (event: Record<string, unknown>) => void) => {
        bridgeListeners.add(cb);
        return () => {
          bridgeListeners.delete(cb);
        };
      },
    } as unknown as typeof window.ladyboxBrowser;

    try {
      mockReadyWorkspaceApi({
        projects: ["/workspace/app"],
        extra: (path, body) => {
          if (path === "/browser/new") {
            openedUrls.push(String((body as { url?: string })?.url ?? ""));
            return {
              active: "tab-ext",
              tabs: [
                {
                  id: "tab-ext",
                  kind: "web",
                  title: "External",
                  url: String((body as { url?: string })?.url ?? ""),
                },
              ],
            };
          }
          return undefined;
        },
      });

      renderApp();

      await waitFor(() => {
        expect(document.title).toBe("app · LadyBox");
      });

      // Switch to management page (box-status) so workspace is hidden
      fireEvent.click(screen.getByRole("button", { name: "LadyBox" }));
      await waitFor(() => {
        expect(useWorkbenchStore.getState().managementPage).toBe("box-status");
      });

      // Dispatching cage-open-external-url must still open in isolated browser and exit management page
      act(() => {
        window.dispatchEvent(
          new CustomEvent("cage-open-external-url", {
            detail: { url: "https://claude.ai/login" },
            cancelable: true,
          }),
        );
      });

      await waitFor(() => {
        expect(openedUrls).toEqual(["https://claude.ai/login"]);
        expect(useWorkbenchStore.getState().managementPage).toBe("");
        expect(useIdeStore.getState().browserDrawerOpen).toBe(true);
      });

      // Background account tab event should surface cleanly via toneToast.info
      const infoSpy = vi.spyOn(toneToast, "info");
      try {
        act(() => {
          for (const listener of bridgeListeners) {
            listener({
              type: "background-account-tab-opened",
              accountId: "acc-2",
              tabId: "tab-bg",
              url: "https://claude.ai/oauth",
            });
          }
        });
        expect(infoSpy).toHaveBeenCalledWith("已在对应账号的独立分区后台打开链接");
      } finally {
        infoSpy.mockRestore();
      }
    } finally {
      window.ladyboxBrowser = prevBridge;
    }
  });
});
