import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { forwardRef, useImperativeHandle } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../../api/errors";
import { useIdeStore } from "../../stores/ide";
import type { WorkbenchRemoteHandle } from "../../types/workbench";
import { IdeViewportPool } from "./IdeViewportPool";
import { IdeWorkspaceView } from "./IdeWorkspaceView";

const mockGet = vi.fn<(path: string) => Promise<unknown>>();
const mockPost = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
const mockWriteClipboard = vi.fn<(text: string) => Promise<void>>(async () => undefined);

vi.mock("../../api", async () => {
  const actual = await vi.importActual<typeof import("../../api")>("../../api");
  return {
    api: vi.fn(async (path: string, body?: unknown, method?: string) => {
      const resolvedMethod = method || (body === undefined ? "GET" : "POST");
      const fullUrl = path.startsWith("/api") ? path : `/api${path}`;
      return resolvedMethod === "GET" ? mockGet(fullUrl) : mockPost(fullUrl, body);
    }),
    apiClient: {
      GET: async (url: string) => ({
        data: await mockGet(url),
        response: { ok: true, status: 200 },
      }),
      POST: async (url: string, options?: { body?: unknown }) => ({
        data: await mockPost(url, options?.body),
        response: { ok: true, status: 200 },
      }),
    },
    unwrapApi: async <T,>(promise: Promise<{ data?: T }>) => (await promise).data as T,
    normalizeURL: actual.normalizeURL,
    writeClipboard: (text: string) => mockWriteClipboard(text),
    native: vi.fn(async () => undefined),
    nativeAvailable: () => false,
  };
});

vi.mock("../remote/RemoteView", () => ({
  RemoteView: forwardRef<WorkbenchRemoteHandle & { syncSize?: () => void }, { visible: boolean }>(
    function MockRemoteView({ visible }, ref) {
      useImperativeHandle(
        ref,
        () => ({
          focus: vi.fn(),
          edit: vi.fn().mockReturnValue(true),
          copy: vi.fn().mockResolvedValue(undefined),
          paste: vi.fn().mockResolvedValue(undefined),
          pasteText: vi.fn(),
          transfer: vi.fn(),
          syncSize: vi.fn(),
        }),
        [],
      );
      return <div data-testid="drawer-remote-view" data-visible={String(visible)} />;
    },
  ),
}));

function buildWorkspaceElement(
  settingsOpen = false,
  onNotify: (msg: string) => void = vi.fn(),
  busy = false,
) {
  return (
    <IdeWorkspaceView
      ideStatus={{
        available: true,
        running: true,
        mode: "pure",
        origin: "http://localhost:18444",
        port: 18444,
        active_project: "/host/alpha",
        active_account_id: "default",
      }}
      selectedProject="/host/alpha"
      sidebarCollapsed={false}
      settingsOpen={settingsOpen}
      ready
      busy={busy}
      accounts={[]}
      browserTabs={[]}
      onOpenProject={vi.fn()}
      onManageAccounts={vi.fn()}
      onOpenSettings={vi.fn()}
      onNotify={onNotify}
      onFallbackClipboard={vi.fn()}
    />
  );
}

function renderWorkspace(
  settingsOpen = false,
  onNotify: (msg: string) => void = vi.fn(),
  busy = false,
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const result = render(
    <QueryClientProvider client={client}>
      {buildWorkspaceElement(settingsOpen, onNotify, busy)}
    </QueryClientProvider>,
  );
  return {
    ...result,
    rerenderSettings: (nextOpen: boolean) =>
      result.rerender(
        <QueryClientProvider client={client}>
          {buildWorkspaceElement(nextOpen, onNotify, busy)}
        </QueryClientProvider>,
      ),
    rerenderBusy: (nextBusy: boolean) =>
      result.rerender(
        <QueryClientProvider client={client}>
          {buildWorkspaceElement(settingsOpen, onNotify, nextBusy)}
        </QueryClientProvider>,
      ),
  };
}

