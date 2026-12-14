import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EnvironmentStorage,
  formatSnapshotMethod,
  formatSnapshotSize,
} from "./environment-storage";
import { MotionRoot } from "./motion";
import { ResourceSettings } from "./resources";

const mockApi = vi.fn();

vi.mock("./api", () => ({
  apiClient: {
    GET: async (url: string) => ({
      data: await mockApi("GET", url.replace(/^\/api/, "")),
      response: { ok: true, status: 200 },
    }),
    POST: async (
      url: string,
      options?: { params?: { path?: Record<string, string> }; body?: unknown },
    ) => {
      let resolved = url.replace(/^\/api/, "");
      for (const [k, v] of Object.entries(options?.params?.path ?? {})) {
        resolved = resolved.replace(`{${k}}`, v);
      }
      return {
        data: await mockApi("POST", resolved, options?.body),
        response: { ok: true, status: 200 },
      };
    },
    DELETE: async (url: string, options?: { params?: { path?: Record<string, string> } }) => {
      let resolved = url.replace(/^\/api/, "");
      for (const [k, v] of Object.entries(options?.params?.path ?? {})) {
        resolved = resolved.replace(`{${k}}`, v);
      }
      return {
        data: await mockApi("DELETE", resolved),
        response: { ok: true, status: 200 },
      };
    },
  },
  unwrapApi: async <T,>(promise: Promise<{ data?: T }>) => (await promise).data as T,
  native: vi.fn(async () => undefined),
  nativeAvailable: () => false,
}));

function makeClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
}

