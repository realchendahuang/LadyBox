import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useOverlayStore, useWorkbenchStore, useWorkspaceStore } from "../stores";
import { useSplitSync } from "./useSplitSync";

const mockApi = vi.fn();

vi.mock("../api", () => ({
  api: (...args: unknown[]) => mockApi(...args),
}));

describe("useSplitSync", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useWorkbenchStore.getState().reset();
    useWorkspaceStore.getState().reset();
    useOverlayStore.getState().reset();
  });

  it("applies dual-browser split via /browser/split and restores view on closeBrowser", async () => {
    mockApi.mockResolvedValue({ split: { left: "web-1", right: "web-2", fraction: 0.5 } });

    const tabs = [
      { id: "web-1", kind: "web", title: "One" },
      { id: "web-2", kind: "web", title: "Two" },
    ];
    useWorkspaceStore.setState({
      tabs,
      layout: { active: "web-1", other: "web-2", side: "left" },
      browser: { tabs, active: "web-1" },
    });
    useWorkbenchStore.setState({
      selectedProject: "/workspace/a",
      home: false,
      desktopOpen: false,
    });

    const workspaceBoxRef = { current: document.createElement("main") };
    const selectTab = vi.fn(async () => {});

    const { result } = renderHook(
      (props: { showHome: boolean }) =>
        useSplitSync({
          tabs,
          webPanes: tabs,
          dualBrowser: true,
          leftId: "web-1",
          rightId: "web-2",
          split: true,
          busy: false,
          running: true,
          ready: true,
          browserAvailable: true,
          showHome: props.showHome,
          desktopOpen: false,
          workspaceBoxRef,
          selectTab,
        }),
      { initialProps: { showHome: false } },
    );

    await waitFor(() => {
      expect(mockApi).toHaveBeenCalledWith("/browser/split", {
        left: "web-1",
        right: "web-2",
        id: "web-1",
      });
    });

    await waitFor(() => {
      expect(useWorkspaceStore.getState().browser.split).toEqual({
        left: "web-1",
        right: "web-2",
        fraction: 0.5,
      });
    });

    act(() => {
      result.current.closeBrowser();
    });

    expect(result.current.browserDismissedRef.current).toBe(true);
    expect(useWorkbenchStore.getState().home).toBe(true);
  });

  it("shows incognito split error toast and resets layout when /browser/split rejects", async () => {
    mockApi.mockRejectedValue(new Error("split denied"));

    const tabs = [
      { id: "web-1", kind: "web", incognito: true },
      { id: "web-2", kind: "web" },
    ];
    useWorkspaceStore.setState({
      tabs,
      layout: { active: "web-1", other: "web-2", side: "left" },
      browser: { tabs, active: "web-1" },
    });

    const workspaceBoxRef = { current: document.createElement("main") };

    renderHook(() =>
      useSplitSync({
        tabs,
        webPanes: tabs,
        dualBrowser: true,
        leftId: "web-1",
        rightId: "web-2",
        split: true,
        busy: false,
        running: true,
        ready: true,
        browserAvailable: true,
        showHome: false,
        desktopOpen: false,
        workspaceBoxRef,
        selectTab: async () => {},
      }),
    );

    await waitFor(() => {
      expect(useOverlayStore.getState().toast).toContain("无痕标签可与终端分屏");
    });
    expect(useWorkspaceStore.getState().layout).toEqual({ active: "web-1" });
  });
});
