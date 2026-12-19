import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { forwardRef, useImperativeHandle } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useWorkbenchStore } from "../../stores";
import { useIdeStore } from "../../stores/ide";
import type { WorkbenchRemoteHandle } from "../../types/workbench";
import { type IdeWorkspaceRegisteredActions, IdeWorkspaceView } from "./IdeWorkspaceView";
import { summarizeAccountQuota } from "./useIdeWorkspace";

const mockGet = vi.fn<(url: string) => Promise<unknown>>();
const mockPost = vi.fn<(url: string, body?: unknown) => Promise<unknown>>();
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

describe("7-Feature Claude Interaction Upgrades", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    useIdeStore.getState().reset();
    useWorkbenchStore.getState().reset();
  });

  it("computes 5h/7d remaining quota and warning (>=80% used) / danger (>=95% used) thresholds", () => {
    const now = 2_000_000_000;
    const healthy = summarizeAccountQuota(
      {
        id: "a1",
        email: "a@example.com",
        status: "ready",
        enabled: true,
        quota: { five_hour: { used_percentage: 22, resets_at: now + 3600 } },
      },
      now,
    );
    expect(healthy.fiveHourRemain).toBe(78);
    expect(healthy.severity).toBe("normal");

    const warn = summarizeAccountQuota(
      {
        id: "a2",
        email: "b@example.com",
        status: "ready",
        enabled: true,
        quota: { five_hour: { used_percentage: 82, resets_at: now + 3600 } },
      },
      now,
    );
    expect(warn.fiveHourRemain).toBe(18);
    expect(warn.severity).toBe("warning");

    const danger = summarizeAccountQuota(
      {
        id: "a3",
        email: "c@example.com",
        status: "ready",
        enabled: true,
        quota: {
          five_hour: { used_percentage: 96, resets_at: now + 3600 },
          seven_day: { used_percentage: 40, resets_at: now + 86400 },
        },
      },
      now,
    );
    expect(danger.fiveHourRemain).toBe(4);
    expect(danger.sevenDayRemain).toBe(60);
    expect(danger.severity).toBe("danger");
  });

  it("renders activity badges, IME-safe session filter, expand-all (>6), and pin/rename/delete via /api/ide/sessions/manage", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const sessions = [
      {
        id: "s-perm",
        title: "Approve migration",
        updated_at: nowSec - 10,
        activity: "waiting_permission" as const,
        pinned: true,
      },
      {
        id: "s-run",
        title: "Refactor router",
        updated_at: nowSec - 20,
        activity: "running" as const,
        active: true,
      },
      {
        id: "s-done",
        title: "Write unit tests",
        updated_at: nowSec - 90,
        activity: "completed" as const,
      },
      { id: "s-4", title: "Session Four", updated_at: nowSec - 120 },
      { id: "s-5", title: "Session Five", updated_at: nowSec - 180 },
      { id: "s-6", title: "Session Six", updated_at: nowSec - 240 },
      { id: "s-7", title: "Deep Seventh Session", updated_at: nowSec - 300 },
    ];

    mockGet.mockImplementation(async (url: string) => {
      if (url === "/api/ide/projects/sessions") {
        return {
          active_project: "/host/alpha",
          projects: [
            {
              workspace: "/host/alpha",
              name: "alpha",
              guest_folder: "/workspace/alpha",
              sessions,
            },
          ],
        };
      }
      return {};
    });

    mockPost.mockImplementation(async (url: string, body?: unknown) => {
      if (url === "/api/ide/ticket") {
        return {
          url: "http://localhost:18444/?ticket=tok-1&folder=%2Fhost%2Falpha",
          origin: "http://localhost:18444",
          port: 18444,
          project: "/host/alpha",
          guest_folder: "/workspace/alpha",
          mode: "pure",
          expires_at: "2026-12-06T12:05:00Z",
        };
      }
      if (url === "/api/ide/sessions/manage") {
        const req = body as { session_id: string; action: string; title?: string };
        return { ok: true, session_id: req.session_id, title: req.title };
      }
      return { ok: true };
    });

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
          browserTabs={[]}
          onOpenProject={vi.fn()}
          onManageAccounts={vi.fn()}
          onOpenSettings={vi.fn()}
          onNotify={vi.fn()}
          onFallbackClipboard={vi.fn()}
        />
      </QueryClientProvider>,
    );

    // 1. Activity indicators: waiting_permission ("待确认"), running, completed ("已完成"), and pinned icon
    expect(await screen.findByText("待确认")).toBeInTheDocument();
    expect(screen.getByLabelText("已置顶")).toBeInTheDocument();
    expect(screen.getByRole("status", { name: "运行中" })).toBeInTheDocument();
    expect(screen.getByRole("status", { name: "已完成" })).toBeInTheDocument();

    // Gate running spinner animation off when windowVisible becomes false,
    // or when occluded by Settings or Status (managementPage); duplicate sidebar companion card is removed
    expect(screen.queryByRole("button", { name: "LadyBox 迷你伴侣" })).toBeNull();
    const expectRunningAnimated = (active: boolean) => {
      const status = screen.getByRole("status", { name: "运行中" });
      expect(status).toHaveAttribute("data-pulse", active ? "true" : "false");
      const spinner = status.querySelector("[data-slot='spinner']");
      expect(spinner).not.toBeNull();
      if (active) {
        expect(spinner?.getAttribute("class") ?? "").toContain("tone-spinner");
      } else {
        expect(spinner?.getAttribute("class") ?? "").not.toContain("tone-spinner");
      }
    };
    expectRunningAnimated(true);

    act(() => {
      useWorkbenchStore.getState().setWindowVisible(false);
    });
    expectRunningAnimated(false);
    act(() => {
      useWorkbenchStore.getState().setWindowVisible(true);
    });
    expectRunningAnimated(true);

    act(() => {
      useWorkbenchStore.getState().openSettings("network");
    });
    expectRunningAnimated(false);
    act(() => {
      useWorkbenchStore.getState().closeSettings();
    });
    expectRunningAnimated(true);

    act(() => {
      useWorkbenchStore.getState().setManagementPage("box-status");
    });
    expectRunningAnimated(false);
    act(() => {
      useWorkbenchStore.getState().setManagementPage("");
    });
    expectRunningAnimated(true);

    // 2. Expand all (> 6 sessions)
    expect(screen.queryByText("Deep Seventh Session")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "查看全部（7）" }));
    expect(screen.getByText("Deep Seventh Session")).toBeInTheDocument();

    // 3. Inline session filter (with IME Escape guard)
    fireEvent.click(screen.getByRole("button", { name: "筛选对话" }));
    const filterInput = screen.getByRole("textbox", { name: "搜索项目或对话" });
    fireEvent.change(filterInput, { target: { value: "Refactor" } });
    expect(screen.getByText("Refactor router")).toBeInTheDocument();
    expect(screen.queryByText("Write unit tests")).toBeNull();

    // IME composing Escape does NOT clear filter; non-composing Escape closes filter
    fireEvent.keyDown(filterInput, { key: "Escape", isComposing: true, keyCode: 229 });
    expect(screen.getByRole("textbox", { name: "搜索项目或对话" })).toBeInTheDocument();
    fireEvent.keyDown(filterInput, { key: "Escape" });
    expect(screen.queryByRole("textbox", { name: "搜索项目或对话" })).toBeNull();

    // 4. Session hover "⋯" menu -> unpin, IME-safe inline rename, and delete
    const sessionMenuButtons = screen.getAllByRole("button", { name: "对话更多操作" });
    fireEvent.click(sessionMenuButtons[0] as HTMLElement);
    fireEvent.click(screen.getByRole("menuitem", { name: "取消置顶" }));
    await waitFor(() => {
      expect(mockPost).toHaveBeenCalledWith("/api/ide/sessions/manage", {
        project: "/host/alpha",
        session_id: "s-perm",
        action: "unpin",
      });
    });

    fireEvent.click(screen.getAllByRole("button", { name: "对话更多操作" })[1] as HTMLElement);
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名" }));
    const renameInput = screen.getByRole("textbox", { name: "重命名对话标题" });
    fireEvent.change(renameInput, { target: { value: "全新路由重构" } });
    fireEvent.submit(renameInput.closest("form") as HTMLFormElement);
    await waitFor(() => {
      expect(mockPost).toHaveBeenCalledWith("/api/ide/sessions/manage", {
        project: "/host/alpha",
        session_id: "s-run",
        action: "rename",
        title: "全新路由重构",
      });
    });

    fireEvent.click(screen.getAllByRole("button", { name: "对话更多操作" })[2] as HTMLElement);
    fireEvent.click(screen.getByRole("menuitem", { name: "删除对话" }));
    await waitFor(() => {
      expect(mockPost).toHaveBeenCalledWith("/api/ide/sessions/manage", {
        project: "/host/alpha",
        session_id: "s-done",
        action: "delete",
      });
    });
  });

  it("renders IdeHeader quota pill + 1-click account switch, Git diff drawer & revert, drop attachments, browser capture, and context handoff", async () => {
    const onAtomicSwitchAccount = vi.fn(async () => undefined);
    const onNotify = vi.fn();
    let registeredActions: IdeWorkspaceRegisteredActions | null = null;
    const nowSec = Math.floor(Date.now() / 1000);

    mockGet.mockImplementation(async (url: string) => {
      if (url === "/api/ide/projects/sessions") {
        return {
          active_project: "/host/alpha",
          projects: [
            {
              workspace: "/host/alpha",
              name: "alpha",
              guest_folder: "/workspace/alpha",
              sessions: [{ id: "sess-1", title: "Main Task", updated_at: nowSec - 30 }],
            },
          ],
        };
      }
      if (url.startsWith("/api/ide/diff")) {
        return {
          project: "/host/alpha",
          branch: "feat/claude-ux",
          dirty_count: 2,
          insertions: 42,
          deletions: 11,
          is_git_repo: true,
          files: [
            {
              path: "src/app.ts",
              status: "M",
              insertions: 40,
              deletions: 10,
              diff: "@@ -1,2 +1,3 @@\n-const oldVal = 1;\n+const newVal = 2;\n+export default newVal;",
            },
            {
              path: "src/new.ts",
              status: "??",
              insertions: 2,
              deletions: 1,
              diff: "@@ -0,0 +1,2 @@\n+export const ok = true;",
            },
          ],
        };
      }
      return {};
    });

    mockPost.mockImplementation(async (url: string, body?: unknown) => {
      if (url === "/api/ide/ticket") {
        return {
          url: "http://localhost:18444/?ticket=tok-ux&folder=%2Fhost%2Falpha",
          origin: "http://localhost:18444",
          port: 18444,
          project: "/host/alpha",
          guest_folder: "/workspace/alpha",
          mode: "pure",
          expires_at: "2026-12-06T12:05:00Z",
        };
      }
      if (url === "/api/ide/attachments") {
        const req = body as { name: string };
        return {
          ok: true,
          host_path: `/host/alpha/.ladybox-tmp/1700-${req.name}`,
          guest_path: `/workspace/alpha/.ladybox-tmp/1700-${req.name}`,
          relative_path: `.ladybox-tmp/1700-${req.name}`,
          size_bytes: 128,
        };
      }
      if (url === "/api/browser/capture-feedback") {
        return {
          ok: true,
          url: "http://localhost:5173/",
          title: "Preview App",
          guest_image_path: "/workspace/alpha/.ladybox-tmp/browser-1.png",
          relative_image_path: ".ladybox-tmp/browser-1.png",
          console_errors: [
            { level: "error", message: "TypeError: x is undefined" },
            { level: "error", message: "Failed to fetch /api/items" },
          ],
          prompt_snippet: "@.ladybox-tmp/browser-1.png 页面 http://localhost:5173/ 存在 2 条报错",
        };
      }
      if (url === "/api/ide/diff/revert") {
        const req = body as { path: string };
        return { ok: true, path: req.path };
      }
      if (url === "/api/ide/handoff") {
        return {
          ok: true,
          project_name: "alpha",
          branch: "feat/claude-ux",
          session_title: "Main Task",
          changed_files: ["src/app.ts"],
          summary: "## 上下文接力\n- 当前分支：feat/claude-ux\n- 待续任务：完成单测校验",
        };
      }
      return { ok: true };
    });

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
            active_account_id: "acct-a",
          }}
          selectedProject="/host/alpha"
          sidebarCollapsed={false}
          settingsOpen={false}
          ready
          running
          busy={false}
          accounts={[
            {
              id: "acct-a",
              email: "a@example.com",
              label: "主力订阅",
              source: "managed",
              status: "ready",
              enabled: true,
              bound_exit_node: "node-jp",
              quota: {
                five_hour: { used_percentage: 85, resets_at: nowSec + 3600 },
                seven_day: { used_percentage: 30, resets_at: nowSec + 86400 },
              },
            },
            {
              id: "acct-b",
              email: "b@example.com",
              label: "备用满血号",
              source: "managed",
              status: "ready",
              enabled: true,
              bound_exit_node: "node-us",
              quota: {
                five_hour: { used_percentage: 10, resets_at: nowSec + 3600 },
                seven_day: { used_percentage: 12, resets_at: nowSec + 86400 },
              },
            },
          ]}
          exitNodes={[
            { id: "node-jp", name: "东京原生" },
            { id: "node-us", name: "硅谷原生" },
          ]}
          onAtomicSwitchAccount={onAtomicSwitchAccount}
          browserTabs={[
            { id: "tab-dev", kind: "web", url: "http://localhost:5173/", title: "App" },
          ]}
          activeBrowserTabId="tab-dev"
          onOpenProject={vi.fn()}
          onManageAccounts={vi.fn()}
          onOpenSettings={vi.fn()}
          onNotify={onNotify}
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

    // 1. IdeHeader persistent quota pill shows 5h remaining (15% with warning amber since 85% >= 80%) & 1-click switch
    const headerAccountBtn = await screen.findByRole("button", {
      name: /当前 Claude 账号 主力订阅 · 5h 15%/,
    });
    fireEvent.click(headerAccountBtn);
    expect(screen.getByText("东京原生")).toBeInTheDocument();
    expect(screen.getByText("硅谷原生")).toBeInTheDocument();
    expect(screen.getByText("5h 90%")).toBeInTheDocument();
    expect(screen.getByText("7d 88%")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("menuitem", { name: /备用满血号/ }));
    await waitFor(() => {
      expect(onAtomicSwitchAccount).toHaveBeenCalledWith("acct-b");
    });

    // 2. Git diff badge in IdeHeader -> opens IdeDiffDrawer -> inline confirm single-file revert
    expect(screen.queryByRole("button", { name: "贴图" })).toBeNull();
    const diffBtn = await screen.findByRole("button", {
      name: "查看 Git 改动：2 文件 +42 -11",
    });
    fireEvent.click(diffBtn);
    const diffDrawer = await screen.findByLabelText("Git 改动抽屉");
    expect(diffDrawer).toBeInTheDocument();
    expect(diffDrawer).toHaveTextContent("+const newVal = 2;");

    const revertBtn = screen.getByRole("button", { name: "放弃改动 src/app.ts" });
    expect(revertBtn).toHaveAttribute("data-tone-variant", "ghost");
    expect(revertBtn.className).toContain("opacity-0");
    fireEvent.click(revertBtn);
    fireEvent.click(screen.getByRole("button", { name: "确认放弃" }));
    await waitFor(() => {
      expect(mockPost).toHaveBeenCalledWith("/api/ide/diff/revert", {
        project: "/host/alpha",
        path: "src/app.ts",
      });
      expect(onNotify).toHaveBeenCalledWith("已还原 src/app.ts");
    });

    // 2b. Attaching via ⋯ workspace menu triggers hidden file input picker
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    const fileInputClickSpy = vi.spyOn(fileInput, "click");
    fireEvent.click(screen.getByRole("button", { name: "工作区菜单" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "附加图片或文件…" }));
    await waitFor(() => {
      expect(fileInputClickSpy).toHaveBeenCalledTimes(1);
    });
    fileInputClickSpy.mockRestore();

    // 3. Drag-enter & drop file over workspace -> uploads to /api/ide/attachments & falls back to clipboard when iframe doesn't ack
    const mainFrame = container.querySelector(".ide-main-frame") as HTMLElement;
    fireEvent.dragEnter(mainFrame, {
      dataTransfer: { types: ["Files"] },
    });
    const dropRegion = await screen.findByRole("region", { name: "拖放附件区域" });
    expect(screen.getByText("松开以附加到当前项目")).toBeInTheDocument();

    const file = new File(["hello-image"], "mockup.png", { type: "image/png" });
    fireEvent.drop(dropRegion, {
      dataTransfer: { files: [file] },
    });

    await waitFor(
      () => {
        expect(mockPost).toHaveBeenCalledWith(
          "/api/ide/attachments",
          expect.objectContaining({
            project: "/host/alpha",
            name: "mockup.png",
            mime_type: "image/png",
          }),
        );
        expect(mockWriteClipboard).toHaveBeenCalledWith("@.ladybox-tmp/1700-mockup.png");
        expect(onNotify).toHaveBeenCalledWith("已附文件 · 路径已复制");
      },
      { timeout: 2000 },
    );

    // 4. Browser drawer "发给 Claude" capture button + iframe insertPrompt ack path
    const iframe = container.querySelector("iframe") as HTMLIFrameElement;
    const postMessageSpy = vi.fn((msg: { type?: string; requestId?: string }) => {
      if (msg?.type === "ladybox:insertPrompt" && msg.requestId) {
        window.dispatchEvent(
          new MessageEvent("message", {
            origin: "http://localhost:18444",
            data: { type: "ladybox:insertPromptResult", requestId: msg.requestId, ok: true },
          }),
        );
      }
    });
    Object.defineProperty(iframe, "contentWindow", {
      value: { postMessage: postMessageSpy },
      configurable: true,
    });

    act(() => {
      useIdeStore.getState().setBrowserDrawerOpen(true);
    });
    expect(screen.queryByRole("button", { name: "发给 Claude" })).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "更多浏览器操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "发给 Claude" }));
    await waitFor(() => {
      expect(mockPost).toHaveBeenCalledWith("/api/browser/capture-feedback", {
        project: "/host/alpha",
        tab_id: "tab-dev",
      });
      expect(postMessageSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "ladybox:insertPrompt",
          text: expect.stringContaining("@.ladybox-tmp/browser-1.png"),
        }),
        "http://localhost:18444",
      );
      expect(onNotify).toHaveBeenCalledWith("已捕获页面 · 2 条报错");
    });

    // 5. Context Handoff via registered action (`openHandoff` for GlobalCommandPalette)
    expect(registeredActions).not.toBeNull();
    act(() => {
      registeredActions?.openHandoff();
    });
    expect(await screen.findByRole("dialog", { name: "上下文接力" })).toBeInTheDocument();
    const summaryBox = (await screen.findByLabelText("上下文接力摘要")) as HTMLTextAreaElement;
    await waitFor(() => {
      expect(summaryBox.value).toContain("feat/claude-ux");
    });

    fireEvent.click(screen.getByRole("button", { name: "注入当前对话" }));
    await waitFor(() => {
      expect(onNotify).toHaveBeenCalledWith("已注入上下文接力");
    });
  });

  it("keeps handoff open on switch failure, surfaces diff errors in IdeDiffDrawer, guards Escape/cage-close-modal, and cleans up actions & stale handoffs", async () => {
    let diffShouldFail = true;
    let resolveFirstHandoff!: (res: unknown) => void;
    let handoffCallCount = 0;

    mockGet.mockImplementation(async (url: string) => {
      if (url === "/api/ide/projects/sessions") {
        return {
          active_project: "/host/alpha",
          projects: [
            {
              workspace: "/host/alpha",
              name: "alpha",
              guest_folder: "/workspace/alpha",
              running: true,
              session_count: 1,
              sessions: [
                {
                  id: "sess-1",
                  title: "当前对话",
                  updated_at: "2026-12-06T10:00:00Z",
                  active: true,
                  running: false,
                  activity: "idle",
                },
              ],
            },
            {
              workspace: "/host/beta",
              name: "beta",
              guest_folder: "/workspace/beta",
              running: false,
              session_count: 0,
              sessions: [],
            },
          ],
        };
      }
      if (url.startsWith("/api/ide/diff")) {
        if (diffShouldFail) {
          throw new Error("guestd RPC 不可用");
        }
        return {
          project: "/host/alpha",
          branch: "main",
          dirty_count: 1,
          insertions: 3,
          deletions: 1,
          is_git_repo: true,
          files: [{ path: "README.md", status: "M", insertions: 3, deletions: 1, diff: "+ok" }],
        };
      }
      return {};
    });

    mockPost.mockImplementation(async (url: string) => {
      if (url === "/api/ide/ticket") {
        return {
          url: "http://localhost:18444/?ticket=tok-err",
          origin: "http://localhost:18444",
          port: 18444,
          project: "/host/alpha",
          guest_folder: "/workspace/alpha",
          mode: "pure",
          expires_at: "2026-12-06T12:00:00Z",
        };
      }
      if (url === "/api/ide/handoff") {
        handoffCallCount += 1;
        if (handoffCallCount === 1) {
          return new Promise((resolve) => {
            resolveFirstHandoff = resolve;
          });
        }
        return {
          project: "/host/alpha",
          project_name: "alpha",
          branch: "main",
          changed_files: [],
          summary: "最新接力摘要内容",
        };
      }
      return { ok: true };
    });

    const onAtomicSwitchAccount = vi.fn().mockRejectedValueOnce(new Error("目标账号未登录"));
    const onNotify = vi.fn();
    let registeredActions: IdeWorkspaceRegisteredActions | null = null;
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    const renderView = (selectedProject: string) => (
      <QueryClientProvider client={client}>
        <IdeWorkspaceView
          ideStatus={{
            available: true,
            running: true,
            mode: "pure",
            origin: "http://localhost:18444",
            port: 18444,
            active_project: selectedProject,
            active_account_id: "acct-a",
          }}
          selectedProject={selectedProject}
          sidebarCollapsed={false}
          settingsOpen={false}
          ready
          busy={false}
          accounts={[
            {
              id: "acct-a",
              email: "a@example.com",
              label: "主力账号",
              enabled: true,
              status: "ready",
              source: "isolated",
            },
            {
              id: "acct-b",
              email: "b@example.com",
              label: "备用账号",
              enabled: true,
              status: "ready",
              source: "isolated",
            },
          ]}
          onAtomicSwitchAccount={onAtomicSwitchAccount}
          browserTabs={[]}
          onOpenProject={vi.fn()}
          onManageAccounts={vi.fn()}
          onOpenSettings={vi.fn()}
          onNotify={onNotify}
          onFallbackClipboard={vi.fn()}
          onRegisterActions={(actions) => {
            registeredActions = actions;
          }}
        />
      </QueryClientProvider>
    );

    const { rerender, unmount } = render(renderView("/host/alpha"));
    await waitFor(() => {
      expect(registeredActions).not.toBeNull();
    });

    // 1. IdeDiffDrawer surfaces /api/ide/diff errors instead of claiming no changes, and recovers on retry
    act(() => {
      registeredActions?.toggleDiffDrawer();
    });
    const diffDrawer = await screen.findByLabelText("Git 改动抽屉");
    const alertBanner = await screen.findByRole("alert");
    expect(alertBanner).toHaveTextContent("guestd RPC 不可用");
    expect(screen.queryByText("工作区无未提交改动")).toBeNull();

    diffShouldFail = false;
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByText("README.md")).toBeInTheDocument();

    // 2. Open handoff (call #1 slow), trigger refresh (call #2 fast) -> stale #1 must NOT overwrite #2
    act(() => {
      registeredActions?.openHandoff();
    });
    const handoffDialog = await screen.findByRole("dialog", { name: "上下文接力" });
    expect(handoffDialog).toBeInTheDocument();
    // Refresh while #1 is in-flight -> call #2 resolves immediately
    act(() => {
      registeredActions?.openHandoff();
    });
    const summaryArea = (await screen.findByLabelText("上下文接力摘要")) as HTMLTextAreaElement;
    expect(summaryArea.value).toBe("最新接力摘要内容");
    // Resolving slow #1 afterwards must be ignored
    await act(async () => {
      resolveFirstHandoff({
        project: "/host/alpha",
        project_name: "alpha",
        branch: "stale",
        changed_files: [],
        summary: "陈旧接力摘要",
      });
      await Promise.resolve();
    });
    expect(summaryArea.value).toBe("最新接力摘要内容");

    // 3. Pressing Escape while IdeHandoffPopover is open closes ONLY the popover, NOT IdeDiffDrawer underneath
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "上下文接力" })).toBeNull();
    expect(diffDrawer).toBeInTheDocument();

    // 4. Switch failure in "切换并接力" keeps dialog open and never fires success toast or clipboard inject
    act(() => {
      registeredActions?.openHandoff();
    });
    await screen.findByLabelText("上下文接力摘要");
    onNotify.mockClear();
    mockWriteClipboard.mockClear();

    fireEvent.click(screen.getByRole("button", { name: /备用账号/ }));
    await waitFor(() => {
      expect(onAtomicSwitchAccount).toHaveBeenCalledWith("acct-b");
      expect(onNotify).toHaveBeenCalledWith("目标账号未登录");
    });
    expect(screen.getByRole("dialog", { name: "上下文接力" })).toBeInTheDocument();
    expect(onNotify).not.toHaveBeenCalledWith(expect.stringContaining("已切换来源"));
    expect(mockWriteClipboard).not.toHaveBeenCalled();

    // 5. IdeHandoffPopover closes on cage-close-modal (Cmd+W)
    act(() => {
      document.dispatchEvent(new Event("cage-close-modal"));
    });
    expect(screen.queryByRole("dialog", { name: "上下文接力" })).toBeNull();

    // 6. Switching project clears stale handoffData & unmounting clears registeredActions
    rerender(renderView("/host/beta"));
    await act(async () => {
      await Promise.resolve();
    });
    unmount();
    expect(registeredActions).toBeNull();
  });
});
