import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAppQueryClient } from "./api/query-client";
import { ProjectDialog } from "./project-dialog";
import { ProjectRecovery } from "./project-recovery";
import { useOverlayStore } from "./stores";

const mockApi = vi.fn();
const mockNative = vi.fn();
let mockNativeAvailable = false;

vi.mock("./api", () => ({
  ApiError: class ApiError extends Error {},
  api: (...args: unknown[]) => mockApi(...args),
  apiClient: {
    POST: async (url: string, options?: { body?: unknown }) => ({
      data: await mockApi(url.replace(/^\/api/, ""), options?.body ?? {}),
      response: { ok: true, status: 200 },
    }),
  },
  unwrapApi: async <T,>(promise: Promise<{ data?: T }>) => (await promise).data as T,
  native: (...args: unknown[]) => mockNative(...args),
  nativeAvailable: () => mockNativeAvailable,
}));

describe("ProjectDialog", () => {
  afterEach(() => {
    mockApi.mockReset();
    mockNative.mockReset();
    mockNativeAvailable = false;
    useOverlayStore.getState().reset();
  });

  it("opens an existing selected project and handles removing a project", async () => {
    mockApi.mockImplementation(async (path: string) => {
      if (path === "/projects/open") return { workspace: "/projects/beta" };
      if (path === "/projects/remove") return { workspace: "/projects/alpha" };
      return {};
    });

    const onOpened = vi.fn();
    const onRemoved = vi.fn();
    const client = createAppQueryClient();

    render(
      <QueryClientProvider client={client}>
        <ProjectDialog
          status={{
            workspace: "/projects/alpha",
            ready: true,
            project_groups: [
              { workspace: "/projects/alpha", name: "Alpha", folders: ["/projects/alpha"] },
              { workspace: "/projects/beta", name: "Beta", folders: ["/projects/beta"] },
            ],
          }}
          onClose={vi.fn()}
          onOpened={onOpened}
          onRemoved={onRemoved}
        />
      </QueryClientProvider>,
    );

    const betaRadio = screen.getByRole("radio", { name: /Beta/ });
    fireEvent.click(betaRadio);
    expect(betaRadio).toBeChecked();

    fireEvent.click(screen.getByRole("button", { name: "从 LadyBox 移除此项目" }));
    expect(screen.getByRole("dialog", { name: "移除项目" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "确认移除项目" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "取消移除" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "取消" })).toBeNull();
    const confirmRemoveBtn = screen.getByRole("button", { name: "确认移除项目" });
    expect(confirmRemoveBtn.className).toContain("danger");
    fireEvent.click(confirmRemoveBtn);

    await waitFor(() => {
      expect(mockApi).toHaveBeenCalledWith("/projects/remove", { workspace: "/projects/beta" });
      expect(onRemoved).toHaveBeenCalledWith("/projects/beta", "/projects/alpha");
    });

    fireEvent.click(screen.getByRole("button", { name: "打开项目" }));
    await waitFor(() => {
      expect(mockApi).toHaveBeenCalledWith("/projects/open", {
        workspace: "/projects/alpha",
        add: false,
        activate: true,
      });
      expect(onOpened).toHaveBeenCalledWith("/projects/beta");
    });
  });

  it("creates a new project with folder additions and saves via /projects/save", async () => {
    mockApi.mockImplementation(async (path: string) => {
      if (path === "/projects/save") return { workspace: "/work/demo" };
      if (path === "/projects/open") return { workspace: "/work/demo" };
      return {};
    });

    const onOpened = vi.fn();
    const client = createAppQueryClient();

    render(
      <QueryClientProvider client={client}>
        <ProjectDialog
          status={{
            workspace: "",
            ready: true,
            project_groups: [],
          }}
          onClose={vi.fn()}
          onOpened={onOpened}
        />
      </QueryClientProvider>,
    );

    fireEvent.change(screen.getByLabelText("项目名称"), { target: { value: "演示项目" } });
    const pathInput = screen.getByLabelText("添加文件夹");
    fireEvent.change(pathInput, { target: { value: "/work/demo" } });
    expect(screen.getByRole("button", { name: "立即扫描" })).toBeInTheDocument();
    fireEvent.blur(pathInput);
    await waitFor(() => {
      expect(mockApi).toHaveBeenCalledWith("/projects/git-scan", { path: "/work/demo" });
    });
    fireEvent.click(screen.getByRole("button", { name: "添加" }));

    expect(screen.getByRole("list", { name: "已绑定文件夹" })).toHaveTextContent("/work/demo");
    expect(screen.getByRole("button", { name: "移除文件夹 demo" })).toBeInTheDocument();

    const nameInput = screen.getByLabelText("项目名称");
    const imeEnter = new KeyboardEvent("keydown", {
      key: "Enter",
      keyCode: 229,
      bubbles: true,
      cancelable: true,
    });
    nameInput.dispatchEvent(imeEnter);
    expect(imeEnter.defaultPrevented).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "创建项目" }));
    await waitFor(() => {
      expect(mockApi).toHaveBeenCalledWith("/projects/save", {
        workspace: "",
        name: "演示项目",
        folders: ["/work/demo"],
      });
      expect(onOpened).toHaveBeenCalledWith("/work/demo");
    });
  });

  it("shows direct start action regardless of proxy setup when environment is not ready", () => {
    const onConfigureProxy = vi.fn();
    const onStartEnvironment = vi.fn();
    const client = createAppQueryClient();

    const { rerender } = render(
      <QueryClientProvider client={client}>
        <ProjectDialog
          status={{ workspace: "", ready: false, vm_running: false, project_groups: [] }}
          setupProxy={true}
          onClose={vi.fn()}
          onOpened={vi.fn()}
          onConfigureProxy={onConfigureProxy}
          onStartEnvironment={onStartEnvironment}
        />
      </QueryClientProvider>,
    );

    expect(screen.getByText("环境未启动")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "去配置代理" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "立即启动环境" }));
    expect(onStartEnvironment).toHaveBeenCalledTimes(1);

    rerender(
      <QueryClientProvider client={client}>
        <ProjectDialog
          status={{ workspace: "", ready: false, vm_running: false, project_groups: [] }}
          setupProxy={false}
          onClose={vi.fn()}
          onOpened={vi.fn()}
          onConfigureProxy={onConfigureProxy}
          onStartEnvironment={onStartEnvironment}
        />
      </QueryClientProvider>,
    );

    expect(screen.getByText("环境未启动")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "立即启动环境" }));
    expect(onStartEnvironment).toHaveBeenCalledTimes(2);

    rerender(
      <QueryClientProvider client={client}>
        <ProjectDialog
          status={{
            workspace: "",
            ready: false,
            vm_running: false,
            job: { running: true, message: "启动中" },
            project_groups: [],
          }}
          setupProxy={false}
          onClose={vi.fn()}
          onOpened={vi.fn()}
          onConfigureProxy={onConfigureProxy}
          onStartEnvironment={onStartEnvironment}
        />
      </QueryClientProvider>,
    );

    expect(screen.getByText("环境启动中")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "立即启动环境" })).toBeNull();
  });

  it("hides back-to-projects button after removing the last project and only notifies pending_revoke for removed folders", async () => {
    mockApi.mockImplementation(async (path: string) => {
      if (path === "/projects/remove") {
        // Historical static mount pending_revoke from another folder should NOT trigger toast for hotplug removal.
        return { workspace: "", pending_revoke: ["/projects/unrelated-static"] };
      }
      return {};
    });

    const onRemoved = vi.fn();
    const client = createAppQueryClient();
    render(
      <QueryClientProvider client={client}>
        <ProjectDialog
          status={{
            workspace: "/projects/hotplug",
            ready: true,
            project_groups: [
              { workspace: "/projects/hotplug", name: "Hotplug", folders: ["/projects/hotplug"] },
            ],
          }}
          initialPath="/projects/hotplug"
          initialAction="remove"
          onClose={vi.fn()}
          onOpened={vi.fn()}
          onRemoved={onRemoved}
        />
      </QueryClientProvider>,
    );

    // initialAction="remove" opens confirmation directly
    expect(screen.getByRole("region", { name: "确认移除项目" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "确认移除项目" }));

    await waitFor(() => {
      expect(onRemoved).toHaveBeenCalledWith("/projects/hotplug", "");
    });
    expect(useOverlayStore.getState().toast).toBe("");
    // After removing the only project, switched to add mode without a broken "返回已有项目" button
    expect(screen.queryByRole("button", { name: "返回已有项目" })).toBeNull();
  });

  it("notifies pending_revoke when removed folder is included and supports initialAction=edit", async () => {
    mockApi.mockImplementation(async (path: string) => {
      if (path === "/projects/remove") {
        return { workspace: "", pending_revoke: ["/projects/static-app"] };
      }
      return {};
    });

    const client = createAppQueryClient();
    const { unmount } = render(
      <QueryClientProvider client={client}>
        <ProjectDialog
          status={{
            workspace: "/projects/static-app",
            ready: true,
            project_groups: [
              {
                workspace: "/projects/static-app",
                name: "StaticApp",
                folders: ["/projects/static-app"],
              },
            ],
          }}
          initialPath="/projects/static-app"
          initialAction="remove"
          onClose={vi.fn()}
          onOpened={vi.fn()}
        />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "确认移除项目" }));
    await waitFor(() => {
      expect(useOverlayStore.getState().toast).toContain("重启环境后将彻底释放目录共享权限");
    });
    unmount();

    render(
      <QueryClientProvider client={client}>
        <ProjectDialog
          status={{
            workspace: "/projects/static-app",
            ready: true,
            project_groups: [
              {
                workspace: "/projects/static-app",
                name: "StaticApp",
                folders: ["/projects/static-app"],
              },
            ],
          }}
          initialPath="/projects/static-app"
          initialAction="edit"
          onClose={vi.fn()}
          onOpened={vi.fn()}
        />
      </QueryClientProvider>,
    );

    expect(screen.getByRole("dialog", { name: "编辑项目" })).toBeInTheDocument();
    await waitFor(() => {
      expect(mockApi).toHaveBeenCalledWith("/projects/git-scan", { path: "/projects/static-app" });
    });
    expect(screen.getByLabelText("项目名称")).toHaveValue("StaticApp");
    // Direct edit mode hides redundant "返回已有项目" button
    expect(screen.queryByRole("button", { name: "返回已有项目" })).toBeNull();
  });

  it("opens create form directly with initialAction=create and invalidates safety.armor after Git override", async () => {
    mockApi.mockImplementation(async (path: string) => {
      if (path === "/projects/git-scan") {
        return {
          path: "/projects/new-repo",
          has_git_dir: true,
          leaks: [
            {
              kind: "git_email",
              key: "user.email",
              detail: "发现宿主机邮箱 real@company.com",
            },
          ],
        };
      }
      if (path === "/projects/git-override") {
        return { ok: true, name: "Developer", email: "developer@users.noreply.github.com" };
      }
      return {};
    });

    const client = createAppQueryClient();
    const invalidateSpy = vi.spyOn(client, "invalidateQueries");
    render(
      <QueryClientProvider client={client}>
        <ProjectDialog
          status={{
            workspace: "/projects/existing",
            ready: true,
            project_groups: [
              {
                workspace: "/projects/existing",
                name: "Existing",
                folders: ["/projects/existing"],
              },
            ],
          }}
          initialAction="create"
          onClose={vi.fn()}
          onOpened={vi.fn()}
        />
      </QueryClientProvider>,
    );

    // Jumps straight into create form even though existing projects exist
    expect(screen.getByRole("dialog", { name: "创建项目" })).toBeInTheDocument();
    // Replaces technical jargon "失焦"
    expect(screen.queryByText(/失焦/)).toBeNull();

    const folderInput = screen.getByPlaceholderText(/Projects\/my-project/);
    fireEvent.change(folderInput, { target: { value: "/projects/new-repo" } });
    fireEvent.blur(folderInput);

    const overrideBtn = await screen.findByRole("button", { name: "写入虚拟 Git 身份" });
    // Clearing Git name disables override button
    const gitNameInput = screen.getByLabelText("虚拟 Git 姓名");
    fireEvent.change(gitNameInput, { target: { value: "   " } });
    expect(overrideBtn).toBeDisabled();
    fireEvent.change(gitNameInput, { target: { value: "Developer" } });
    expect(overrideBtn).toBeEnabled();

    fireEvent.click(overrideBtn);
    await waitFor(() => {
      expect(mockApi).toHaveBeenCalledWith(
        "/projects/git-override",
        expect.objectContaining({ name: expect.any(String), email: expect.any(String) }),
      );
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["ladybox", "safety", "armor"] });
    });
  });

  it("prefills project name and triggers git-scan for Dock-dropped initialPath and summarizes >6 leaks", async () => {
    mockApi.mockImplementation(async (path: string) => {
      if (path === "/projects/git-scan") {
        return {
          path: "/Users/demo/dropped-app",
          has_git_dir: true,
          leaks: Array.from({ length: 8 }, (_, index) => ({
            kind: "git_secret",
            key: `secret_${index}`,
            detail: `发现第 ${index + 1} 项隐私字段`,
          })),
        };
      }
      return {};
    });

    const client = createAppQueryClient();
    render(
      <QueryClientProvider client={client}>
        <ProjectDialog
          status={{ workspace: "", ready: true, project_groups: [] }}
          initialPath="/Users/demo/dropped-app"
          initialAction="create"
          onClose={vi.fn()}
          onOpened={vi.fn()}
        />
      </QueryClientProvider>,
    );

    expect(screen.getByLabelText("项目名称")).toHaveValue("dropped-app");
    expect(screen.getByRole("list", { name: "已绑定文件夹" })).toHaveTextContent(
      "/Users/demo/dropped-app",
    );
    expect(await screen.findByText(/另有 2 项/)).toBeInTheDocument();
  });

  it("shows minimal local folder canvas in native mode and lets users pick via native chooser or toggle manual path input", async () => {
    mockNativeAvailable = true;
    mockNative.mockResolvedValueOnce("/Users/demo/native-app");
    mockApi.mockResolvedValue({});

    const client = createAppQueryClient();
    render(
      <QueryClientProvider client={client}>
        <ProjectDialog
          status={{ workspace: "", ready: true, project_groups: [] }}
          initialAction="create"
          onClose={vi.fn()}
          onOpened={vi.fn()}
        />
      </QueryClientProvider>,
    );

    // Native create mode hides manual path input by default and shows centered picker canvas
    expect(screen.queryByLabelText("添加文件夹")).toBeNull();
    const pickBtn = screen.getByRole("button", { name: /在此电脑上添加文件夹/ });
    fireEvent.click(pickBtn);

    await waitFor(() => {
      expect(mockNative).toHaveBeenCalledWith("chooseFolder");
      expect(screen.getByLabelText("项目名称")).toHaveValue("native-app");
      expect(screen.getByRole("list", { name: "已绑定文件夹" })).toHaveTextContent(
        "/Users/demo/native-app",
      );
    });

    expect(screen.getByRole("button", { name: "继续添加文件夹" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "手动输入路径" }));
    expect(screen.getByLabelText("添加文件夹")).toBeInTheDocument();
  });

  it("hides disabled radio list and add button when opened directly with initialAction=remove", () => {
    const client = createAppQueryClient();
    render(
      <QueryClientProvider client={client}>
        <ProjectDialog
          status={{
            workspace: "/projects/alpha",
            ready: true,
            project_groups: [
              { workspace: "/projects/alpha", name: "Alpha", folders: ["/projects/alpha"] },
              { workspace: "/projects/beta", name: "Beta", folders: ["/projects/beta"] },
            ],
          }}
          initialPath="/projects/alpha"
          initialAction="remove"
          onClose={vi.fn()}
          onOpened={vi.fn()}
        />
      </QueryClientProvider>,
    );

    expect(screen.getByRole("region", { name: "确认移除项目" })).toBeInTheDocument();
    expect(screen.getAllByText("Alpha").length).toBeGreaterThan(0);
    expect(screen.queryByText("Beta")).toBeNull();
    expect(screen.queryByRole("radio")).toBeNull();
    expect(screen.queryByRole("button", { name: /添加本机项目/ })).toBeNull();
  });

  it("routes project-directory recovery button directly to maintenance settings section", () => {
    const onSettings = vi.fn();
    render(
      <ProjectRecovery recovery="project-directory" onRetry={vi.fn()} onSettings={onSettings} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "查看诊断记录" }));
    expect(onSettings).toHaveBeenCalledWith("maintenance");
  });
});
