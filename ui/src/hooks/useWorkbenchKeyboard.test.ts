import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { isMac } from "../platform";
import { useOverlayStore, useWorkbenchStore } from "../stores";
import { useWorkbenchKeyboard } from "./useWorkbenchKeyboard";

vi.mock("../api", () => ({
  native: vi.fn(async () => undefined),
}));

function modEvent(key: string, shiftKey = false): KeyboardEvent {
  return new KeyboardEvent("keydown", {
    key,
    metaKey: isMac,
    ctrlKey: !isMac,
    shiftKey,
    bubbles: true,
    cancelable: true,
  });
}

describe("useWorkbenchKeyboard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useWorkbenchStore.getState().reset();
    useOverlayStore.getState().reset();
  });

  it("dispatches browser/tab shortcuts and routes edit actions cleanly", async () => {
    const newPage = vi.fn(async () => ({}));
    const openBrowserPage = vi.fn(async () => ({}));
    const closeTab = vi.fn(async () => {});
    const selectTab = vi.fn(async () => {});
    const remoteEdit = vi.fn(() => true);
    const termEdit = vi.fn(() => true);

    const tabs = [
      { id: "tab-1", kind: "web", title: "One" },
      { id: "tab-2", kind: "web", title: "Two" },
    ];

    renderHook(() =>
      useWorkbenchKeyboard({
        status: { ready: true, vm_running: true, job: { running: false } },
        current: tabs[0],
        switchTabs: tabs,
        active: "tab-1",
        busy: false,
        running: true,
        terminal: false,
        showHome: false,
        macGuest: false,
        projectsAvailable: true,
        storageRecovery: false,
        remoteRef: {
          current: {
            focus: vi.fn(),
            edit: remoteEdit,
            copy: vi.fn(),
            paste: vi.fn(),
            pasteText: vi.fn(),
            transfer: vi.fn(),
          },
        },
        terminalControlsRef: { current: new Map([["tab-1", { edit: termEdit }]]) },
        quitAfterStopRef: { current: null },
        newPage,
        openBrowserPage,
        newTerminalHere: vi.fn(),
        closeTab,
        selectTab,
        stopAndQuit: vi.fn(async () => {}),
      }),
    );

    act(() => {
      window.dispatchEvent(modEvent("t"));
      window.dispatchEvent(modEvent("n", true));
      window.dispatchEvent(modEvent("2"));
      window.dispatchEvent(modEvent("w"));
    });

    expect(newPage).toHaveBeenCalledTimes(1);
    expect(openBrowserPage).toHaveBeenCalledWith(undefined, true);
    expect(selectTab).toHaveBeenCalledWith("tab-2");
    expect(closeTab).toHaveBeenCalledWith(tabs[0]);

    expect(window.cageEditAction?.("copy")).toBe(true);
    expect(remoteEdit).toHaveBeenCalledWith("copy");

    await act(async () => {
      await window.cageWorkbenchAction?.("quit");
    });
    expect(useOverlayStore.getState().dialog?.title).toBe("退出 Lady Box");
  });
});
