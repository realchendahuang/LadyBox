import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useOverlayStore } from "../stores";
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
});
