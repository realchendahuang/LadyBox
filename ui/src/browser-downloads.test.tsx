import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAppQueryClient, queryKeys } from "./api/query-client";
import { BrowserDownloads, type DownloadItem } from "./browser-downloads";
import { useWorkspaceStore } from "./stores";

const mockApi = vi.fn();

vi.mock("./api", () => ({
  ApiError: class ApiError extends Error {
    status = 0;
  },
  api: (...args: unknown[]) => mockApi(...args),
  native: vi.fn(async () => undefined),
  nativeAvailable: () => false,
}));

describe("BrowserDownloads", () => {
  afterEach(() => {
    mockApi.mockReset();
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

    render(
      <QueryClientProvider client={client}>
        <BrowserDownloads ready onStatus={onStatus} />
      </QueryClientProvider>,
    );

    const trigger = screen.getByRole("button", { name: "浏览器下载" });
    expect(trigger).toHaveAttribute("title", "有下载需要处理，点击查看");
    await waitFor(() => {
      expect(mockApi).toHaveBeenCalledWith("/browser/files/saved");
    });

    fireEvent.click(trigger);
    expect(screen.getByRole("dialog", { name: "下载文件" })).toBeInTheDocument();
    expect(screen.getByText("report.pdf")).toBeInTheDocument();
    expect(screen.getByText(/保存失败/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "重试保存" }));
    await waitFor(() => {
      expect(mockApi).toHaveBeenCalledWith("/browser/download-retry", { id: "dl-1" });
    });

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

    render(
      <QueryClientProvider client={client}>
        <BrowserDownloads ready onStatus={vi.fn()} />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(mockApi).toHaveBeenCalledWith("/browser/files/saved");
    });
    fireEvent.click(screen.getByRole("button", { name: "浏览器下载" }));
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
      expect(progress).toHaveAttribute("value", "1024");
      expect(progress).toHaveAttribute("max", "2048");
    });
  });
});
