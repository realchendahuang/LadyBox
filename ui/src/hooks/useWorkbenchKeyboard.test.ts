import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { native } from "../api";
import { useOverlayStore, useWorkbenchStore } from "../stores";
import { useWorkbenchKeyboard } from "./useWorkbenchKeyboard";

vi.mock("../api", () => ({
  native: vi.fn(async () => undefined),
}));

function modEvent(key: string, shiftKey = false, altKey = false): KeyboardEvent {
  return new KeyboardEvent("keydown", {
    key,
    metaKey: true,
    ctrlKey: false,
    shiftKey,
    altKey,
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

  it("closes top-level [role='dialog'] instead of drawer tab on Mod+W, toggles sidebar on Mod+B, and toggles settings on Mod+,", async () => {
    const onCloseDrawerTab = vi.fn(async () => {});
    const onToggleSidebar = vi.fn();
    const remoteEdit = vi.fn(() => true);
    const closeModalSpy = vi.fn();
    document.addEventListener("cage-close-modal", closeModalSpy);

    const drawerTab = { id: "tab-1", kind: "web", title: "One" };
    renderHook(() =>
      useWorkbenchKeyboard({
        status: { ready: true, vm_running: true, job: { running: false } },
        busy: false,
        running: true,
        storageRecovery: false,
        workspaceActive: true,
        browserDrawerOpen: true,
        activeDrawerBrowserTab: drawerTab,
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
        quitAfterStopRef: { current: null },
        stopAndQuit: vi.fn(async () => {}),
        onToggleSidebar,
        onCloseDrawerTab,
      }),
    );

    // Mod+B toggles sidebar
    act(() => {
      window.dispatchEvent(modEvent("b"));
    });
    expect(onToggleSidebar).toHaveBeenCalledTimes(1);

    // Edit command routes to remote browser handle
    expect(window.cageEditAction?.("copy")).toBe(true);
    expect(remoteEdit).toHaveBeenCalledWith("copy");

    // Mod+, opens settings, and pressing Mod+, again dispatches cage-close-modal
    act(() => {
      window.dispatchEvent(modEvent(","));
    });
    expect(useWorkbenchStore.getState().settingsOpen).toBe(true);

    act(() => {
      window.dispatchEvent(modEvent(","));
    });
    expect(closeModalSpy).toHaveBeenCalledTimes(1);

    act(() => {
      useWorkbenchStore.getState().closeSettings();
    });

    // When any top-level [role='dialog'] popover is open, Mod+W closes the dialog and NEVER closes the drawer tab
    const dialogEl = document.createElement("div");
    dialogEl.setAttribute("role", "dialog");
    document.body.appendChild(dialogEl);
    try {
      act(() => {
        window.dispatchEvent(modEvent("w"));
      });
      expect(onCloseDrawerTab).not.toHaveBeenCalled();
      expect(closeModalSpy).toHaveBeenCalledTimes(2);
    } finally {
      dialogEl.remove();
      document.removeEventListener("cage-close-modal", closeModalSpy);
    }

    await act(async () => {
      await window.cageWorkbenchAction?.("quit");
    });
    expect(useOverlayStore.getState().dialog?.title).toBe("退出 LadyBox");
  });

  it("handles unified code-server built-in terminal shortcuts (Mod+J, Mod+Shift+Enter), trusted ladybox:shortcut messages, and Dock project drops", async () => {
    const onToggleTerminal = vi.fn();
    const onNewTerminal = vi.fn();
    const onNewConversation = vi.fn();
    const onToggleSidebar = vi.fn();
    const onToggleIdeMode = vi.fn();
    const remoteEdit = vi.fn(() => true);

    window.__cagePendingOpenProjectPath = "/Users/demo/dock-drop";

    renderHook(() =>
      useWorkbenchKeyboard({
        status: { ready: true, vm_running: true, job: { running: false } },
        busy: false,
        running: true,
        workspaceActive: true,
        ideOrigin: "http://127.0.0.1:18444",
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
        quitAfterStopRef: { current: null },
        stopAndQuit: vi.fn(async () => {}),
        onToggleSidebar,
        onToggleTerminal,
        onNewTerminal,
        onNewConversation,
        onToggleIdeMode,
      }),
    );

    // Queued Dock folder drop path opens ProjectDialog immediately on mount
    expect(window.__cagePendingOpenProjectPath).toBeUndefined();
    expect(useOverlayStore.getState().projectDialog).toEqual({
      path: "/Users/demo/dock-drop",
    });
    act(() => {
      useOverlayStore.getState().closeProjectDialog();
    });

    expect(window.cageEditAction?.("paste")).toBe(true);
    expect(remoteEdit).toHaveBeenCalledWith("paste");

    // Mod+J, Mod+Shift+Enter, Mod+N, Mod+Shift+E invoke code-server workspace actions
    act(() => {
      window.dispatchEvent(modEvent("j"));
      window.dispatchEvent(modEvent("Enter", true));
      window.dispatchEvent(modEvent("n"));
      window.dispatchEvent(modEvent("e", true));
    });
    expect(onToggleTerminal).toHaveBeenCalledTimes(1);
    expect(onNewTerminal).toHaveBeenCalledTimes(1);
    expect(onNewConversation).toHaveBeenCalledTimes(1);
    expect(onToggleIdeMode).toHaveBeenCalledTimes(1);

    // Native menu actions route properly
    await act(async () => {
      await window.cageWorkbenchAction?.("toggleTerminal");
      await window.cageWorkbenchAction?.("newTerminal");
      await window.cageWorkbenchAction?.("newConversation");
      await window.cageWorkbenchAction?.("toggleIdeMode");
    });
    expect(onToggleTerminal).toHaveBeenCalledTimes(2);
    expect(onNewTerminal).toHaveBeenCalledTimes(2);
    expect(onNewConversation).toHaveBeenCalledTimes(2);
    expect(onToggleIdeMode).toHaveBeenCalledTimes(2);

    // Untrusted origin postMessage is ignored; trusted ideOrigin forwards shortcuts
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "https://evil.example",
          data: { type: "ladybox:shortcut", action: "toggleTerminal" },
        }),
      );
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "http://127.0.0.1:18444",
          data: { type: "ladybox:shortcut", action: "toggleTerminal" },
        }),
      );
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "http://127.0.0.1:18444",
          data: { type: "ladybox:shortcut", action: "newTerminal" },
        }),
      );
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "http://127.0.0.1:18444",
          data: { type: "ladybox:shortcut", action: "newConversation" },
        }),
      );
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "http://127.0.0.1:18444",
          data: { type: "ladybox:shortcut", action: "toggleSidebar" },
        }),
      );
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "http://127.0.0.1:18444",
          data: { type: "ladybox:shortcut", action: "toggleIdeMode" },
        }),
      );
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "http://127.0.0.1:18444",
          data: { type: "ladybox:shortcut", action: "openProject" },
        }),
      );
    });
    expect(onToggleTerminal).toHaveBeenCalledTimes(3);
    expect(onNewTerminal).toHaveBeenCalledTimes(3);
    expect(onNewConversation).toHaveBeenCalledTimes(3);
    expect(onToggleSidebar).toHaveBeenCalledTimes(1);
    expect(onToggleIdeMode).toHaveBeenCalledTimes(3);
    expect(useOverlayStore.getState().projectDialog).toEqual({ path: "" });

    // Live Dock folder drop event opens ProjectDialog for dropped folder
    act(() => {
      useOverlayStore.getState().closeProjectDialog();
      window.dispatchEvent(
        new CustomEvent("cage-open-project-path", { detail: { path: "/Users/demo/live-drop" } }),
      );
    });
    expect(useOverlayStore.getState().projectDialog).toEqual({
      path: "/Users/demo/live-drop",
    });

    // Synchronous follow-up cageWorkbenchAction("openProject") before React re-renders must NOT wipe dropped path
    act(() => {
      useOverlayStore.getState().closeProjectDialog();
    });
    await act(async () => {
      window.__cagePendingOpenProjectPath = "/Users/demo/dock-sync";
      window.dispatchEvent(
        new CustomEvent("cage-open-project-path", { detail: { path: "/Users/demo/dock-sync" } }),
      );
      await window.cageWorkbenchAction?.("openProject");
    });
    expect(useOverlayStore.getState().projectDialog).toEqual({
      path: "/Users/demo/dock-sync",
    });
  });

  it("ignores extra Shift/Alt modifiers on single-modifier shortcuts", () => {
    const onCloseDrawerTab = vi.fn(async () => {});
    const onToggleTerminal = vi.fn();
    renderHook(() =>
      useWorkbenchKeyboard({
        status: { ready: true, vm_running: true, job: { running: false } },
        busy: false,
        running: true,
        storageRecovery: false,
        workspaceActive: true,
        browserDrawerOpen: true,
        activeDrawerBrowserTab: { id: "tab-1", kind: "web", title: "One" },
        remoteRef: { current: null },
        quitAfterStopRef: { current: null },
        stopAndQuit: vi.fn(async () => {}),
        onCloseDrawerTab,
        onToggleTerminal,
      }),
    );

    act(() => {
      window.dispatchEvent(modEvent("o", true));
      window.dispatchEvent(modEvent("o", false, true));
      window.dispatchEvent(modEvent(",", true));
      window.dispatchEvent(modEvent("w", true));
      window.dispatchEvent(modEvent("j", true));
    });
    expect(useOverlayStore.getState().projectDialog).toBeNull();
    expect(useWorkbenchStore.getState().settingsOpen).toBe(false);
    expect(onCloseDrawerTab).not.toHaveBeenCalled();
    expect(onToggleTerminal).not.toHaveBeenCalled();
  });

  it("ignores sidebar toggle shortcuts and commands when workspace is inactive", async () => {
    const onToggleSidebar = vi.fn();
    renderHook(() =>
      useWorkbenchKeyboard({
        status: { ready: false, vm_running: false, job: { running: false } },
        busy: false,
        running: false,
        storageRecovery: false,
        workspaceActive: false,
        ideOrigin: "http://127.0.0.1:18444",
        remoteRef: { current: null },
        quitAfterStopRef: { current: null },
        stopAndQuit: vi.fn(async () => {}),
        onToggleSidebar,
      }),
    );

    act(() => {
      window.dispatchEvent(modEvent("b"));
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "http://127.0.0.1:18444",
          data: { type: "ladybox:shortcut", action: "toggleSidebar" },
        }),
      );
    });
    await act(async () => {
      await window.cageWorkbenchAction?.("toggleSidebar");
    });

    expect(onToggleSidebar).not.toHaveBeenCalled();
  });

  it("gates closeTab/newTab pass-through by ideLayoutMode, supports drawer Mod+Shift+N incognito, and warns on storage/snapshot/update quit jobs", async () => {
    const onNewDrawerTab = vi.fn(async () => {});
    const onNewDrawerIncognitoTab = vi.fn(async () => {});
    const onCloseDrawerTab = vi.fn(async () => {});
    const onReloadBrowser = vi.fn(async () => {});
    const drawerTab = { id: "drawer-1", kind: "web", title: "Preview" };

    const { rerender } = renderHook(
      ({
        browserDrawerOpen,
        ideLayoutMode,
        jobKind,
      }: {
        browserDrawerOpen: boolean;
        ideLayoutMode: "pure" | "ide";
        jobKind?: string;
      }) =>
        useWorkbenchKeyboard({
          status: {
            ready: true,
            vm_running: true,
            job: jobKind ? { running: true, kind: jobKind } : { running: false },
          },
          busy: Boolean(jobKind),
          running: true,
          storageRecovery: false,
          workspaceActive: true,
          ideLayoutMode,
          browserDrawerOpen,
          activeDrawerBrowserTab: drawerTab,
          remoteRef: { current: null },
          quitAfterStopRef: { current: null },
          stopAndQuit: vi.fn(async () => {}),
          onNewDrawerTab,
          onNewDrawerIncognitoTab,
          onCloseDrawerTab,
          onReloadBrowser,
        }),
      {
        initialProps: {
          browserDrawerOpen: false,
          ideLayoutMode: "pure",
        } as {
          browserDrawerOpen: boolean;
          ideLayoutMode: "pure" | "ide";
          jobKind?: string;
        },
      },
    );

    const callAction = (cmd: string) =>
      (window.cageWorkbenchAction as unknown as (c: string) => Promise<boolean | undefined>)(cmd);

    // Pure chat mode with closed drawer MUST consume closeTab/newTab (true) so Cmd+W never closes Claude panel
    expect(await callAction("closeTab")).toBe(true);
    expect(await callAction("newTab")).toBe(true);
    expect(await callAction("zoomIn")).toBe(false);
    expect(await callAction("zoomOut")).toBe(false);
    expect(await callAction("zoomReset")).toBe(false);
    expect(await callAction("reload")).toBe(true);
    expect(onReloadBrowser).not.toHaveBeenCalled();

    // Full IDE mode with closed drawer passes closeTab/newTab through to code-server (false)
    rerender({ browserDrawerOpen: false, ideLayoutMode: "ide" });
    expect(await callAction("closeTab")).toBe(false);
    expect(await callAction("newTab")).toBe(false);

    // When drawer is open, native actions + JS shortcuts (including Mod+Shift+N incognito) route to drawer
    rerender({ browserDrawerOpen: true, ideLayoutMode: "ide" });
    expect(await callAction("newTab")).toBe(true);
    expect(await callAction("closeTab")).toBe(true);
    expect(await callAction("reload")).toBe(true);
    expect(onNewDrawerTab).toHaveBeenCalledTimes(1);
    expect(onCloseDrawerTab).toHaveBeenCalledWith(drawerTab);
    expect(onReloadBrowser).toHaveBeenCalledWith("drawer-1");

    act(() => {
      window.dispatchEvent(modEvent("t"));
      window.dispatchEvent(modEvent("n", true));
      window.dispatchEvent(modEvent("w"));
      window.dispatchEvent(modEvent("r"));
    });
    expect(onNewDrawerTab).toHaveBeenCalledTimes(2);
    expect(onNewDrawerIncognitoTab).toHaveBeenCalledTimes(1);
    expect(onCloseDrawerTab).toHaveBeenCalledTimes(2);
    expect(onReloadBrowser).toHaveBeenCalledTimes(2);

    // Quit dialog surfaces specific danger warnings for active storage, snapshot, and update jobs
    for (const [kind, expectedTitle] of [
      ["storage", "正在调整环境存储，确认退出？"],
      ["snapshot", "正在执行环境快照任务，确认退出？"],
      ["update", "正在更新环境组件，确认退出？"],
    ] as const) {
      rerender({ browserDrawerOpen: false, ideLayoutMode: "pure", jobKind: kind });
      await act(async () => {
        await callAction("quit");
      });
      expect(useOverlayStore.getState().dialog?.title).toBe(expectedTitle);
      expect(useOverlayStore.getState().dialog?.danger).toBe(true);
    }
  });

  it("handles ladybox:shortcut closeTab/newTab postMessages and guards repeat/in-flight drawer shortcuts", async () => {
    let resolveNewDrawer!: () => void;
    let resolveCloseDrawer!: () => void;
    const onNewDrawerTab = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveNewDrawer = resolve;
        }),
    );
    const onCloseDrawerTab = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveCloseDrawer = resolve;
        }),
    );
    const onNewConversation = vi.fn();
    const drawerTab = { id: "drawer-1", kind: "web", title: "Preview" };

    const { rerender } = renderHook(
      ({ browserDrawerOpen }: { browserDrawerOpen: boolean }) =>
        useWorkbenchKeyboard({
          status: { ready: true, vm_running: true, job: { running: false } },
          busy: false,
          running: true,
          storageRecovery: false,
          workspaceActive: true,
          ideLayoutMode: "pure",
          browserDrawerOpen,
          activeDrawerBrowserTab: drawerTab,
          ideOrigin: "",
          remoteRef: { current: null },
          quitAfterStopRef: { current: null },
          stopAndQuit: vi.fn(async () => {}),
          onNewConversation,
          onNewDrawerTab,
          onCloseDrawerTab,
        }),
      { initialProps: { browserDrawerOpen: false } },
    );

    // Empty origin must be rejected when ideOrigin is unset; localhost origin is accepted.
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "",
          data: { type: "ladybox:shortcut", action: "newConversation" },
        }),
      );
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "http://127.0.0.1:18444",
          data: { type: "ladybox:shortcut", action: "closeTab" },
        }),
      );
    });
    expect(onNewConversation).not.toHaveBeenCalled();
    expect(onCloseDrawerTab).not.toHaveBeenCalled();

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "http://127.0.0.1:18444",
          data: { type: "ladybox:shortcut", action: "newConversation" },
        }),
      );
    });
    expect(onNewConversation).toHaveBeenCalledTimes(1);

    // Open drawer and verify repeat/in-flight guards
    rerender({ browserDrawerOpen: true });

    const repeatClose = new KeyboardEvent("keydown", {
      key: "w",
      metaKey: true,
      ctrlKey: false,
      repeat: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      window.dispatchEvent(repeatClose);
    });
    expect(repeatClose.defaultPrevented).toBe(true);
    expect(onCloseDrawerTab).not.toHaveBeenCalled();

    act(() => {
      window.dispatchEvent(modEvent("t"));
      window.dispatchEvent(modEvent("t"));
    });
    expect(onNewDrawerTab).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveNewDrawer();
      await Promise.resolve();
    });

    act(() => {
      window.dispatchEvent(modEvent("w"));
      window.dispatchEvent(modEvent("w"));
    });
    expect(onCloseDrawerTab).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveCloseDrawer();
      await Promise.resolve();
    });
  });

  it("allows exiting when stop-and-quit is already pending, ignores [data-environment-dialog] for quit, and handles undefined status", async () => {
    const quitAfterStopRef: { current: { id: string | null } | null } = {
      current: { id: "stop-pending" },
    };
    useOverlayStore.getState().setQuitting({ error: "" });

    const { rerender } = renderHook(
      ({
        status,
      }: {
        status: { ready: boolean; vm_running: boolean; job: { running: boolean } } | undefined;
      }) =>
        useWorkbenchKeyboard({
          status,
          busy: false,
          running: false,
          storageRecovery: false,
          remoteRef: { current: null },
          quitAfterStopRef,
          stopAndQuit: vi.fn(async () => {}),
        }),
      {
        initialProps: {
          status: { ready: false, vm_running: true, job: { running: true } },
        } as {
          status: { ready: boolean; vm_running: boolean; job: { running: boolean } } | undefined;
        },
      },
    );

    const envDialog = document.createElement("div");
    envDialog.setAttribute("data-environment-dialog", "true");
    document.body.appendChild(envDialog);
    try {
      // Pressing quit while stop-and-quit is active prompts to force-quit the desktop shell
      await act(async () => {
        await window.cageWorkbenchAction?.("quit");
      });
      expect(useOverlayStore.getState().dialog?.title).toBe("正在停止环境");
      expect(useOverlayStore.getState().dialog?.secondary).toBe("仅退出桌面应用");

      await act(async () => {
        await useOverlayStore.getState().finishDialog("secondary");
      });
      expect(quitAfterStopRef.current).toBeNull();
      expect(useOverlayStore.getState().quitting).toBeNull();
      expect(native).toHaveBeenCalledWith("quitNow");
    } finally {
      envDialog.remove();
    }

    vi.mocked(native).mockClear();
    rerender({ status: undefined });
    await act(async () => {
      await window.cageWorkbenchAction?.("quit");
    });
    expect(useOverlayStore.getState().dialog?.title).toBe("退出 LadyBox");
    expect(useOverlayStore.getState().dialog?.confirm).toBe("仅退出桌面应用");
    expect(useOverlayStore.getState().dialog?.secondary).toBeUndefined();

    await act(async () => {
      await useOverlayStore.getState().finishDialog(true);
    });
    expect(native).toHaveBeenCalledWith("quitNow");
  });

  it("opens command palette / settings search at 0ms on Mod+K and ignores IME-composing keydowns", () => {
    const onNewTerminal = vi.fn();
    renderHook(() =>
      useWorkbenchKeyboard({
        status: { ready: true, vm_running: true, job: { running: false } },
        busy: false,
        running: true,
        storageRecovery: false,
        workspaceActive: true,
        remoteRef: { current: null },
        quitAfterStopRef: { current: null },
        stopAndQuit: vi.fn(async () => {}),
        onNewTerminal,
      }),
    );

    // IME composing Enter must NOT trigger shortcut handlers
    const composingEnter = new KeyboardEvent("keydown", {
      key: "Enter",
      metaKey: true,
      shiftKey: true,
      isComposing: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      window.dispatchEvent(composingEnter);
    });
    expect(onNewTerminal).not.toHaveBeenCalled();

    // Mod+K opens Settings search synchronously (0ms) when Settings is closed
    act(() => {
      window.dispatchEvent(modEvent("k"));
    });
    expect(useWorkbenchStore.getState().settingsOpen).toBe(true);
    expect(useWorkbenchStore.getState().settingsIntent).toBe("search");
  });

  it("invokes onOpenCommandPalette synchronously across workspace, management pages, and settings when wired", async () => {
    const onOpenCommandPalette = vi.fn();
    useWorkbenchStore.getState().setManagementPage("box-status");

    renderHook(() =>
      useWorkbenchKeyboard({
        status: { ready: true, vm_running: true, job: { running: false } },
        busy: false,
        running: true,
        storageRecovery: false,
        workspaceActive: false,
        ideOrigin: "http://127.0.0.1:18444",
        remoteRef: { current: null },
        quitAfterStopRef: { current: null },
        stopAndQuit: vi.fn(async () => {}),
        onOpenCommandPalette,
      }),
    );

    act(() => {
      window.dispatchEvent(modEvent("k"));
    });
    expect(onOpenCommandPalette).toHaveBeenCalledTimes(1);

    act(() => {
      useWorkbenchStore.getState().openSettings("appearance");
    });
    act(() => {
      window.dispatchEvent(modEvent("k"));
    });
    expect(onOpenCommandPalette).toHaveBeenCalledTimes(2);

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "http://127.0.0.1:18444",
          data: { type: "ladybox:shortcut", action: "commandPalette" },
        }),
      );
    });
    expect(onOpenCommandPalette).toHaveBeenCalledTimes(3);

    await act(async () => {
      await window.cageWorkbenchAction?.("commandPalette");
    });
    expect(onOpenCommandPalette).toHaveBeenCalledTimes(4);
  });
});
