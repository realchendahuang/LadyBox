import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useOverlayStore } from "../stores";
import type { WorkbenchStatus } from "../types/workbench";
import { WorkbenchDialogs } from "./WorkbenchDialogs";

describe("WorkbenchDialogs", () => {
  beforeEach(() => {
    useOverlayStore.getState().reset();
  });

  it("renders danger red primary button when confirm dialog sets danger: true", () => {
    void useOverlayStore.getState().confirm({
      title: "删除快照",
      body: "删除后无法恢复。",
      confirm: "永久删除",
      danger: true,
    });

    render(
      <WorkbenchDialogs
        remoteRef={{ current: null }}
        onCancelAutomaticExit={vi.fn()}
        onStopAndQuit={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    const confirmBtn = screen.getByRole("button", { name: "永久删除" });
    expect(confirmBtn.className).toContain("--tone-danger-solid");
    expect(confirmBtn.className).not.toContain("--tone-primary");
  });

  it("renders standard primary button when confirm dialog omits danger", () => {
    void useOverlayStore.getState().confirm({
      title: "切换环境",
      body: "确认继续？",
      confirm: "确认",
    });

    render(
      <WorkbenchDialogs
        remoteRef={{ current: null }}
        onCancelAutomaticExit={vi.fn()}
        onStopAndQuit={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    const confirmBtn = screen.getByRole("button", { name: "确认" });
    expect(confirmBtn.className).toContain("--tone-primary");
    expect(confirmBtn.className).not.toContain("--tone-danger-solid");
  });

  it("renders job log inside ToneCodeBlock with copy button only when log is non-empty", () => {
    useOverlayStore.getState().setDetails(true);
    const baseStatus: WorkbenchStatus = {
      ready: true,
      vm_running: true,
      job: {
        message: "正在初始化环境",
        log: "line 1\nline 2",
      },
    };

    const { rerender } = render(
      <WorkbenchDialogs
        status={baseStatus}
        remoteRef={{ current: null }}
        onCancelAutomaticExit={vi.fn()}
        onStopAndQuit={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    const codeBlock = document.querySelector('[data-slot="code-block"]');
    expect(codeBlock).not.toBeNull();
    const pre = codeBlock?.querySelector("pre.job-log");
    expect(pre?.textContent).toBe("line 1\nline 2");
    expect(screen.getByRole("button", { name: "复制" })).toBeTruthy();

    rerender(
      <WorkbenchDialogs
        status={{
          ...baseStatus,
          job: { message: "等待任务", log: "" },
        }}
        remoteRef={{ current: null }}
        onCancelAutomaticExit={vi.fn()}
        onStopAndQuit={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    expect(document.querySelector('[data-slot="code-block"] pre.job-log')?.textContent).toBe(
      "暂无日志",
    );
    expect(screen.queryByRole("button", { name: "复制" })).toBeNull();
  });
});
