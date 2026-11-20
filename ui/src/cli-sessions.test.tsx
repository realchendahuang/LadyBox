import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { createAppQueryClient } from "./api/query-client";
import { ArchivedSessions, type CLISession } from "./cli-sessions";

describe("ArchivedSessions", () => {
  const sampleSessions: CLISession[] = [
    {
      id: "sess-1",
      workspace: "/projects/alpha",
      title: "重构前端架构",
      updated_at: "2026-11-19T12:00:00Z",
      pinned: true,
    },
    {
      id: "sess-2",
      workspace: "/projects/beta",
      title: "修复后端日志",
      updated_at: "2026-11-18T12:00:00Z",
      deleting: true,
    },
  ];

  it("loads archived sessions via useQuery, filters by search/filter, and restores or purges", async () => {
    const request = vi.fn(async (path: string) => {
      if (path === "/sessions?archived=true") {
        return { sessions: sampleSessions };
      }
      return {};
    });
    const onRestored = vi.fn();
    const client = createAppQueryClient();

    render(
      <QueryClientProvider client={client}>
        <ArchivedSessions ready request={request} onRestored={onRestored} />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText("重构前端架构")).toBeInTheDocument();
      expect(screen.getByText("修复后端日志")).toBeInTheDocument();
    });

    // Deleting session cannot be restored, and shows retry delete icon.
    const restoreButtons = screen.getAllByRole("button", { name: "取消归档" });
    expect(restoreButtons[0]).not.toBeDisabled();
    expect(restoreButtons[1]).toBeDisabled();

    // Filter by search input
    fireEvent.change(screen.getByLabelText("搜索已归档的会话"), {
      target: { value: "前端" },
    });
    expect(screen.getByText("重构前端架构")).toBeInTheDocument();
    expect(screen.queryByText("修复后端日志")).toBeNull();

    // Restore visible session
    fireEvent.click(screen.getByRole("button", { name: "取消归档" }));
    await waitFor(() => {
      expect(request).toHaveBeenCalledWith("/sessions/sess-1/restore", { body: {} });
      expect(onRestored).toHaveBeenCalledWith("sess-1");
    });
  });

  it("supports bulk selection and bulk permanent delete confirmation", async () => {
    const request = vi.fn(async (path: string) => {
      if (path === "/sessions?archived=true") return { sessions: sampleSessions };
      return {};
    });
    const client = createAppQueryClient();

    render(
      <QueryClientProvider client={client}>
        <ArchivedSessions ready request={request} />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText("重构前端架构")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByLabelText("全选当前筛选结果"));
    expect(screen.getByText("已选择 2 个会话")).toBeInTheDocument();
    // Selecting a deleting session disables bulk restore and renders guidance.
    expect(screen.getByRole("button", { name: "批量取消归档" })).toBeDisabled();
    expect(screen.getByText(/包含删除未完成项/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "批量删除" }));
    expect(screen.getByRole("group", { name: "确认批量永久删除会话" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "永久删除所选会话" }));

    await waitFor(() => {
      expect(request).toHaveBeenCalledWith("/sessions/sess-1/purge", {
        body: { confirm: true },
      });
      expect(request).toHaveBeenCalledWith("/sessions/sess-2/purge", {
        body: { confirm: true },
      });
    });
  });
});