describe("IdeWorkspaceView", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    useIdeStore.getState().reset();

    mockGet.mockImplementation(async (url: string) => {
      if (url === "/api/ide/projects/sessions") {
        return {
          active_project: "/host/alpha",
          updated_at: "2026-11-21T12:00:00Z",
          projects: [
            {
              workspace: "/host/alpha",
              name: "alpha",
              guest_folder: "/workspace/alpha",
              sessions: [
                {
                  id: "sess-1",
                  title: "Fix sidebar bug",
                  updated_at: Math.floor(Date.now() / 1000) - 120,
                  running: true,
                  active: true,
                },
                {
                  id: "sess-2",
                  title: "Add tests",
                  updated_at: Math.floor(Date.now() / 1000) - 3600,
                  running: false,
                  active: false,
                },
              ],
            },
            {
              workspace: "/host/beta",
              name: "beta",
              guest_folder: "/workspace/beta",
              sessions: [],
            },
          ],
        };
      }
      return {};
    });

    let ticketCounter = 0;
    mockPost.mockImplementation(async (url: string, body?: unknown) => {
      if (url === "/api/ide/ticket") {
        const req = (body ?? {}) as { project?: string; mode?: string };
        const proj = req.project || "/host/alpha";
        ticketCounter++;
        return {
          url: `http://localhost:18444/?ticket=tok-${ticketCounter}&folder=${encodeURIComponent(proj)}`,
          origin: "http://localhost:18444",
          port: 18444,
          project: proj,
          guest_folder: `/workspace/${proj.split("/").at(-1)}`,
          mode: req.mode || "pure",
          expires_at: "2026-11-21T12:05:00Z",
        };
      }
      if (url === "/api/ide/command") {
        return { ok: true };
      }
      if (url === "/api/ide/mode") {
        const req = (body ?? {}) as { mode: string };
        return { ok: true, mode: req.mode };
      }
      return { ok: true };
    });
  });

  it("renders projects & sessions, switches same-project session with 0 reload, and preserves warm pool iframes using visibility: hidden", async () => {
    const { container } = renderWorkspace();

    await waitFor(() => {
      expect(screen.getByText("Fix sidebar bug")).toBeInTheDocument();
      expect(screen.getByText("Add tests")).toBeInTheDocument();
    });

    await waitFor(() => {
      const frames = container.querySelectorAll("iframe");
      expect(frames).toHaveLength(1);
    });
    const initialSrc = container.querySelector("iframe")?.getAttribute("src");

    // 1. Switching session inside same project sends openSession without changing iframe src.
    fireEvent.click(screen.getByText("Add tests"));
    await waitFor(() => {
      expect(mockPost).toHaveBeenCalledWith("/api/ide/command", {
        project: "/host/alpha",
        method: "openSession",
        params: { sessionId: "sess-2" },
      });
    });
    expect(container.querySelector("iframe")?.getAttribute("src")).toBe(initialSrc);

    // 2. Clicking "新建对话" sends newSession RPC.
    fireEvent.click(screen.getByRole("button", { name: /^新建对话/ }));
    await waitFor(() => {
      expect(mockPost).toHaveBeenCalledWith("/api/ide/command", {
        project: "/host/alpha",
        method: "newSession",
      });
    });

    // 3. Switching to another project pools a second iframe and hides first with invisible pointer-events-none (NEVER display: none).
    fireEvent.click(screen.getByRole("button", { name: "beta" }));
    await waitFor(() => {
      expect(container.querySelectorAll("iframe")).toHaveLength(2);
    });
    const frames = [...container.querySelectorAll("iframe")];
    const alphaFrame = frames.find((el) => el.getAttribute("title")?.includes("alpha"));
    const betaFrame = frames.find((el) => el.getAttribute("title")?.includes("beta"));
    expect(alphaFrame?.className).toContain("invisible");
    expect(alphaFrame?.className).toContain("pointer-events-none");
    expect(alphaFrame?.style.display).not.toBe("none");
    expect(alphaFrame?.hasAttribute("hidden")).toBe(false);
    expect(betaFrame?.className).toContain("visible");

    // 4. Switching back to alpha is instant (reuses existing iframe without extra ticket request).
    const ticketsBefore = mockPost.mock.calls.filter(([url]) => url === "/api/ide/ticket").length;
    fireEvent.click(screen.getByRole("button", { name: "alpha" }));
    const ticketsAfter = mockPost.mock.calls.filter(([url]) => url === "/api/ide/ticket").length;
    expect(ticketsAfter).toBe(ticketsBefore);

    // 5. Pure mode keeps IdeHeader minimal (no flat 贴图/终端/切换 IDE buttons); toggling IDE via ⋯ menu posts /api/ide/mode + setLayoutMode without invalidating warm pool
    expect(screen.queryByRole("button", { name: "贴图" })).toBeNull();
    expect(screen.queryByRole("button", { name: "终端" })).toBeNull();
    expect(screen.queryByRole("button", { name: /切换 IDE/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /纯净对话/ })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "工作区菜单" }));
    expect(screen.getByRole("menuitem", { name: "附加图片或文件…" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "终端 ⌘J" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "切换完整 IDE ⌘⇧E" }));
    await waitFor(() => {
      expect(mockPost).toHaveBeenCalledWith("/api/ide/mode", {
        mode: "ide",
        project: "/host/alpha",
      });
      expect(mockPost).toHaveBeenCalledWith("/api/ide/command", {
        project: "/host/alpha",
        method: "setLayoutMode",
        params: { mode: "ide" },
      });
    });
    expect(container.querySelectorAll("iframe")).toHaveLength(2);
    expect(useIdeStore.getState().layoutMode).toBe("ide");
    // Contextual return button surfaces only while in IDE mode
    expect(screen.getByRole("button", { name: /纯净对话/ })).toBeInTheDocument();

    // 6. Unified code-server workspace removes classic terminal mode and routes terminal menu items directly to code-server built-in terminal RPCs
    expect(screen.queryByRole("button", { name: "经典终端" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "工作区菜单" }));
    expect(screen.queryByRole("menuitem", { name: "切换到经典终端模式" })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "终端 ⌘J" }));
    await waitFor(() => {
      expect(mockPost).toHaveBeenCalledWith("/api/ide/command", {
        project: "/host/alpha",
        method: "toggleTerminal",
      });
    });

    fireEvent.click(screen.getByRole("button", { name: "工作区菜单" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "新建内置终端" }));
    await waitFor(() => {
      expect(mockPost).toHaveBeenCalledWith("/api/ide/command", {
        project: "/host/alpha",
        method: "newTerminal",
      });
    });
  });

  it("wires IdeSidebar project terminal shortcut and registered workspace actions to code-server built-in terminal RPCs", async () => {
    let registeredActions: {
      newConversation: () => void;
      toggleLayoutMode: () => void;
      toggleTerminal: () => void;
      newTerminal: () => void;
      selectProject: (project: string) => void;
    } | null = null;
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    const { container } = render(
      <QueryClientProvider client={client}>
        <IdeWorkspaceView
          ideStatus={{
            available: true,
            running: true,
            mode: "pure",
            origin: "http://localhost:18444",
            port: 18444,
            active_project: "/host/alpha",
            active_account_id: "default",
          }}
          selectedProject="/host/alpha"
          sidebarCollapsed={false}
          settingsOpen={false}
          ready
          running
          busy={false}
          accounts={[]}
          browserTabs={[]}
          onOpenProject={vi.fn()}
          onManageAccounts={vi.fn()}
          onOpenSettings={vi.fn()}
          onNotify={vi.fn()}
          onFallbackClipboard={vi.fn()}
          onRegisterActions={(actions) => {
            registeredActions = actions;
          }}
        />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(container.querySelectorAll("iframe")).toHaveLength(1);
    });

    // 1. Clicking project terminal quick button in IdeSidebar switches to project (if needed) and calls toggleTerminal RPC
    fireEvent.click(await screen.findByRole("button", { name: "在 alpha 打开终端" }));
    await waitFor(() => {
      expect(mockPost).toHaveBeenCalledWith("/api/ide/command", {
        project: "/host/alpha",
        method: "toggleTerminal",
      });
    });

    // 2. Registered keyboard bridge actions route toggleTerminal & newTerminal straight to code-server RPC
    expect(registeredActions).not.toBeNull();
    act(() => {
      registeredActions?.newTerminal();
    });
    await waitFor(() => {
      expect(mockPost).toHaveBeenCalledWith("/api/ide/command", {
        project: "/host/alpha",
        method: "newTerminal",
      });
    });
  });

  it("hides active pooled iframe without unmounting when settingsOpen is true and restores it on close", async () => {
    const { container, rerenderSettings } = renderWorkspace(false);

    await waitFor(() => {
      expect(container.querySelectorAll("iframe")).toHaveLength(1);
    });
    const frameBefore = container.querySelector("iframe");
    const initialSrc = frameBefore?.getAttribute("src");
    const initialName = frameBefore?.getAttribute("name");
    expect(frameBefore?.className.split(/\s+/)).toContain("visible");
    expect(frameBefore?.className.split(/\s+/)).not.toContain("invisible");

    rerenderSettings(true);
    const frameWhileOpen = container.querySelector("iframe");
    expect(frameWhileOpen).toBe(frameBefore);
    expect(frameWhileOpen?.getAttribute("src")).toBe(initialSrc);
    expect(frameWhileOpen?.getAttribute("name")).toBe(initialName);
    expect(frameWhileOpen?.className.split(/\s+/)).toContain("invisible");
    expect(frameWhileOpen?.className.split(/\s+/)).toContain("pointer-events-none");
    expect(frameWhileOpen?.className.split(/\s+/)).not.toContain("visible");

    rerenderSettings(false);
    const frameAfterClose = container.querySelector("iframe");
    expect(frameAfterClose).toBe(frameBefore);
    expect(frameAfterClose?.className.split(/\s+/)).toContain("visible");
    expect(frameAfterClose?.className.split(/\s+/)).not.toContain("invisible");
  });

  it("opens grouped official subscription and custom provider menu from sidebar trigger", async () => {
    const onManageProviders = vi.fn();
    const onManageAccounts = vi.fn();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <IdeWorkspaceView
          ideStatus={{
            available: true,
            running: true,
            mode: "pure",
            origin: "http://localhost:18444",
            port: 18444,
            active_project: "/host/alpha",
            active_account_id: "default",
          }}
          selectedProject="/host/alpha"
          sidebarCollapsed={false}
          settingsOpen={false}
          ready
          busy={false}
          accounts={[]}
          providersState={{
            active_mode: "subscription",
            active_provider_id: "",
            bridge_running: false,
            providers: [],
            presets: [],
          }}
          onManageProviders={onManageProviders}
          browserTabs={[]}
          onOpenProject={vi.fn()}
          onManageAccounts={onManageAccounts}
          onOpenSettings={vi.fn()}
          onNotify={vi.fn()}
          onFallbackClipboard={vi.fn()}
        />
      </QueryClientProvider>,
    );

    const trigger = await screen.findByRole("button", { name: "默认账号（未登录）" });
    fireEvent.click(trigger);
    expect(screen.getByText("Claude 官方订阅")).toBeInTheDocument();
    expect(screen.getByText("自定义供应商")).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "添加自定义供应商" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "管理供应商…" }));
    expect(onManageProviders).toHaveBeenCalledTimes(1);
  });

  it("renders zero-project empty state without infinite spinner and disables project-bound actions", async () => {
    mockGet.mockImplementation(async (url: string) => {
      if (url === "/api/ide/projects/sessions") {
        return { active_project: "", updated_at: "2026-11-29T12:00:00Z", projects: [] };
      }
      return {};
    });
    const onOpenProject = vi.fn();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    render(
      <QueryClientProvider client={client}>
        <IdeWorkspaceView
          ideStatus={{
            available: true,
            running: true,
            mode: "pure",
            origin: "http://localhost:18444",
            port: 18444,
            active_project: "",
            active_account_id: "default",
          }}
          selectedProject=""
          sidebarCollapsed={false}
          settingsOpen={false}
          ready
          busy={false}
          accounts={[]}
          browserTabs={[]}
          onOpenProject={onOpenProject}
          onManageAccounts={vi.fn()}
          onOpenSettings={vi.fn()}
          onNotify={vi.fn()}
          onFallbackClipboard={vi.fn()}
        />
      </QueryClientProvider>,
    );

    expect(await screen.findByText("尚未连接工作项目")).toBeInTheDocument();
    expect(screen.queryByText(/正在启动/)).toBeNull();
    expect(screen.getByRole("button", { name: /^新建对话/ })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "工作区菜单" }));
    expect(screen.getByRole("menuitem", { name: "重新连接当前视图" })).toBeDisabled();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("menu", { name: "工作区菜单" })).toBeNull();

    const addButtons = screen.getAllByRole("button", { name: /添加第一个项目/ });
    fireEvent.click(addButtons.at(-1) as HTMLElement);
    expect(onOpenProject).toHaveBeenCalledTimes(1);
  });

  it("invalidates warm pool on unmount and defers cold-open command until iframe onLoad with folder_socket_not_ready retry", async () => {
    let betaCommandCalls = 0;
    mockPost.mockImplementation(async (url: string, body?: unknown) => {
      if (url === "/api/ide/ticket") {
        const req = (body ?? {}) as { project?: string };
        const proj = req.project || "/host/alpha";
        return {
          url: `http://localhost:18444/?ticket=tok-${proj.split("/").at(-1)}`,
          origin: "http://localhost:18444",
          port: 18444,
          project: proj,
          guest_folder: `/workspace/${proj.split("/").at(-1)}`,
          mode: "pure",
          expires_at: "2026-11-29T12:05:00Z",
        };
      }
      if (url === "/api/ide/command") {
        const req = (body ?? {}) as { project?: string; method?: string };
        if (req.project === "/host/beta" && req.method === "newSession") {
          betaCommandCalls += 1;
          if (betaCommandCalls === 1) {
            throw new Error("folder_socket_not_ready");
          }
        }
        return { ok: true };
      }
      return { ok: true };
    });

    const onManageProject = vi.fn();
    const onActiveProjectChange = vi.fn();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    const { container, unmount } = render(
      <QueryClientProvider client={client}>
        <IdeWorkspaceView
          ideStatus={{
            available: true,
            running: true,
            mode: "pure",
            origin: "http://localhost:18444",
            port: 18444,
            active_project: "/host/alpha",
            active_account_id: "default",
          }}
          selectedProject="/host/alpha"
          sidebarCollapsed={false}
          settingsOpen={false}
          ready
          busy={false}
          accounts={[]}
          browserTabs={[]}
          onOpenProject={vi.fn()}
          onManageProject={onManageProject}
          onActiveProjectChange={onActiveProjectChange}
          onManageAccounts={vi.fn()}
          onOpenSettings={vi.fn()}
          onNotify={vi.fn()}
          onFallbackClipboard={vi.fn()}
        />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(container.querySelectorAll("iframe")).toHaveLength(1);
    });

    // Inactive empty project stays collapsed at rest (no repeated "暂无历史对话" clutter) until explicitly expanded
    expect(screen.queryByText("暂无历史对话")).toBeNull();
    const expandBetaBtn = screen.getByRole("button", { name: "展开 beta" });
    expect(expandBetaBtn).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(expandBetaBtn);
    expect(screen.getByText("暂无历史对话")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "收起 beta" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    fireEvent.click(screen.getByRole("button", { name: "收起 beta" }));
    expect(screen.queryByText("暂无历史对话")).toBeNull();

    // Project row menu triggers onManageProject for edit & remove
    fireEvent.click(screen.getByRole("button", { name: "管理项目 beta" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "编辑项目…" }));
    expect(onManageProject).toHaveBeenCalledWith("/host/beta", "edit");

    fireEvent.contextMenu(screen.getByRole("button", { name: "beta" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "移除项目…" }));
    expect(onManageProject).toHaveBeenCalledWith("/host/beta", "remove");

    // Cold-opening beta via "在 beta 新建对话" queues newSession until beta iframe onLoad
    fireEvent.click(screen.getByRole("button", { name: "在 beta 新建对话" }));
    await waitFor(() => {
      expect(container.querySelectorAll("iframe")).toHaveLength(2);
    });
    expect(onActiveProjectChange).toHaveBeenCalledWith("/host/beta");
    expect(betaCommandCalls).toBe(0);

    const betaFrame = [...container.querySelectorAll("iframe")].find((el) =>
      el.getAttribute("title")?.includes("beta"),
    );
    expect(betaFrame).toBeTruthy();
    fireEvent.load(betaFrame as HTMLIFrameElement);

    // First attempt hits folder_socket_not_ready, retries automatically and succeeds
    await waitFor(
      () => {
        expect(betaCommandCalls).toBe(2);
      },
      { timeout: 2500 },
    );

    // Unmounting invalidates warm pool so remounting never reuses a consumed one-time ticket
    expect(useIdeStore.getState().pool.length).toBeGreaterThan(0);
    unmount();
    expect(useIdeStore.getState().pool).toHaveLength(0);
  });

  it("ignores initial browser tab hydration and opens drawer on genuine new tab or cage-open-external-url event", async () => {
    const onBrowserAction = vi.fn();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    const baseProps = {
      ideStatus: {
        available: true,
        running: true,
        mode: "pure" as const,
        origin: "http://localhost:18444",
        port: 18444,
        active_project: "/host/alpha",
        active_account_id: "default",
      },
      selectedProject: "/host/alpha",
      sidebarCollapsed: false,
      settingsOpen: false,
      ready: true,
      busy: false,
      accounts: [],
      onBrowserAction,
      onOpenProject: vi.fn(),
      onManageAccounts: vi.fn(),
      onOpenSettings: vi.fn(),
      onNotify: vi.fn(),
      onFallbackClipboard: vi.fn(),
    };

    const { rerender } = render(
      <QueryClientProvider client={client}>
        <IdeWorkspaceView {...baseProps} browserTabs={[]} />
      </QueryClientProvider>,
    );

    // Hydrating from empty [] -> initial default tab must NOT falsely pop open the drawer
    rerender(
      <QueryClientProvider client={client}>
        <IdeWorkspaceView
          {...baseProps}
          browserTabs={[
            { id: "tab-default", kind: "web", url: "https://www.bing.com/", title: "Bing" },
          ]}
        />
      </QueryClientProvider>,
    );
    expect(useIdeStore.getState().browserDrawerOpen).toBe(false);

    // A genuine post-hydration new tab opens the drawer
    rerender(
      <QueryClientProvider client={client}>
        <IdeWorkspaceView
          {...baseProps}
          browserTabs={[
            { id: "tab-default", kind: "web", url: "https://www.bing.com/", title: "Bing" },
            { id: "tab-oauth", kind: "web", url: "https://claude.ai/oauth", title: "Claude" },
          ]}
        />
      </QueryClientProvider>,
    );
    expect(useIdeStore.getState().browserDrawerOpen).toBe(true);

    // Close drawer, then dispatch cage-open-external-url from macOS native shell
    act(() => {
      useIdeStore.getState().setBrowserDrawerOpen(false);
    });
    act(() => {
      window.dispatchEvent(
        new CustomEvent("cage-open-external-url", { detail: { url: "javascript:alert(1)" } }),
      );
    });
    expect(useIdeStore.getState().browserDrawerOpen).toBe(false);
    expect(onBrowserAction).not.toHaveBeenCalled();

    act(() => {
      window.dispatchEvent(
        new CustomEvent("cage-open-external-url", {
          detail: { url: "http://localhost:5173/preview" },
        }),
      );
    });
    expect(useIdeStore.getState().browserDrawerOpen).toBe(true);
    expect(onBrowserAction).toHaveBeenCalledWith("/browser/new", {
      url: "http://localhost:5173/preview",
      incognito: false,
    });
    await act(async () => {
      await Promise.resolve();
    });
  });

  it("syncs host semantic theme colors (surface/chrome/border/accent) to guest immediately on ready", async () => {
    vi.useFakeTimers();
    try {
      const { container, unmount } = renderWorkspace();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(container.querySelectorAll("iframe")).toHaveLength(1);
      fireEvent.load(container.querySelector("iframe") as HTMLIFrameElement);

      // Fires immediately (0ms timer) with semantic theme colors
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(mockPost).toHaveBeenCalledWith(
        "/api/ide/command",
        expect.objectContaining({
          project: "/host/alpha",
          method: "syncTheme",
          params: expect.objectContaining({
            colors: expect.objectContaining({
              surface: expect.stringMatching(/^#[0-9a-f]{6}$/i),
              chrome: expect.stringMatching(/^#[0-9a-f]{6}$/i),
              sidebar: expect.stringMatching(/^#[0-9a-f]{6}$/i),
              ink: expect.stringMatching(/^#[0-9a-f]{6}$/i),
              border: expect.stringMatching(/^#[0-9a-f]{6}$/i),
              accent: expect.stringMatching(/^#[0-9a-f]{6}$/i),
            }),
          }),
        }),
      );
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps loading skeleton until ladybox:ready postMessage arrives and syncs newly created session highlight & header title", async () => {
    let sessionList: Array<{ id: string; title: string; updated_at: string }> = [
      { id: "sess-1", title: "旧对话", updated_at: "2026-11-29T10:00:00Z" },
    ];
    mockGet.mockImplementation((url: string) => {
      if (url === "/api/ide/projects/sessions") {
        return Promise.resolve({
          active_project: "/host/alpha",
          projects: [
            {
              workspace: "/host/alpha",
              name: "alpha",
              guest_folder: "/workspace/alpha",
              running: true,
              session_count: sessionList.length,
              sessions: sessionList,
            },
          ],
        });
      }
      return Promise.resolve({});
    });
    mockPost.mockImplementation((url: string, body?: unknown) => {
      if (url === "/api/ide/ticket") {
        return Promise.resolve({
          url: "http://localhost:18444/?ticket=tok-ready",
          origin: "http://localhost:18444",
          port: 18444,
          project: "/host/alpha",
          guest_folder: "/workspace/alpha",
          mode: "pure",
          expires_at: "2026-11-29T12:05:00Z",
        });
      }
      if (url === "/api/ide/command") {
        const req = (body ?? {}) as { method?: string };
        if (req.method === "newSession") {
          sessionList = [
            { id: "sess-2", title: "全新对话标题", updated_at: "2026-11-29T11:00:00Z" },
            ...sessionList,
          ];
          return Promise.resolve({ ok: true, session_id: "sess-2" });
        }
        return Promise.resolve({ ok: true });
      }
      return Promise.resolve({ ok: true });
    });

    const { container } = renderWorkspace();
    await waitFor(() => {
      expect(container.querySelectorAll("iframe")).toHaveLength(1);
    });
    const iframe = container.querySelector("iframe") as HTMLIFrameElement;

    // Bare iframe.load keeps skeleton visible until ladybox:ready arrives
    fireEvent.load(iframe);
    expect(screen.getByText(/正在启动 alpha 工作区/)).toBeInTheDocument();

    // Trusted ladybox:ready postMessage matching frameName dismisses skeleton immediately
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "http://localhost:18444",
          data: { type: "ladybox:ready", mode: "pure", frameName: iframe.name },
        }),
      );
    });
    await waitFor(() => {
      expect(screen.queryByText(/正在启动 alpha 工作区/)).toBeNull();
    });

    // Clicking 新建对话 updates activeSessionId and syncs header title
    fireEvent.click(screen.getByRole("button", { name: "在 alpha 新建对话" }));
    await waitFor(() => {
      expect(useIdeStore.getState().activeSessionId).toBe("sess-2");
      expect(screen.getAllByText("全新对话标题").length).toBeGreaterThanOrEqual(2);
    });
  });

  it("evicts externally removed activeProject cleanly on sessions refresh without 403 error toast", async () => {
    let projectsPayload = [
      {
        workspace: "/host/alpha",
        name: "alpha",
        guest_folder: "/workspace/alpha",
        running: true,
        session_count: 0,
        sessions: [],
      },
      {
        workspace: "/host/beta",
        name: "beta",
        guest_folder: "/workspace/beta",
        running: true,
        session_count: 0,
        sessions: [],
      },
    ];
    mockGet.mockImplementation((url: string) => {
      if (url === "/api/ide/projects/sessions") {
        return Promise.resolve({
          active_project: projectsPayload[0]?.workspace ?? "",
          projects: projectsPayload,
        });
      }
      return Promise.resolve({});
    });

    const onNotify = vi.fn();
    const { container } = renderWorkspace(false, onNotify);
    await waitFor(() => {
      expect(container.querySelectorAll("iframe")).toHaveLength(1);
      expect(useIdeStore.getState().activeProject).toBe("/host/alpha");
    });

    // External removal deletes /host/alpha; refreshing sessions falls back to /host/beta without error toast
    projectsPayload = projectsPayload.filter((item) => item.workspace !== "/host/alpha");
    fireEvent.click(screen.getByRole("button", { name: "刷新对话列表" }));
    await waitFor(() => {
      expect(useIdeStore.getState().activeProject).toBe("/host/beta");
      expect(useIdeStore.getState().pool.some((entry) => entry.project === "/host/alpha")).toBe(
        false,
      );
    });
    expect(onNotify).not.toHaveBeenCalled();
  });

  it("omits top offline onboarding banner, routes provider/proxy/account actions via IdeHeader menu, and keeps browser drawer offline overlay & sidebar create-project shortcut", async () => {
    const onManageProviders = vi.fn();
    const onManageAccounts = vi.fn();
    const onConfigureProxy = vi.fn();
    const onCreateProject = vi.fn();
    const onNewBrowserTab = vi.fn();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    render(
      <QueryClientProvider client={client}>
        <IdeWorkspaceView
          ideStatus={{
            available: true,
            running: true,
            mode: "pure",
            origin: "http://localhost:18444",
            port: 18444,
            active_project: "/host/alpha",
            active_account_id: "default",
          }}
          selectedProject="/host/alpha"
          sidebarCollapsed={false}
          settingsOpen={false}
          ready
          busy={false}
          setupProxy
          networkMode="offline"
          accountSignedIn={false}
          accounts={[]}
          providersState={{
            active_mode: "subscription",
            active_provider_id: "",
            bridge_running: false,
            providers: [],
            presets: [],
          }}
          browserTabs={[
            { id: "tab-bing", kind: "web", url: "https://www.bing.com/", title: "Bing" },
          ]}
          activeBrowserTabId="tab-bing"
          onOpenProject={vi.fn()}
          onCreateProject={onCreateProject}
          onManageAccounts={onManageAccounts}
          onManageProviders={onManageProviders}
          onConfigureProxy={onConfigureProxy}
          onNewBrowserTab={onNewBrowserTab}
          onOpenSettings={vi.fn()}
          onNotify={vi.fn()}
          onFallbackClipboard={vi.fn()}
        />
      </QueryClientProvider>,
    );

    // 1. No 3rd-layer offline onboarding banner stacked above the canvas; actions live in ⋯ menu
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "工作区菜单" })).toBeInTheDocument();
    });
    expect(screen.queryByRole("region", { name: "首次使用引导" })).toBeNull();
    expect(screen.queryByRole("button", { name: "配置自定义供应商" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "工作区菜单" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "管理模型供应商…" }));
    expect(onManageProviders).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "工作区菜单" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "配置代理…" }));
    expect(onConfigureProxy).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "工作区菜单" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "管理 Claude 账号…" }));
    expect(onManageAccounts).toHaveBeenCalledTimes(1);

    // 2. Sidebar "+" button goes directly to create project handler
    fireEvent.click(screen.getByRole("button", { name: "添加项目" }));
    expect(onCreateProject).toHaveBeenCalledTimes(1);

    // 3. Browser drawer shows offline status for non-local URL and exposes new-tab in overflow menu
    act(() => {
      useIdeStore.getState().setBrowserDrawerOpen(true);
    });
    expect(await screen.findByText("离线模式")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "更多浏览器操作" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /新建标签页/ }));
    expect(onNewBrowserTab).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "去配置代理" }));
    expect(onConfigureProxy).toHaveBeenCalledTimes(2);
  });

  it("routes on-demand network safety check through IdeHeader menu only when offline and never renders a 3rd-layer banner", async () => {
    const onOpenSafety = vi.fn();
    const onManageAccounts = vi.fn();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    const commonProps = {
      ideStatus: {
        available: true,
        running: true,
        mode: "pure" as const,
        origin: "http://localhost:18444",
        port: 18444,
        active_project: "/host/alpha",
        active_account_id: "default",
      },
      selectedProject: "/host/alpha",
      sidebarCollapsed: false,
      settingsOpen: false,
      busy: false,
      setupProxy: false,
      accountSignedIn: false,
      accounts: [] as const,
      providersState: {
        active_mode: "subscription" as const,
        active_provider_id: "",
        bridge_running: false,
        providers: [],
        presets: [],
      },
      browserTabs: [],
      onOpenProject: vi.fn(),
      onManageAccounts,
      onManageProviders: vi.fn(),
      onOpenSafety,
      onOpenSettings: vi.fn(),
      onNotify: vi.fn(),
      onFallbackClipboard: vi.fn(),
    };

    const { rerender } = render(
      <QueryClientProvider client={client}>
        <IdeWorkspaceView {...commonProps} ready accountsLoaded networkMode="closed" />
      </QueryClientProvider>,
    );
    expect(screen.queryByRole("region", { name: "首次使用引导" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "工作区菜单" }));
    expect(screen.queryByRole("menuitem", { name: "配置代理…" })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "查看网络检查" }));
    expect(onOpenSafety).toHaveBeenCalledTimes(1);
    expect(onManageAccounts).not.toHaveBeenCalled();

    rerender(
      <QueryClientProvider client={client}>
        <IdeWorkspaceView {...commonProps} ready accountsLoaded networkMode="open" />
      </QueryClientProvider>,
    );
    expect(screen.queryByRole("region", { name: "首次使用引导" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "工作区菜单" }));
    expect(screen.queryByRole("menuitem", { name: "查看网络检查" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "配置代理…" })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "管理 Claude 账号…" }));
    expect(onManageAccounts).toHaveBeenCalledTimes(1);
  });

  it("supports keyboard Escape focus restoration on IdeHeader workspace menu and guards toggleLayoutMode against double-clicks", async () => {
    let resolveMode!: (value: unknown) => void;
    mockPost.mockImplementation((url: string, body?: unknown) => {
      if (url === "/api/ide/ticket") {
        const req = (body ?? {}) as { project?: string };
        const proj = req.project || "/host/alpha";
        return Promise.resolve({
          url: `http://localhost:18444/?ticket=tok-${proj.split("/").at(-1)}`,
          origin: "http://localhost:18444",
          port: 18444,
          project: proj,
          guest_folder: `/workspace/${proj.split("/").at(-1)}`,
          mode: "pure",
          expires_at: "2026-11-29T12:05:00Z",
        });
      }
      if (url === "/api/ide/mode") {
        return new Promise((resolve) => {
          resolveMode = resolve;
        });
      }
      return Promise.resolve({ ok: true });
    });

    const { container } = renderWorkspace();
    await waitFor(() => {
      expect(container.querySelectorAll("iframe")).toHaveLength(1);
    });

    // Triggering 切换完整 IDE via ⋯ menu disables the item while in-flight so repeat triggers cannot issue a 2nd request
    const menuTrigger = screen.getByRole("button", { name: "工作区菜单" });
    fireEvent.click(menuTrigger);
    fireEvent.click(screen.getByRole("menuitem", { name: "切换完整 IDE ⌘⇧E" }));
    await waitFor(() => {
      expect(mockPost.mock.calls.filter(([url]) => url === "/api/ide/mode")).toHaveLength(1);
    });

    fireEvent.click(menuTrigger);
    const pendingToggleItem = screen.getByRole("menuitem", { name: "切换完整 IDE ⌘⇧E" });
    expect(pendingToggleItem).toBeDisabled();
    fireEvent.click(pendingToggleItem);
    expect(mockPost.mock.calls.filter(([url]) => url === "/api/ide/mode")).toHaveLength(1);

    // Menu keyboard navigation & Escape returns focus to trigger
    const menu = screen.getByRole("menu", { name: "工作区菜单" });
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(screen.queryByRole("menu", { name: "工作区菜单" })).toBeNull();
    expect(document.activeElement).toBe(menuTrigger);

    resolveMode({ ok: true, mode: "ide" });
    await waitFor(() => {
      expect(useIdeStore.getState().layoutMode).toBe("ide");
      expect(screen.getByRole("button", { name: /纯净对话/ })).toBeInTheDocument();
    });

    // Breadcrumb labels expose title attributes for truncated project/session names
    const breadcrumb = screen.getByRole("navigation", { name: "当前工作区位置" });
    expect(breadcrumb.querySelector('span[title="alpha"]')).not.toBeNull();
    expect(breadcrumb.querySelector('span[title="新对话"]')).not.toBeNull();
    fireEvent.click(screen.getByText("Fix sidebar bug"));
    await waitFor(() => {
      expect(breadcrumb.querySelector('span[title="Fix sidebar bug"]')).not.toBeNull();
    });
  });

  it("closes drawer tabs via close button, unmounts drawer immediately when workspaceVisible becomes false, and preserves classic remoteRef", async () => {
    const onCloseBrowserTab = vi.fn();
    const remoteRef: { current: WorkbenchRemoteHandle | null } = { current: null };
    const tabs = [
      { id: "tab-1", kind: "web", url: "http://localhost:3000", title: "Local App" },
      { id: "tab-2", kind: "web", url: "http://localhost:8080", title: "Docs" },
    ];
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    const renderView = (workspaceVisible: boolean) => (
      <QueryClientProvider client={client}>
        <IdeWorkspaceView
          ideStatus={{
            available: true,
            running: true,
            mode: "pure",
            origin: "http://localhost:18444",
            port: 18444,
            active_project: "/host/alpha",
            active_account_id: "default",
          }}
          selectedProject="/host/alpha"
          sidebarCollapsed={false}
          settingsOpen={false}
          workspaceVisible={workspaceVisible}
          ready
          busy={false}
          accounts={[]}
          browserTabs={tabs}
          browserTabLayout="vertical"
          activeBrowserTabId="tab-1"
          remoteRef={remoteRef}
          onCloseBrowserTab={onCloseBrowserTab}
          onOpenProject={vi.fn()}
          onManageAccounts={vi.fn()}
          onOpenSettings={vi.fn()}
          onNotify={vi.fn()}
          onFallbackClipboard={vi.fn()}
        />
      </QueryClientProvider>
    );

    const { rerender } = render(renderView(true));
    act(() => {
      useIdeStore.getState().setBrowserDrawerOpen(true);
    });

    const closeTabBtn = await screen.findByRole("button", { name: "关闭标签页 Local App" });
    fireEvent.click(closeTabBtn);
    expect(onCloseBrowserTab).toHaveBeenCalledWith(tabs[0]);
    await waitFor(() => {
      expect(screen.getByTestId("drawer-remote-view")).toHaveAttribute("data-visible", "true");
    });

    // Simulate classic mode claiming remoteRef before drawer unmounts on workspaceVisible=false
    const classicHandle: WorkbenchRemoteHandle = {
      focus: vi.fn(),
      edit: vi.fn().mockReturnValue(true),
      copy: vi.fn().mockResolvedValue(undefined),
      paste: vi.fn().mockResolvedValue(undefined),
      pasteText: vi.fn(),
      transfer: vi.fn(),
    };
    remoteRef.current = classicHandle;

    rerender(renderView(false));
    expect(screen.queryByTestId("drawer-remote-view")).toBeNull();
    expect(remoteRef.current).toBe(classicHandle);
  });

  it("renders official account switching label cleanly in IdeViewportPool without subtitles", () => {
    render(
      <IdeViewportPool
        pool={[]}
        activeProject="/host/alpha"
        ideRunning
        sourceSwitching
        switchingLabel="正在切换 Claude 账号…"
        onFrameLoaded={vi.fn()}
        onRetry={vi.fn()}
      />,
    );

    expect(screen.getByText("正在切换 Claude 账号…")).toBeInTheDocument();
    expect(screen.queryByText(/自定义供应商桥接/)).toBeNull();
  });

  it("resets browser tab hydration across Stop -> Start, restores remoteRef when returning to open drawer, and exposes drawer downloads & a11y semantics", async () => {
    const remoteRef: { current: WorkbenchRemoteHandle | null } = { current: null };
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    const baseProps = {
      ideStatus: {
        available: true,
        running: true,
        mode: "pure" as const,
        origin: "http://localhost:18444",
        port: 18444,
        active_project: "/host/alpha",
        active_account_id: "default",
      },
      selectedProject: "/host/alpha",
      sidebarCollapsed: false,
      settingsOpen: false,
      busy: false,
      accounts: [],
      remoteRef,
      downloads: [
        {
          id: "dl-1",
          name: "report.pdf",
          state: "saved",
          target: "desktop",
        },
      ],
      onOpenProject: vi.fn(),
      onManageAccounts: vi.fn(),
      onOpenSettings: vi.fn(),
      onNotify: vi.fn(),
      onFallbackClipboard: vi.fn(),
    };

    const { rerender } = render(
      <QueryClientProvider client={client}>
        <IdeWorkspaceView
          {...baseProps}
          ready
          running
          workspaceVisible
          browserTabs={[{ id: "tab-old", kind: "web", url: "https://example.com/", title: "Old" }]}
          activeBrowserTabId="tab-old"
        />
      </QueryClientProvider>,
    );

    // 1. Stop -> Start with brand-new Chromium tab.id, plus cold-start 1->1 target replacement
    // (e.g. about:blank -> restored home page), must NOT auto-open a previously closed drawer
    rerender(
      <QueryClientProvider client={client}>
        <IdeWorkspaceView
          {...baseProps}
          ready={false}
          running={false}
          workspaceVisible
          browserTabs={[]}
        />
      </QueryClientProvider>,
    );
    rerender(
      <QueryClientProvider client={client}>
        <IdeWorkspaceView
          {...baseProps}
          ready
          running
          workspaceVisible
          browserTabs={[{ id: "tab-blank", kind: "web", url: "about:blank", title: "about:blank" }]}
          activeBrowserTabId="tab-blank"
        />
      </QueryClientProvider>,
    );
    expect(useIdeStore.getState().browserDrawerOpen).toBe(false);

    rerender(
      <QueryClientProvider client={client}>
        <IdeWorkspaceView
          {...baseProps}
          ready
          running
          workspaceVisible
          browserTabs={[
            { id: "tab-fresh", kind: "web", url: "https://www.bing.com/", title: "Bing" },
          ]}
          activeBrowserTabId="tab-fresh"
        />
      </QueryClientProvider>,
    );
    expect(useIdeStore.getState().browserDrawerOpen).toBe(false);

    // 2. Open drawer and verify BrowserDownloads entry, overflow zoom controls, full/split toggle, and sidebar aria-current
    act(() => {
      useIdeStore.getState().setBrowserDrawerOpen(true);
    });
    const downloadsBtn = await screen.findByRole("button", { name: "浏览器下载" });
    expect(downloadsBtn.closest(".navigation-row")).not.toBeNull();
    fireEvent.click(downloadsBtn);
    expect(await screen.findByRole("dialog", { name: "下载文件" })).toBeInTheDocument();
    expect(screen.getByText("report.pdf")).toBeInTheDocument();

    // Open overflow menu -> zoom in -> inline zoom reset badge appears in address bar
    fireEvent.click(screen.getByRole("button", { name: "更多浏览器操作" }));
    expect(screen.getByRole("button", { name: "重置缩放至 100%" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "放大页面" }));
    expect(screen.getByRole("button", { name: /当前缩放 110%/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /当前缩放 110%/ }));
    expect(screen.queryByRole("button", { name: /当前缩放 110%/ })).toBeNull();

    // Full-width <-> Split toggle switches display mode cleanly via ⋯ overflow menu
    if (!screen.queryByRole("menu", { name: "更多浏览器操作" })) {
      fireEvent.click(screen.getByRole("button", { name: "更多浏览器操作" }));
    }
    fireEvent.click(screen.getByRole("menuitem", { name: "全幅展开浏览器" }));
    expect(useIdeStore.getState().browserDisplayMode).toBe("full");
    fireEvent.click(screen.getByRole("button", { name: "更多浏览器操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "与工作区分屏对照" }));
    expect(useIdeStore.getState().browserDisplayMode).toBe("docked");

    // Sidebar session aria-current marks the active session
    const sessBtn = await screen.findByRole("button", { name: /Fix sidebar bug/ });
    fireEvent.click(sessBtn);
    await waitFor(() => {
      expect(sessBtn).toHaveAttribute("aria-current", "page");
    });

    // 3. Returning from Classic Mode restores remoteRef even if Classic cleanup nulled remoteRef.current
    await waitFor(() => {
      expect(remoteRef.current).not.toBeNull();
    });
    rerender(
      <QueryClientProvider client={client}>
        <IdeWorkspaceView
          {...baseProps}
          ready
          running
          workspaceVisible={false}
          browserTabs={[
            { id: "tab-fresh", kind: "web", url: "https://www.bing.com/", title: "Bing" },
          ]}
          activeBrowserTabId="tab-fresh"
        />
      </QueryClientProvider>,
    );
    remoteRef.current = null;
    rerender(
      <QueryClientProvider client={client}>
        <IdeWorkspaceView
          {...baseProps}
          ready
          running
          workspaceVisible
          browserTabs={[
            { id: "tab-fresh", kind: "web", url: "https://www.bing.com/", title: "Bing" },
          ]}
          activeBrowserTabId="tab-fresh"
        />
      </QueryClientProvider>,
    );
    await waitFor(() => {
      expect(remoteRef.current).not.toBeNull();
    });
  });

  it("maps exitNodes names in IdeSidebar, matches adopted profile_id, and routes account switches through atomic_switch", async () => {
    const onAtomicSwitchAccount = vi.fn(async () => undefined);
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const hexNodeA = "a1b2c3d4e5f60718293a4b5c";
    const hexNodeMissing = "f0e1d2c3b4a5968778695a4b";

    render(
      <QueryClientProvider client={client}>
        <IdeWorkspaceView
          ideStatus={{
            available: true,
            running: true,
            mode: "pure",
            origin: "http://localhost:18444",
            port: 18444,
            active_project: "/host/alpha",
            active_account_id: "adopted-guest-prof",
          }}
          selectedProject="/host/alpha"
          sidebarCollapsed={false}
          settingsOpen={false}
          ready
          busy={false}
          accounts={[
            {
              id: "acct-adopted",
              profile_id: "adopted-guest-prof",
              email: "adopted@example.com",
              label: "主力账号",
              source: "managed",
              status: "ready",
              enabled: true,
              bound_exit_node: hexNodeA,
            },
            {
              id: "acct-second",
              email: "second@example.com",
              label: "日本专线号",
              source: "managed",
              status: "ready",
              enabled: true,
              bound_exit_node: hexNodeMissing,
            },
          ]}
          exitNodes={[{ id: hexNodeA, name: "东京住宅 01" }]}
          onAtomicSwitchAccount={onAtomicSwitchAccount}
          browserTabs={[]}
          onOpenProject={vi.fn()}
          onManageAccounts={vi.fn()}
          onOpenSettings={vi.fn()}
          onNotify={vi.fn()}
          onFallbackClipboard={vi.fn()}
        />
      </QueryClientProvider>,
    );

    // Bottom account trigger recognizes adopted account via profile_id
    const trigger = await screen.findByRole("button", { name: "主力账号" });
    fireEvent.click(trigger);

    // Displays resolved human-readable node name and friendly fallback instead of raw 24-hex IDs
    expect(screen.getByText("绑定节点：东京住宅 01")).toBeInTheDocument();
    expect(screen.queryByText(new RegExp(hexNodeA))).toBeNull();
    expect(screen.queryByText(new RegExp(hexNodeMissing))).toBeNull();
    expect(screen.getByText("绑定节点：已绑定节点（当前订阅未找到）")).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /主力账号.*当前/ })).toBeInTheDocument();

    // Switching to another bound account uses atomic_switch instead of raw /api/ide/account
    fireEvent.click(screen.getByRole("menuitem", { name: /日本专线号/ }));
    await waitFor(() => {
      expect(onAtomicSwitchAccount).toHaveBeenCalledWith("acct-second");
    });
    expect(mockPost.mock.calls.some(([url]) => url === "/api/ide/account")).toBe(false);
  });

  it("keeps browser drawer auto-open working for running 0 -> 1 tabs after all tabs are closed", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const baseProps = {
      ideStatus: {
        available: true,
        running: true,
        mode: "pure" as const,
        origin: "http://localhost:18444",
        port: 18444,
        active_project: "/host/alpha",
        active_account_id: "default",
      },
      selectedProject: "/host/alpha",
      sidebarCollapsed: false,
      settingsOpen: false,
      ready: true,
      running: true,
      workspaceVisible: true,
      busy: false,
      accounts: [],
      onOpenProject: vi.fn(),
      onManageAccounts: vi.fn(),
      onOpenSettings: vi.fn(),
      onNotify: vi.fn(),
      onFallbackClipboard: vi.fn(),
    };

    const { rerender } = render(
      <QueryClientProvider client={client}>
        <IdeWorkspaceView
          {...baseProps}
          browserTabs={[{ id: "tab-initial", kind: "web", url: "https://bing.com", title: "Bing" }]}
          activeBrowserTabId="tab-initial"
        />
      </QueryClientProvider>,
    );
    expect(useIdeStore.getState().browserDrawerOpen).toBe(false);

    // User closes all browser tabs (1 -> 0) while VM remains running & ready
    rerender(
      <QueryClientProvider client={client}>
        <IdeWorkspaceView {...baseProps} browserTabs={[]} />
      </QueryClientProvider>,
    );
    expect(useIdeStore.getState().browserDrawerOpen).toBe(false);

    // Later OAuth / xdg-open creates first tab (0 -> 1): drawer MUST auto-open
    rerender(
      <QueryClientProvider client={client}>
        <IdeWorkspaceView
          {...baseProps}
          browserTabs={[
            { id: "tab-oauth", kind: "web", url: "https://claude.ai/login", title: "Login" },
          ]}
          activeBrowserTabId="tab-oauth"
        />
      </QueryClientProvider>,
    );
    expect(useIdeStore.getState().browserDrawerOpen).toBe(true);
  });

  it("prevents stale cold-project tickets from hijacking activeProject, blocks zombie writes on unmount, and deduplicates rapid newConversation clicks", async () => {
    let resolveBetaTicket!: (value: unknown) => void;
    let resolveNewSession!: (value: unknown) => void;
    let newSessionCalls = 0;

    mockPost.mockImplementation((url: string, body?: unknown) => {
      const req = (body ?? {}) as { project?: string; method?: string; mode?: string };
      if (url === "/api/ide/ticket") {
        if (req.project === "/host/beta") {
          return new Promise((resolve) => {
            resolveBetaTicket = resolve;
          });
        }
        return Promise.resolve({
          url: `http://localhost:18444/?ticket=tok-alpha&folder=${encodeURIComponent(req.project || "/host/alpha")}`,
          origin: "http://localhost:18444",
          port: 18444,
          project: req.project || "/host/alpha",
          guest_folder: "/workspace/alpha",
          mode: req.mode || "pure",
          expires_at: "2026-11-21T12:05:00Z",
        });
      }
      if (url === "/api/ide/command" && req.method === "newSession") {
        newSessionCalls += 1;
        return new Promise((resolve) => {
          resolveNewSession = resolve;
        });
      }
      return Promise.resolve({ ok: true });
    });

    const { unmount } = renderWorkspace();

    await waitFor(() => {
      expect(useIdeStore.getState().activeProject).toBe("/host/alpha");
      expect(useIdeStore.getState().pool).toHaveLength(1);
    });

    // Double-click "新建对话" while in-flight: must only send one newSession command
    const newConvBtn = screen.getByRole("button", { name: /^新建对话/ });
    fireEvent.click(newConvBtn);
    fireEvent.click(newConvBtn);
    await waitFor(() => {
      expect(newSessionCalls).toBe(1);
    });
    resolveNewSession({ ok: true });

    // Switch to cold project beta (slow ticket), then immediately switch back to warm alpha
    fireEvent.click(screen.getByRole("button", { name: "beta" }));
    await waitFor(() => {
      expect(resolveBetaTicket).toBeTypeOf("function");
    });
    fireEvent.click(screen.getByRole("button", { name: "alpha" }));
    expect(useIdeStore.getState().activeProject).toBe("/host/alpha");

    // Stale beta ticket resolves late: must NOT hijack activeProject back to beta or pollute pool
    await act(async () => {
      resolveBetaTicket({
        url: "http://localhost:18444/?ticket=tok-beta-stale",
        origin: "http://localhost:18444",
        port: 18444,
        project: "/host/beta",
        guest_folder: "/workspace/beta",
        mode: "pure",
        expires_at: "2026-11-21T12:05:00Z",
      });
      await Promise.resolve();
    });
    expect(useIdeStore.getState().activeProject).toBe("/host/alpha");
    expect(useIdeStore.getState().pool.map((item) => item.project)).toEqual(["/host/alpha"]);

    // Unmount with an in-flight ticket: late resolution must NOT re-populate cleared pool
    resolveBetaTicket = undefined as unknown as (value: unknown) => void;
    fireEvent.click(screen.getByRole("button", { name: "beta" }));
    await waitFor(() => {
      expect(resolveBetaTicket).toBeTypeOf("function");
    });
    unmount();
    expect(useIdeStore.getState().pool).toEqual([]);
    await act(async () => {
      resolveBetaTicket({
        url: "http://localhost:18444/?ticket=tok-beta-zombie",
        origin: "http://localhost:18444",
        port: 18444,
        project: "/host/beta",
        guest_folder: "/workspace/beta",
        mode: "pure",
        expires_at: "2026-11-21T12:05:00Z",
      });
      await Promise.resolve();
    });
    expect(useIdeStore.getState().pool).toEqual([]);
  });

  it("defers initial IDE ticket boot while an environment job is running and boots seamlessly once idle", async () => {
    const onNotify = vi.fn();
    let ticketCalls = 0;

    mockPost.mockImplementation(async (url: string, body?: unknown) => {
      const req = (body ?? {}) as { project?: string; mode?: string };
      if (url === "/api/ide/ticket") {
        ticketCalls += 1;
        return {
          url: `http://localhost:18444/?ticket=tok-after-busy&folder=${encodeURIComponent(req.project || "/host/alpha")}`,
          origin: "http://localhost:18444",
          port: 18444,
          project: req.project || "/host/alpha",
          guest_folder: "/workspace/alpha",
          mode: req.mode || "pure",
          expires_at: "2026-11-21T12:05:00Z",
        };
      }
      return { ok: true };
    });

    const { rerenderBusy } = renderWorkspace(false, onNotify, true);

    await waitFor(() => {
      expect(screen.getByText("正在启动 Claude 工作区…")).toBeInTheDocument();
    });
    expect(ticketCalls).toBe(0);
    expect(screen.queryByText("无法打开 Claude 工作区")).not.toBeInTheDocument();
    expect(screen.queryByText("尚未连接工作项目")).not.toBeInTheDocument();
    expect(onNotify).not.toHaveBeenCalled();

    rerenderBusy(false);

    await waitFor(() => {
      expect(ticketCalls).toBe(1);
      expect(useIdeStore.getState().activeProject).toBe("/host/alpha");
      expect(useIdeStore.getState().pool).toHaveLength(1);
    });
    expect(screen.queryByText("无法打开 Claude 工作区")).not.toBeInTheDocument();
    expect(onNotify).not.toHaveBeenCalled();
  });

  it("transparently retries transient 409 job_busy ticket conflicts and recovers cold-start errors via retry button", async () => {
    const onNotify = vi.fn();
    let ticketAttempt = 0;

    mockPost.mockImplementation(async (url: string, body?: unknown) => {
      const req = (body ?? {}) as { project?: string; mode?: string };
      if (url === "/api/ide/ticket") {
        ticketAttempt += 1;
        if (ticketAttempt === 1) {
          throw new ApiError("另一个操作仍在进行，请稍候", 409, "", undefined, "job_busy");
        }
        return {
          url: `http://localhost:18444/?ticket=tok-recovered-${ticketAttempt}`,
          origin: "http://localhost:18444",
          port: 18444,
          project: req.project || "/host/alpha",
          guest_folder: "/workspace/alpha",
          mode: req.mode || "pure",
          expires_at: "2026-11-21T12:05:00Z",
        };
      }
      return { ok: true };
    });

    const { unmount } = renderWorkspace(false, onNotify, false);

    await waitFor(
      () => {
        expect(ticketAttempt).toBe(2);
        expect(useIdeStore.getState().activeProject).toBe("/host/alpha");
        expect(useIdeStore.getState().pool).toHaveLength(1);
      },
      { timeout: 2500 },
    );
    expect(screen.queryByText("无法打开 Claude 工作区")).not.toBeInTheDocument();
    expect(onNotify).not.toHaveBeenCalled();
    unmount();

    // Non-busy cold-start error shows the error panel even when activeProject is still empty,
    // and clicking "重试连接" retries the candidate project instead of no-oping.
    useIdeStore.getState().reset();
    let coldAttempts = 0;
    mockPost.mockImplementation(async (url: string, body?: unknown) => {
      const req = (body ?? {}) as { project?: string; mode?: string };
      if (url === "/api/ide/ticket") {
        coldAttempts += 1;
        if (coldAttempts === 1) {
          throw new ApiError("code-server 服务尚未就绪，请稍后重试", 503);
        }
        return {
          url: "http://localhost:18444/?ticket=tok-manual-retry",
          origin: "http://localhost:18444",
          port: 18444,
          project: req.project || "/host/alpha",
          guest_folder: "/workspace/alpha",
          mode: req.mode || "pure",
          expires_at: "2026-11-21T12:05:00Z",
        };
      }
      return { ok: true };
    });

    renderWorkspace(false, onNotify, false);

    await waitFor(() => {
      expect(screen.getByText("无法打开 Claude 工作区")).toBeInTheDocument();
      expect(screen.getByText("code-server 服务尚未就绪，请稍后重试")).toBeInTheDocument();
    });
    expect(useIdeStore.getState().activeProject).toBe("");

    fireEvent.click(screen.getByRole("button", { name: "重试连接" }));

    await waitFor(() => {
      expect(coldAttempts).toBe(2);
      expect(useIdeStore.getState().activeProject).toBe("/host/alpha");
      expect(useIdeStore.getState().pool).toHaveLength(1);
    });
    expect(screen.queryByText("无法打开 Claude 工作区")).not.toBeInTheDocument();
  });

  it("omits duplicate bottom LadyBox companion block while keeping inline waiting_permission session badge clickable", async () => {
    mockGet.mockImplementation(async (url: string) => {
      if (url === "/api/ide/projects/sessions") {
        return {
          active_project: "/host/alpha",
          updated_at: "2026-11-21T12:00:00Z",
          projects: [
            {
              workspace: "/host/alpha",
              name: "alpha",
              guest_folder: "/workspace/alpha",
              sessions: [
                {
                  id: "sess-perm",
                  title: "需要确认的命令",
                  updated_at: 1700000100,
                  activity: "waiting_permission",
                },
              ],
            },
          ],
        };
      }
      return {};
    });

    mockPost.mockImplementation(async (url: string, body?: unknown) => {
      const req = (body ?? {}) as { project?: string; mode?: string };
      if (url === "/api/ide/ticket") {
        return {
          url: "http://localhost:18444/?ticket=tok-comp",
          origin: "http://localhost:18444",
          port: 18444,
          project: req.project || "/host/alpha",
          guest_folder: "/workspace/alpha",
          mode: req.mode || "pure",
          expires_at: "2026-11-21T12:05:00Z",
        };
      }
      return { ok: true };
    });

    renderWorkspace();

    await waitFor(() => {
      expect(screen.getByText("需要确认的命令")).toBeInTheDocument();
      expect(screen.getByText("待确认")).toBeInTheDocument();
    });

    expect(screen.queryByRole("button", { name: "LadyBox 迷你伴侣" })).toBeNull();
    expect(screen.queryByRole("button", { name: "打开 LadyBox 状态与分享" })).toBeNull();
    expect(screen.queryByRole("button", { name: "停止虚拟机" })).toBeNull();

    fireEvent.click(screen.getByText("需要确认的命令"));

    await waitFor(() => {
      expect(useIdeStore.getState().activeSessionId).toBe("sess-perm");
    });
  });

  it("normalizes closed-tab address bar inputs (bare domains, searches, ladybox://settings), stops VNC on offline overlay, shows VNC loading bar, and aligns zoom bounds [0.5, 2.0]", async () => {
    const onBrowserAction = vi.fn().mockResolvedValue({});
    const onOpenBrowserSettings = vi.fn();
    const onNotify = vi.fn();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    useIdeStore.getState().setBrowserDisplayMode("docked");
    useIdeStore.getState().setBrowserDrawerOpen(true);

    const { container, rerender } = render(
      <QueryClientProvider client={client}>
        <IdeWorkspaceView
          ideStatus={{
            available: true,
            running: true,
            mode: "pure",
            origin: "http://localhost:18444",
            port: 18444,
            active_project: "/host/alpha",
            active_account_id: "default",
          }}
          selectedProject="/host/alpha"
          sidebarCollapsed={false}
          settingsOpen={false}
          ready
          busy={false}
          networkMode="open"
          accounts={[]}
          browserTabs={[]}
          onOpenProject={vi.fn()}
          onManageAccounts={vi.fn()}
          onOpenSettings={vi.fn()}
          onBrowserAction={onBrowserAction}
          onOpenBrowserSettings={onOpenBrowserSettings}
          onNotify={onNotify}
          onFallbackClipboard={vi.fn()}
        />
      </QueryClientProvider>,
    );

    const addressInput = await screen.findByLabelText("抽屉浏览器地址栏");
    const form = addressInput.closest("form") as HTMLFormElement;

    // 1. Bare domain normalizes to https://claude.ai/
    fireEvent.change(addressInput, { target: { value: "claude.ai" } });
    fireEvent.submit(form);
    expect(onBrowserAction).toHaveBeenCalledWith("/browser/new", {
      url: "https://claude.ai/",
      incognito: false,
    });

    // 2. Search query normalizes to Google search URL
    onBrowserAction.mockClear();
    fireEvent.change(addressInput, { target: { value: "ladybox docs" } });
    fireEvent.submit(form);
    expect(onBrowserAction).toHaveBeenCalledWith("/browser/new", {
      url: "https://www.google.com/search?q=ladybox%20docs",
      incognito: false,
    });

    // 3. Internal settings scheme routes to browser settings (canonical ladybox:// & legacy cage://)
    onBrowserAction.mockClear();
    fireEvent.change(addressInput, { target: { value: "ladybox://settings#privacy" } });
    fireEvent.submit(form);
    expect(onOpenBrowserSettings).toHaveBeenCalledWith("privacy");
    expect(onBrowserAction).not.toHaveBeenCalled();

    fireEvent.change(addressInput, { target: { value: "cage://settings#appearance" } });
    fireEvent.submit(form);
    expect(onOpenBrowserSettings).toHaveBeenCalledWith("appearance");

    // 4. Disallowed scheme is blocked cleanly without calling /browser/new
    fireEvent.change(addressInput, { target: { value: "javascript:alert(1)" } });
    fireEvent.submit(form);
    expect(onNotify).toHaveBeenCalledWith("地址仅支持 http 或 https");
    expect(onBrowserAction).not.toHaveBeenCalled();

    // 5. VNC mode (nativeBrowser=false): offline overlay stops RemoteView stream AND loading bar works without nativeBrowser
    rerender(
      <QueryClientProvider client={client}>
        <IdeWorkspaceView
          ideStatus={{
            available: true,
            running: true,
            mode: "pure",
            origin: "http://localhost:18444",
            port: 18444,
            active_project: "/host/alpha",
            active_account_id: "default",
          }}
          selectedProject="/host/alpha"
          sidebarCollapsed={false}
          settingsOpen={false}
          ready
          busy={false}
          setupProxy
          networkMode="offline"
          accounts={[]}
          browserTabs={[
            {
              id: "tab-vnc",
              kind: "web",
              url: "https://example.com/",
              title: "Example",
              loading: true,
            },
          ]}
          activeBrowserTabId="tab-vnc"
          onOpenProject={vi.fn()}
          onManageAccounts={vi.fn()}
          onOpenSettings={vi.fn()}
          onBrowserAction={onBrowserAction}
          onOpenBrowserSettings={onOpenBrowserSettings}
          onNotify={onNotify}
          onFallbackClipboard={vi.fn()}
        />
      </QueryClientProvider>,
    );

    // Offline overlay active -> VNC RemoteView must receive visible=false to stop stream
    expect(screen.getByTestId("drawer-remote-view")).toHaveAttribute("data-visible", "false");
    // Loading bar renders in VNC mode when activeBrowserTab.loading is true
    expect(container.querySelector(".browser-loading-bar")).not.toBeNull();

    // 6. VNC zoom bounds align with native browser [0.5, 2.0] (50% - 200%)
    fireEvent.click(screen.getByRole("button", { name: "更多浏览器操作" }));
    const zoomOutBtn = screen.getByRole("button", { name: "缩小页面" });
    const zoomInBtn = screen.getByRole("button", { name: "放大页面" });
    for (let i = 0; i < 6; i++) fireEvent.click(zoomOutBtn);
    expect(screen.getByRole("button", { name: "重置缩放至 100%" })).toHaveTextContent("50%");
    expect(zoomOutBtn).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "重置缩放至 100%" }));
    for (let i = 0; i < 12; i++) fireEvent.click(zoomInBtn);
    expect(screen.getByRole("button", { name: "重置缩放至 100%" })).toHaveTextContent("200%");
    expect(zoomInBtn).toBeDisabled();
  });

  it("enforces progressive disclosure and borderless minimalism across IdeHeader, workspace canvas, and IdeSidebar", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    const { container } = render(
      <QueryClientProvider client={client}>
        <IdeWorkspaceView
          ideStatus={{
            available: true,
            running: true,
            mode: "pure",
            origin: "http://localhost:18444",
            port: 18444,
            active_project: "/host/alpha",
            active_account_id: "default",
          }}
          selectedProject="/host/alpha"
          sidebarCollapsed={false}
          settingsOpen={false}
          ready
          running
          busy={false}
          networkMode="closed"
          accountSignedIn={false}
          accountsLoaded
          accounts={[]}
          providersState={{
            active_mode: "subscription",
            active_provider_id: "",
            bridge_running: false,
            providers: [],
            presets: [],
          }}
          browserTabs={[]}
          onOpenProject={vi.fn()}
          onManageAccounts={vi.fn()}
          onManageProviders={vi.fn()}
          onOpenSafety={vi.fn()}
          onOpenSettings={vi.fn()}
          onNotify={vi.fn()}
          onFallbackClipboard={vi.fn()}
        />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText("Fix sidebar bug")).toBeInTheDocument();
    });

    // 1. IdeHeader keeps pure mode clean: NO flat 贴图 / 终端 / 切换 IDE buttons, only the single ⋯ trigger
    expect(screen.queryByRole("button", { name: "贴图" })).toBeNull();
    expect(screen.queryByRole("button", { name: "终端" })).toBeNull();
    expect(screen.queryByRole("button", { name: /切换 IDE/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /纯净对话/ })).toBeNull();

    const header = container.querySelector("header.ide-header") as HTMLElement;
    const headerRightButtons = header.lastElementChild?.querySelectorAll("button") ?? [];
    expect(headerRightButtons).toHaveLength(1);
    expect(headerRightButtons[0]).toHaveAttribute("aria-label", "工作区菜单");

    // Opening ⋯ menu exposes all grouped actions with shortcuts; switching to IDE reveals only lightweight ghost 纯净对话 button
    fireEvent.click(screen.getByRole("button", { name: "工作区菜单" }));
    expect(screen.getByRole("menuitem", { name: "附加图片或文件…" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "终端 ⌘J" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "查看 Git 改动" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "上下文接力…" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "重新连接当前视图" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "管理模型供应商…" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "管理 Claude 账号…" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "查看网络检查" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "切换完整 IDE ⌘⇧E" }));

    await waitFor(() => {
      const exitBtn = screen.getByRole("button", { name: /纯净对话/ });
      expect(exitBtn).toHaveAttribute("data-tone-variant", "ghost");
    });

    // 2. No 3rd-layer onboarding banner above workspace canvas
    expect(screen.queryByRole("region", { name: "首次使用引导" })).toBeNull();

    // 3. IdeSidebar enforces space over nested borders, hover-revealed project actions, quiet empty projects, and 2-row footer without duplicate LadyBox status card
    const sidebar = container.querySelector("aside.ide-sidebar") as HTMLElement;
    expect(sidebar.querySelector(".ide-sidebar-selected")).toBeNull();
    const sidebarKbds = Array.from(sidebar.querySelectorAll('[data-slot="kbd"]'));
    expect(sidebarKbds).toHaveLength(2);
    for (const kbd of sidebarKbds) {
      expect(kbd.className).toContain("!border-0");
      expect(kbd.className).toContain("!shadow-none");
    }
    expect(sidebar.querySelector(".tone-hover-card")).toBeNull();
    expect(sidebar.querySelector(".group\\/companion")).toBeNull();
    expect(screen.queryByRole("button", { name: "LadyBox 迷你伴侣" })).toBeNull();
    expect(screen.queryByRole("button", { name: "停止虚拟机" })).toBeNull();
    expect(screen.queryByRole("button", { name: "打开 LadyBox 状态与分享" })).toBeNull();

    const newConvBtn = screen.getByRole("button", { name: /^新建对话/ });
    expect(newConvBtn.className).toContain("border-0");
    expect(newConvBtn.className).toContain("shadow-none");

    // Project row header hides filter & refresh at rest via opacity-0 + group-hover/projects:opacity-100
    const filterBtn = screen.getByRole("button", { name: "筛选对话" });
    const refreshBtn = screen.getByRole("button", { name: "刷新对话列表" });
    expect(filterBtn.className).toContain("opacity-0");
    expect(filterBtn.className).toContain("group-hover/projects:opacity-100");
    expect(refreshBtn.className).toContain("opacity-0");
    expect(refreshBtn.className).toContain("group-hover/projects:opacity-100");

    // Inactive empty project beta does not spam "暂无历史对话", selecting beta reveals it
    expect(screen.queryByText("暂无历史对话")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "beta" }));
    await waitFor(() => {
      expect(screen.getByText("暂无历史对话")).toBeInTheDocument();
    });

    // Minimal 2-row footer: account/provider switcher + settings (⌘,)
    expect(screen.getByRole("button", { name: "默认账号（未登录）" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "设置" })).toHaveTextContent("⌘,");
  });
});
