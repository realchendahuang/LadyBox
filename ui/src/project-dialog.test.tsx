import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAppQueryClient } from "./api/query-client";
import { ProjectDialog } from "./project-dialog";

const mockApi = vi.fn();
const mockNative = vi.fn();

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
  nativeAvailable: () => false,
}));

describe("ProjectDialog", () => {
  afterEach(() => {
    mockApi.mockReset();
    mockNative.mockReset();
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

    fireEvent.click(screen.getByRole("button", { name: "从 Lady Box 移除此项目" }));
    expect(screen.getByRole("region", { name: "确认移除项目" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "确认移除项目" }));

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
    fireEvent.change(screen.getByLabelText("添加文件夹"), { target: { value: "/work/demo" } });
    fireEvent.click(screen.getByRole("button", { name: "添加" }));

    expect(screen.getByRole("list", { name: "已绑定文件夹" })).toHaveTextContent("/work/demo");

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
});
