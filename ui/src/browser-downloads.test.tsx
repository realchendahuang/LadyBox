import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAppQueryClient, queryKeys } from "./api/query-client";
import { BrowserDownloads, type DownloadItem, useDownloadNotifications } from "./browser-downloads";
import { useWorkspaceStore } from "./stores";

const mockApi = vi.fn();
const mockNative = vi.fn<(action: string, payload?: unknown) => Promise<unknown>>(
  async () => undefined,
);
let mockNativeFlag = false;

vi.mock("./api", () => ({
  ApiError: class ApiError extends Error {
    status = 0;
  },
  api: (...args: unknown[]) => mockApi(...args),
  native: (...args: Parameters<typeof mockNative>) => mockNative(...args),
  nativeAvailable: () => mockNativeFlag,
}));

describe("BrowserDownloads", () => {
  afterEach(() => {
    mockApi.mockReset();
    mockNative.mockReset();
    mockNativeFlag = false;
    delete (window as { cageWindowVisible?: boolean }).cageWindowVisible;
    vi.restoreAllMocks();
    useWorkspaceStore.setState((s) => ({
      browser: { ...s.browser, downloads: [], uploads: [] },
    }));
  });

  it("consumes Control WS downloads payload via queryKeys.browser.downloads() and handles retry", async () => {
    mockApi.mockImplementation(async (path: string) => {
      if (path === "/browser/files/saved") return [];
      if (path === "/browser/download-retry") return { ok: true };
      return {};
    });

    const onStatus = vi.fn();
    const client = createAppQueryClient();
    const wsPayload: { downloads: DownloadItem[] } = {
      downloads: [
        {
          id: "dl-1",
          name: "report.pdf",
          state: "failed",
          error: "磁盘写入中断",
          retryable: true,
        },
      ],
    };
    client.setQueryData(queryKeys.browser.downloads(), wsPayload);

    await act(async () => {
      render(
        <QueryClientProvider client={client}>
          <BrowserDownloads ready onStatus={onStatus} />
        </QueryClientProvider>,
      );
    });

    const trigger = screen.getByRole("button", { name: "浏览器下载" });
    expect(trigger).toHaveAttribute("title", "有下载需要处理，点击查看");
    expect(mockApi).toHaveBeenCalledWith("/browser/files/saved");

    await act(async () => {
      fireEvent.click(trigger);
    });
    expect(screen.getByRole("dialog", { name: "下载文件" })).toBeInTheDocument();
    expect(screen.getByText("report.pdf")).toBeInTheDocument();
    expect(screen.getByText(/保存失败/)).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "重试保存" }));
    });
    expect(mockApi).toHaveBeenCalledWith("/browser/download-retry", { id: "dl-1" });

    act(() => {
      client.setQueryData(queryKeys.browser.downloads(), {
        downloads: [
          {
            id: "dl-1",
            name: "report.pdf",
            state: "saved",
            totalBytes: 2048,
            receivedBytes: 2048,
          },
        ],
      });
    });

    await waitFor(() => {
      expect(screen.getByText(/已保存到本机/)).toBeInTheDocument();
    });
  });

  it("reads Zustand browser.downloads fallback when WS cache is empty and shows empty state", async () => {
    mockApi.mockResolvedValue([]);
    const client = createAppQueryClient();

    await act(async () => {
      render(
        <QueryClientProvider client={client}>
          <BrowserDownloads ready onStatus={vi.fn()} />
        </QueryClientProvider>,
      );
    });

    expect(mockApi).toHaveBeenCalledWith("/browser/files/saved");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "浏览器下载" }));
    });
    expect(screen.getByText("暂无下载")).toBeInTheDocument();

    act(() => {
      useWorkspaceStore.setState((s) => ({
        browser: {
          ...s.browser,
          downloads: [
            {
              id: "dl-2",
              name: "bundle.zip",
              state: "downloading",
              receivedBytes: 1024,
              totalBytes: 2048,
            },
          ],
        },
      }));
    });

    await waitFor(() => {
      expect(screen.getByText("bundle.zip")).toBeInTheDocument();
      expect(screen.getByText(/正在下载 · 50%/)).toBeInTheDocument();
      const progress = screen.getByRole("progressbar", { name: "bundle.zip 下载进度" });
      expect(progress).toHaveAttribute("data-slot", "progress");
      expect(progress).toHaveAttribute("aria-valuenow", "50");
      expect(progress).toHaveAttribute("aria-valuemax", "100");
    });
  });

  it("only auto-triggers saveBrowserDownload in the visible focused window to prevent multi-window duplicate prompts", async () => {
    mockNativeFlag = true;
    const onStatus = vi.fn();

    // Unfocused background window must NOT trigger native saveBrowserDownload
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    const { rerender } = renderHook(
      ({ items }: { items: DownloadItem[] }) => useDownloadNotifications(items, onStatus, false),
      {
        initialProps: {
          items: [{ id: "dl-bg", name: "bg.pdf", state: "downloading" }] as DownloadItem[],
        },
      },
    );
    rerender({ items: [{ id: "dl-bg", name: "bg.pdf", state: "saved" }] });
    await Promise.resolve();
    expect(mockNative).not.toHaveBeenCalled();

    // Visible and focused window triggers saveBrowserDownload once
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    (window as { cageWindowVisible?: boolean }).cageWindowVisible = true;
    rerender({ items: [{ id: "dl-fg", name: "fg.pdf", state: "downloading" }] });
    rerender({ items: [{ id: "dl-fg", name: "fg.pdf", state: "saved" }] });
    await waitFor(() => {
      expect(mockNative).toHaveBeenCalledWith("saveBrowserDownload", {
        id: "dl-fg",
        name: "fg.pdf",
      });
    });
    expect(mockNative).toHaveBeenCalledTimes(1);
  });

  it("auto-triggers saveBrowserDownload when cageWindowVisible is true even if document.hasFocus is false (VNC focus)", async () => {
    mockNativeFlag = true;
    const onStatus = vi.fn();
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    (window as { cageWindowVisible?: boolean }).cageWindowVisible = true;

    const { rerender } = renderHook(
      ({ items }: { items: DownloadItem[] }) => useDownloadNotifications(items, onStatus, false),
      {
        initialProps: {
          items: [{ id: "dl-vnc", name: "spec.pdf", state: "downloading" }] as DownloadItem[],
        },
      },
    );
    rerender({ items: [{ id: "dl-vnc", name: "spec.pdf", state: "saved" }] });
    await waitFor(() => {
      expect(mockNative).toHaveBeenCalledWith("saveBrowserDownload", {
        id: "dl-vnc",
        name: "spec.pdf",
      });
    });
    expect(mockNative).toHaveBeenCalledTimes(1);
  });

  it("defers auto-save while window is hidden without marking prompted and prompts once visible again", async () => {
    mockNativeFlag = true;
    const onStatus = vi.fn();
    (window as { cageWindowVisible?: boolean }).cageWindowVisible = false;

    const { rerender } = renderHook(
      ({ items }: { items: DownloadItem[] }) => useDownloadNotifications(items, onStatus, false),
      {
        initialProps: {
          items: [
            { id: "dl-deferred", name: "archive.zip", state: "downloading" },
          ] as DownloadItem[],
        },
      },
    );
    rerender({ items: [{ id: "dl-deferred", name: "archive.zip", state: "saved" }] });
    await Promise.resolve();
    expect(mockNative).not.toHaveBeenCalled();

    // Window becomes visible again -> deferred download is prompted once.
    act(() => {
      (window as { cageWindowVisible?: boolean }).cageWindowVisible = true;
      window.dispatchEvent(new Event("cage-window-visibility"));
    });
    await waitFor(() => {
      expect(mockNative).toHaveBeenCalledWith("saveBrowserDownload", {
        id: "dl-deferred",
        name: "archive.zip",
      });
    });
    expect(mockNative).toHaveBeenCalledTimes(1);
  });

  it("uses empty WS downloads list instead of falling back to stale Zustand downloads and keeps saving/retrying labels isolated", async () => {
    let resolveSave!: () => void;
    let resolveRetry!: () => void;
    mockNativeFlag = true;
    mockNative.mockImplementation(
      (action: string) =>
        new Promise((resolve) => {
          if (action === "saveBrowserDownload") {
            resolveSave = () => resolve(undefined);
          } else {
            resolve(undefined);
          }
        }),
    );
    mockApi.mockImplementation((path: string) => {
      if (path === "/browser/files/saved") return Promise.resolve([]);
      if (path === "/browser/download-retry") {
        return new Promise((resolve) => {
          resolveRetry = () => resolve({ ok: true });
        });
      }
      return Promise.resolve({});
    });

    useWorkspaceStore.setState((s) => ({
      browser: {
        ...s.browser,
        downloads: [{ id: "stale-dl", name: "stale.txt", state: "saved" }],
      },
    }));

    const client = createAppQueryClient();
    client.setQueryData(queryKeys.browser.downloads(), { downloads: [] });

    await act(async () => {
      render(
        <QueryClientProvider client={client}>
          <BrowserDownloads ready onStatus={vi.fn()} />
        </QueryClientProvider>,
      );
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "浏览器下载" }));
    });
    expect(screen.getByText("暂无下载")).toBeInTheDocument();
    expect(screen.queryByText("stale.txt")).not.toBeInTheDocument();

    // Populate a retryable failed download and verify savingId vs retryingId labels do not cross-talk.
    act(() => {
      client.setQueryData(queryKeys.browser.downloads(), {
        downloads: [
          {
            id: "dl-split",
            name: "draft.pdf",
            state: "failed",
            retryable: true,
            error: "暂存失败",
          },
        ],
      });
    });

    const saveBtn = await screen.findByRole("button", { name: "另存为…" });
    const retryBtn = screen.getByRole("button", { name: "重试保存" });
    fireEvent.click(saveBtn);
    expect(screen.getByRole("button", { name: "正在保存…" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "重试保存" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "正在重试…" })).not.toBeInTheDocument();

    await act(async () => {
      resolveSave();
      await Promise.resolve();
    });

    fireEvent.click(retryBtn);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "正在重试…" })).toBeDisabled();
    });
    expect(screen.getByRole("button", { name: "另存为…" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "正在保存…" })).not.toBeInTheDocument();

    await act(async () => {
      resolveRetry();
      await Promise.resolve();
    });
  });
});