describe("EnvironmentStorage snapshots safety & restore lifecycle", () => {
  afterEach(() => {
    mockApi.mockReset();
  });

  it("requires confirmation before deleting a snapshot and tracks snapshot-restore job completion/errors", async () => {
    mockApi.mockImplementation(async (method: string, path: string) => {
      if (method === "GET" && path === "/environment/storage") {
        return { directory: "/Users/dev/.ladybox/state", has_environment: true };
      }
      if (method === "GET" && path === "/environment/snapshots") {
        return {
          supported: true,
          snapshots: [
            {
              id: "snap-1",
              label: "升级前备份",
              disk_name: "datadisk",
              method: "apfs-clone",
              size_bytes: 1024 * 1024 * 128,
              created_at: "2026-11-28T10:00:00Z",
            },
          ],
        };
      }
      if (method === "DELETE" && path === "/environment/snapshots/snap-1") {
        return { deleted: true, id: "snap-1" };
      }
      if (method === "POST" && path === "/environment/snapshots/snap-1/restore") {
        return { id: "job-restore-1" };
      }
      return {};
    });

    const onConfirm = vi
      .fn()
      .mockResolvedValueOnce(false) // Decline snapshot delete
      .mockResolvedValueOnce(true) // Confirm snapshot delete
      .mockResolvedValueOnce(true); // Confirm snapshot restore

    const client = makeClient();
    const { rerender } = render(
      <QueryClientProvider client={client}>
        <MotionRoot reducedMotion="always">
          <EnvironmentStorage
            status={{ job: { id: "job-prev", running: false } }}
            onConfirm={onConfirm}
          />
        </MotionRoot>
      </QueryClientProvider>,
    );

    const deleteBtn = await screen.findByRole("button", { name: "删除快照 升级前备份" });
    expect(deleteBtn.className).toContain("text-danger");
    expect(deleteBtn.className).not.toContain("text-ink");
    expect(screen.getByRole("heading", { name: "环境快照" })).toBeInTheDocument();

    fireEvent.click(deleteBtn);
    await waitFor(() =>
      expect(onConfirm).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "删除快照「升级前备份」？",
          confirm: "删除快照",
          danger: true,
        }),
      ),
    );
    expect(mockApi).not.toHaveBeenCalledWith("DELETE", "/environment/snapshots/snap-1");

    fireEvent.click(deleteBtn);
    await waitFor(() => {
      expect(mockApi).toHaveBeenCalledWith("DELETE", "/environment/snapshots/snap-1");
    });

    // Trigger snapshot restore -> backend runs job kind "snapshot-restore"
    fireEvent.click(screen.getByRole("button", { name: "回滚" }));
    await waitFor(() => {
      expect(mockApi).toHaveBeenCalledWith(
        "POST",
        "/environment/snapshots/snap-1/restore",
        undefined,
      );
    });

    // While snapshot-restore is still running, component must keep pending and NOT show premature error
    rerender(
      <QueryClientProvider client={client}>
        <MotionRoot reducedMotion="always">
          <EnvironmentStorage
            status={{
              job: {
                id: "job-restore-1",
                kind: "snapshot-restore",
                running: true,
                message: "正在通过写时复制（CoW）回滚 userdata 磁盘…",
              },
            }}
            onConfirm={onConfirm}
          />
        </MotionRoot>
      </QueryClientProvider>,
    );
    expect(screen.getByText("正在通过写时复制（CoW）回滚 userdata 磁盘…")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();

    // When snapshot-restore finishes with error, error must be surfaced (not swallowed)
    rerender(
      <QueryClientProvider client={client}>
        <MotionRoot reducedMotion="always">
          <EnvironmentStorage
            status={{
              job: {
                id: "job-restore-1",
                kind: "snapshot-restore",
                running: false,
                error: "克隆快照镜像失败：磁盘空间不足",
              },
            }}
            onConfirm={onConfirm}
          />
        </MotionRoot>
      </QueryClientProvider>,
    );
    expect(await screen.findByRole("alert")).toHaveTextContent("克隆快照镜像失败：磁盘空间不足");
  });

  it("shows 尚未创建 badge, explanation, and direct start action regardless of proxy setup", async () => {
    mockApi.mockImplementation(async (method: string, path: string) => {
      if (method === "GET" && path === "/environment/storage") {
        return { directory: "/Users/dev/.ladybox/state", has_environment: false };
      }
      if (method === "GET" && path === "/environment/snapshots") {
        return { supported: false, snapshots: [] };
      }
      return {};
    });

    const onConfigureProxy = vi.fn();
    const onStartEnvironment = vi.fn();
    const client = makeClient();

    const { rerender } = render(
      <QueryClientProvider client={client}>
        <MotionRoot reducedMotion="always">
          <EnvironmentStorage
            status={{ vm_running: false, job: { running: false } }}
            setupProxy={true}
            onConfigureProxy={onConfigureProxy}
            onStartEnvironment={onStartEnvironment}
            onConfirm={vi.fn(async () => true)}
          />
        </MotionRoot>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("尚未创建")).toBeInTheDocument();
    expect(screen.getByText("未创建隔离环境")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "去配置代理" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "立即启动环境" }));
    expect(onStartEnvironment).toHaveBeenCalledTimes(1);

    rerender(
      <QueryClientProvider client={client}>
        <MotionRoot reducedMotion="always">
          <EnvironmentStorage
            status={{ vm_running: false, job: { running: false } }}
            setupProxy={false}
            onConfigureProxy={onConfigureProxy}
            onStartEnvironment={onStartEnvironment}
            onConfirm={vi.fn(async () => true)}
          />
        </MotionRoot>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "立即启动环境" }));
    expect(onStartEnvironment).toHaveBeenCalledTimes(2);
  });

  it("formats snapshot methods in natural Chinese and adapts size display across KB/MB/GB and CoW", async () => {
    expect(formatSnapshotMethod("apfs-clonefile")).toBe("秒级写时复制");
    expect(formatSnapshotMethod("apfs-clone")).toBe("秒级写时复制");
    expect(formatSnapshotMethod("sparse-copy")).toBe("完整副本");
    expect(formatSnapshotMethod("copy")).toBe("完整副本");
    expect(formatSnapshotSize(0, "apfs-clonefile")).toBe("写时复制 · 几乎不占额外空间");
    expect(formatSnapshotSize(512 * 1024, "apfs-clonefile")).toBe(
      "写时复制 · 数据盘 512 KB（共享块，增量极小）",
    );
    expect(formatSnapshotSize(128 * 1024 ** 2, "apfs-clonefile")).toBe(
      "写时复制 · 数据盘 128.0 MB（共享块，增量极小）",
    );
    expect(formatSnapshotSize(3.5 * 1024 ** 3, "apfs-clonefile")).toBe(
      "写时复制 · 数据盘 3.5 GB（共享块，增量极小）",
    );
    expect(formatSnapshotSize(2.2 * 1024 ** 3, "sparse-copy")).toBe("实占 2.2 GB");

    mockApi.mockImplementation(async (method: string, path: string, body?: { label?: string }) => {
      if (method === "GET" && path === "/environment/storage") {
        return { directory: "/Users/dev/.ladybox/state", has_environment: true };
      }
      if (method === "GET" && path === "/environment/snapshots") {
        return {
          supported: true,
          snapshots: [
            {
              id: "snap-gb",
              label: "大盘备份",
              disk_name: "datadisk",
              method: "apfs-clonefile",
              size_bytes: Math.round(2.5 * 1024 ** 3),
              created_at: "2026-11-29T10:00:00Z",
            },
          ],
        };
      }
      if (method === "POST" && path === "/environment/snapshots") {
        return {
          id: "snap-new",
          label: body?.label || "新快照",
          disk_name: "datadisk",
          method: "apfs-clonefile",
          size_bytes: 64 * 1024 ** 2,
          created_at: "2026-11-29T11:00:00Z",
        };
      }
      return {};
    });

    render(
      <QueryClientProvider client={makeClient()}>
        <MotionRoot reducedMotion="always">
          <EnvironmentStorage
            status={{ vm_running: true, job: { running: false } }}
            onConfirm={vi.fn(async () => true)}
          />
        </MotionRoot>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByText(/写时复制 · 数据盘 2\.5 GB（共享块，增量极小）/),
    ).toBeInTheDocument();
    expect(screen.getByText("写时复制")).toBeInTheDocument();
    expect(screen.queryByText(/实占 2\.5 GB/)).toBeNull();
    fireEvent.change(screen.getByLabelText("快照备注名称"), { target: { value: "升级 CLI 前" } });
    fireEvent.click(screen.getByRole("button", { name: "创建快照" }));

    const notice = await screen.findByText("已创建快照「升级 CLI 前」（秒级写时复制）");
    expect(notice).toBeInTheDocument();
    expect(notice.textContent).not.toContain("apfs-clonefile");
  });

  it("displays disk quota specs, honest CoW non-summing summary, full-copy usage, and retains live telemetry during stale ticks", async () => {
    mockApi.mockImplementation(async (method: string, path: string) => {
      if (method === "GET" && path === "/environment/storage") {
        return {
          directory: "/Users/dev/.ladybox/state",
          has_environment: true,
          disk_used_bytes: Math.round(6.4 * 1024 ** 3),
          disk_total_bytes: 56 * 1024 ** 3,
          disk_available_bytes: Math.round(49.6 * 1024 ** 3),
        };
      }
      if (method === "GET" && path === "/environment/snapshots") {
        return {
          supported: true,
          disk_name: "userdata-demo",
          snapshots: [
            {
              id: "snap-a",
              label: "快照 A",
              disk_name: "userdata-demo",
              method: "apfs-clonefile",
              size_bytes: 1_419_509_760,
              created_at: "2026-11-29T10:00:00Z",
            },
            {
              id: "snap-b",
              label: "快照 B",
              disk_name: "userdata-demo",
              method: "apfs-clonefile",
              size_bytes: 1_419_509_760,
              created_at: "2026-11-29T11:00:00Z",
            },
          ],
        };
      }
      return {};
    });

    const { unmount } = render(
      <QueryClientProvider client={makeClient()}>
        <MotionRoot reducedMotion="always">
          <EnvironmentStorage
            status={{ vm_running: true, job: { running: false } }}
            onConfirm={vi.fn(async () => true)}
          />
        </MotionRoot>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("系统 24 GB · 数据盘 32 GB")).toBeInTheDocument();
    expect(screen.getByText("56 GB")).toBeInTheDocument();
    expect(screen.getByText("已用 6.4 GB / 56.0 GB")).toBeInTheDocument();
    expect(screen.getByText("可用 49.6 GB")).toBeInTheDocument();
    expect(screen.getByText("2 份")).toBeInTheDocument();
    expect(screen.getByText("写时复制")).toBeInTheDocument();
    expect(screen.queryByText(/实占/)).toBeNull();
    unmount();

    // Full-copy snapshots still report actual occupied disk size
    mockApi.mockImplementation(async (method: string, path: string) => {
      if (method === "GET" && path === "/environment/storage") {
        return { directory: "/Users/dev/.ladybox/state", has_environment: true };
      }
      if (method === "GET" && path === "/environment/snapshots") {
        return {
          supported: true,
          snapshots: [
            {
              id: "snap-full",
              label: "整盘备份",
              disk_name: "userdata-demo",
              method: "sparse-copy",
              size_bytes: 512 * 1024 ** 2,
              created_at: "2026-11-29T11:00:00Z",
            },
          ],
        };
      }
      return {};
    });

    const fullView = render(
      <QueryClientProvider client={makeClient()}>
        <MotionRoot reducedMotion="always">
          <EnvironmentStorage
            status={{ vm_running: true, job: { running: false } }}
            onConfirm={vi.fn(async () => true)}
          />
        </MotionRoot>
      </QueryClientProvider>,
    );
    expect(await fullView.findByText("512.0 MB")).toBeInTheDocument();
    fullView.unmount();

    // ResourceSettings retains last valid live load when observation ages >10s or transiently drops
    const nowIso = new Date().toISOString();
    const staleIso = new Date(Date.now() - 25_000).toISOString();
    let pollPhase = 0;
    mockApi.mockImplementation(async (method: string, path: string) => {
      if (method === "GET" && path === "/environment/resources") {
        return {
          runtime: "vz",
          running: true,
          automatic: true,
          memory_gib: 8,
          cpus: 4,
          min_memory_gib: 2,
          max_memory_gib: 24,
          min_cpus: 1,
          max_cpus: 7,
          recommended_memory_bytes: 8 * 1073741824,
          recommended_cpus: 4,
          configured_memory_bytes: 8 * 1073741824,
          configured_cpus: 4,
          observation:
            pollPhase === 0
              ? {
                  observed_at: nowIso,
                  cpu_percent: 18,
                  cpus: 4,
                  guest: {
                    total_bytes: Math.round(2.5 * 1073741824),
                    available_bytes: Math.round(1.4 * 1073741824),
                  },
                }
              : pollPhase === 1
                ? {
                    observed_at: staleIso,
                    cpu_percent: 18,
                    cpus: 4,
                    guest: {
                      total_bytes: Math.round(2.5 * 1073741824),
                      available_bytes: Math.round(1.4 * 1073741824),
                    },
                  }
                : undefined,
        };
      }
      return {};
    });

    const resClient = makeClient();
    const { rerender } = render(
      <QueryClientProvider client={resClient}>
        <MotionRoot reducedMotion="always">
          <ResourceSettings
            status={{ vm_running: true, job: { running: false } }}
            onConfirm={vi.fn(async () => true)}
          />
        </MotionRoot>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("已用 1.1 GB")).toBeInTheDocument();
    expect(screen.getByText("18%")).toBeInTheDocument();

    // Simulate observation timestamp aging beyond 10s (e.g., confirm dialog open)
    pollPhase = 1;
    await act(async () => {
      await resClient.invalidateQueries();
    });
    expect(screen.getByText("已用 1.1 GB")).toBeInTheDocument();
    expect(screen.getByText("18%")).toBeInTheDocument();
    expect(screen.queryByText("采样中…")).toBeNull();

    // Simulate transient empty observation payload while VM is still running
    pollPhase = 2;
    await act(async () => {
      await resClient.invalidateQueries();
    });
    expect(screen.getByText("已用 1.1 GB")).toBeInTheDocument();
    expect(screen.getByText("18%")).toBeInTheDocument();
    expect(screen.queryByText("采样中…")).toBeNull();

    // Stopping the VM clears retained observation cleanly
    rerender(
      <QueryClientProvider client={resClient}>
        <MotionRoot reducedMotion="always">
          <ResourceSettings
            status={{ vm_running: false, job: { running: false } }}
            onConfirm={vi.fn(async () => true)}
          />
        </MotionRoot>
      </QueryClientProvider>,
    );
  });

  it("surfaces snapshot query failures with retry action instead of showing 未启用", async () => {
    let failSnapshots = true;
    mockApi.mockImplementation(async (method: string, path: string) => {
      if (method === "GET" && path === "/environment/storage") {
        return { directory: "/Users/dev/.ladybox/state", has_environment: true };
      }
      if (method === "GET" && path === "/environment/snapshots") {
        if (failSnapshots) {
          throw new Error("读取环境快照失败：磁盘索引暂时不可用");
        }
        return {
          supported: true,
          snapshots: [
            {
              id: "snap-recovered",
              label: "恢复后快照",
              disk_name: "datadisk",
              method: "apfs-clonefile",
              size_bytes: 128 * 1024 ** 2,
              created_at: "2026-12-14T10:00:00Z",
            },
          ],
        };
      }
      return {};
    });

    render(
      <QueryClientProvider client={makeClient()}>
        <MotionRoot reducedMotion="always">
          <EnvironmentStorage
            status={{ vm_running: true, job: { running: false } }}
            onConfirm={vi.fn(async () => true)}
          />
        </MotionRoot>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("加载失败")).toBeInTheDocument();
    expect(screen.queryByText("未启用")).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent("读取环境快照失败：磁盘索引暂时不可用");

    failSnapshots = false;
    fireEvent.click(screen.getByRole("button", { name: "重试" }));

    expect(await screen.findByText("恢复后快照")).toBeInTheDocument();
    expect(screen.queryByText("加载失败")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
