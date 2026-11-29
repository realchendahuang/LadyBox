import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EnvironmentStorage } from "./environment-storage";
import { MotionRoot } from "./motion";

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
    fireEvent.click(deleteBtn);
    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1));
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
});
