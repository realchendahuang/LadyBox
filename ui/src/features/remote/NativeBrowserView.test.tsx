import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createRef, useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../../api";
import { dispatchControlEnvelope } from "../../api/control-ws";
import { defaultAppearance } from "../../appearance-state";
import { BrowserSettingsPage } from "../../browser-settings";
import { useWorkbenchKeyboard } from "../../hooks/useWorkbenchKeyboard";
import { Modal } from "../../modal";
import { MotionRoot } from "../../motion";
import type {
  LadyboxBrowserBridge,
  NativeBrowserMaskResult,
  NativeBrowserStateEvent,
} from "../../native-browser";
import { SettingsPanel, type SettingsValues } from "../../settings";
import { applyAppearanceToDocument } from "../../stores/appearance";
import { DEFAULT_BROWSER_DRAWER_WIDTH, useIdeStore } from "../../stores/ide";
import { useNativeOverlayStore } from "../../stores/native-overlay";
import { useWorkspaceStore } from "../../stores/workspace";
import type { WorkbenchRemoteHandle } from "../../types/workbench";
import { IdeWorkspaceView } from "../ide/IdeWorkspaceView";
import { SettingsSearch } from "../settings/SettingsSearch";
import { NativeBrowserView } from "./NativeBrowserView";

vi.mock("../../api", () => ({
  api: vi.fn(async () => ({})),
  apiClient: {
    GET: async () => ({ data: { projects: [] }, response: { ok: true, status: 200 } }),
    POST: async () => ({ data: {}, response: { ok: true, status: 200 } }),
  },
  unwrapApi: async <T,>(promise: Promise<{ data?: T }>) => (await promise).data as T,
  native: vi.fn(async () => undefined),
  nativeAvailable: () => false,
  writeClipboard: vi.fn(async () => undefined),
}));

interface MockBridgeController {
  bridge: LadyboxBrowserBridge;
  emit: (event: NativeBrowserStateEvent) => void;
  setBounds: ReturnType<typeof vi.fn>;
  setVisible: ReturnType<typeof vi.fn>;
  setMasked: ReturnType<typeof vi.fn>;
  focus: ReturnType<typeof vi.fn>;
  blur: ReturnType<typeof vi.fn>;
  setZoom: ReturnType<typeof vi.fn>;
  openDevTools: ReturnType<typeof vi.fn>;
  findInPage: ReturnType<typeof vi.fn>;
  stopFindInPage: ReturnType<typeof vi.fn>;
}

function createMockBridge(): MockBridgeController {
  const listeners = new Set<(evt: NativeBrowserStateEvent) => void>();
  const setBounds = vi.fn(async () => {});
  const setVisible = vi.fn(async () => {});
  const setMasked = vi.fn(async (masked: boolean): Promise<NativeBrowserMaskResult> => ({
    ok: true,
    snapshot: masked ? "data:image/jpeg;base64,MOCKSNAP" : null,
  }));
  const captureSnapshot = vi.fn(async () => "data:image/jpeg;base64,MOCKSNAP");
  const focus = vi.fn(async () => {});
  const blur = vi.fn(async () => {});
  const setZoom = vi.fn(async () => {});
  const getZoom = vi.fn(async () => 1);
  const openDevTools = vi.fn(async () => {});
  const findInPage = vi.fn(async () => {});
  const stopFindInPage = vi.fn(async () => {});

  const bridge: LadyboxBrowserBridge = {
    available: true,
    setBounds,
    setVisible,
    setMasked,
    captureSnapshot,
    focus,
    blur,
    setZoom,
    getZoom,
    openDevTools,
    findInPage,
    stopFindInPage,
    onStateChange: (cb) => {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
  };

  return {
    bridge,
    emit: (event) => {
      for (const cb of listeners) cb(event);
    },
    setBounds,
    setVisible,
    setMasked,
    focus,
    blur,
    setZoom,
    openDevTools,
    findInPage,
    stopFindInPage,
  };
}

function mockElementRect(
  element: Element,
  rect: { left: number; top: number; width: number; height: number },
) {
  vi.spyOn(element, "getBoundingClientRect").mockReturnValue({
    x: rect.left,
    y: rect.top,
    left: rect.left,
    top: rect.top,
    width: rect.width,
    height: rect.height,
    right: rect.left + rect.width,
    bottom: rect.top + rect.height,
    toJSON: () => rect,
  } as DOMRect);
}

function KeyboardAndWorkspaceHarness() {
  const remoteRef = useRef<WorkbenchRemoteHandle | null>(null);
  const quitRef = useRef<{ id: string | null } | null>(null);
  useWorkbenchKeyboard({
    status: { ready: true, vm_running: true, job: {} },
    busy: false,
    running: true,
    storageRecovery: false,
    remoteRef,
    quitAfterStopRef: quitRef,
    stopAndQuit: async () => {},
    workspaceActive: true,
    browserDrawerOpen: true,
  });
  return (
    <IdeWorkspaceView
      ideStatus={{
        available: true,
        running: true,
        mode: "pure",
        origin: "http://localhost:18444",
        port: 18444,
        active_project: "/host/alpha",
        active_account_id: "default",
      }}
      selectedProject="/host/alpha"
      sidebarCollapsed={false}
      settingsOpen={false}
      ready
      busy={false}
      accounts={[]}
      browserTabs={[
        {
          id: "tab-1",
          kind: "web",
          title: "Docs",
          url: "https://example.com/",
        },
      ]}
      activeBrowserTabId="tab-1"
      remoteRef={remoteRef}
      onOpenProject={vi.fn()}
      onManageAccounts={vi.fn()}
      onOpenSettings={vi.fn()}
      onNotify={vi.fn()}
      onFallbackClipboard={vi.fn()}
    />
  );
}

describe("NativeBrowserView", () => {
  const originalRect = Element.prototype.getBoundingClientRect;
  const originalInnerWidth = window.innerWidth;
  const originalInnerHeight = window.innerHeight;
  let mockCtrl: MockBridgeController;

  beforeEach(() => {
    vi.clearAllMocks();
    useNativeOverlayStore.getState().reset();
    useIdeStore.getState().reset();
    window.cageWindowVisible = true;
    Object.defineProperty(window, "innerWidth", { value: 1280, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: 800, configurable: true });
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });

    mockCtrl = createMockBridge();
    window.ladyboxBrowser = mockCtrl.bridge;

    Element.prototype.getBoundingClientRect = function mockGetBoundingClientRect() {
      if (this.getAttribute("data-testid") === "native-browser-view") {
        return {
          x: 780,
          y: 76,
          left: 780,
          top: 76,
          width: 488,
          height: 716,
          right: 1268,
          bottom: 792,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return originalRect.call(this);
    };
  });

  afterEach(() => {
    Element.prototype.getBoundingClientRect = originalRect;
    Object.defineProperty(window, "innerWidth", { value: originalInnerWidth, configurable: true });
    Object.defineProperty(window, "innerHeight", {
      value: originalInnerHeight,
      configurable: true,
    });
    delete window.ladyboxBrowser;
    delete window.cageWindowVisible;
    useNativeOverlayStore.getState().reset();
    document.documentElement.style.removeProperty("--dh-native-browser-toast-inset-right");
  });

  it("syncs rounded DIP bounds, visibility, toast offset CSS var, and cleans up on unmount", () => {
    const ref = createRef<WorkbenchRemoteHandle>();
    const { rerender, unmount } = render(
      <NativeBrowserView
        ref={ref}
        visible
        slot="ide-drawer"
        zoom={1.1}
        onStatus={vi.fn()}
        onFallback={vi.fn()}
      />,
    );

    expect(mockCtrl.setBounds).toHaveBeenCalledWith({
      x: 780,
      y: 76,
      width: 488,
      height: 716,
      slot: "ide-drawer",
      borderRadius: 0,
    });
    expect(mockCtrl.setVisible).toHaveBeenCalledWith(true);
    expect(mockCtrl.setZoom).toHaveBeenCalledWith(1.1);
    expect(
      document.documentElement.style.getPropertyValue("--dh-native-browser-toast-inset-right"),
    ).toBe("500px");

    ref.current?.openDevTools?.();
    expect(mockCtrl.openDevTools).toHaveBeenCalledTimes(1);

    ref.current?.findInPage?.("claude", { forward: true });
    expect(mockCtrl.findInPage).toHaveBeenCalledWith("claude", { forward: true });

    ref.current?.stopFindInPage?.();
    expect(mockCtrl.stopFindInPage).toHaveBeenCalledTimes(1);

    rerender(
      <NativeBrowserView
        ref={ref}
        visible={false}
        slot="ide-drawer"
        zoom={1.1}
        onStatus={vi.fn()}
        onFallback={vi.fn()}
      />,
    );
    expect(mockCtrl.setVisible).toHaveBeenLastCalledWith(false);
    expect(
      document.documentElement.style.getPropertyValue("--dh-native-browser-toast-inset-right"),
    ).toBe("");

    unmount();
  });

  it("masks with snapshot when Modal mounts, returns focus via blur(), and re-syncs bounds on unmask", async () => {
    const { rerender } = render(
      <MotionRoot reducedMotion="always">
        <NativeBrowserView visible onStatus={vi.fn()} onFallback={vi.fn()} />
      </MotionRoot>,
    );

    expect(mockCtrl.setVisible).toHaveBeenCalledWith(true);
    mockCtrl.setBounds.mockClear();

    rerender(
      <MotionRoot reducedMotion="always">
        <NativeBrowserView visible onStatus={vi.fn()} onFallback={vi.fn()} />
        <Modal title="确认操作" onClose={vi.fn()}>
          <p>弹窗内容</p>
        </Modal>
      </MotionRoot>,
    );

    expect(mockCtrl.blur).toHaveBeenCalled();
    expect(mockCtrl.setMasked).toHaveBeenCalledWith(true, { captureSnapshot: true });

    await waitFor(() => {
      const snap = screen.getByTestId("native-browser-snapshot");
      expect(snap).toHaveAttribute("src", "data:image/jpeg;base64,MOCKSNAP");
    });

    mockCtrl.setBounds.mockClear();
    rerender(
      <MotionRoot reducedMotion="always">
        <NativeBrowserView visible onStatus={vi.fn()} onFallback={vi.fn()} />
      </MotionRoot>,
    );

    await waitFor(() => {
      expect(mockCtrl.setBounds).toHaveBeenCalled();
      expect(mockCtrl.setMasked).toHaveBeenLastCalledWith(false);
      expect(mockCtrl.setVisible).toHaveBeenLastCalledWith(true);
    });
    await waitFor(() => {
      expect(screen.queryByTestId("native-browser-snapshot")).toBeNull();
    });
  });

  it("drops stale async setMasked(true) snapshot when overlay closes before capture resolves (monotonic maskSeq)", async () => {
    let resolveCapture: ((value: NativeBrowserMaskResult) => void) | undefined;
    mockCtrl.setMasked.mockImplementation((masked: boolean) => {
      if (masked) {
        return new Promise<NativeBrowserMaskResult>((resolve) => {
          resolveCapture = resolve;
        });
      }
      return Promise.resolve({ ok: true, snapshot: null });
    });

    const { rerender } = render(
      <NativeBrowserView visible masked={false} onStatus={vi.fn()} onFallback={vi.fn()} />,
    );

    // Open overlay -> starts slow snapshot capture
    rerender(<NativeBrowserView visible masked onStatus={vi.fn()} onFallback={vi.fn()} />);
    expect(mockCtrl.setMasked).toHaveBeenCalledWith(true, { captureSnapshot: true });

    // Close overlay immediately BEFORE capture resolves
    rerender(<NativeBrowserView visible masked={false} onStatus={vi.fn()} onFallback={vi.fn()} />);
    await waitFor(() => {
      expect(mockCtrl.setMasked).toHaveBeenLastCalledWith(false);
    });

    // Now the stale capture resolves late -> MUST be ignored!
    await act(async () => {
      resolveCapture?.({ ok: true, snapshot: "data:image/jpeg;base64,STALE" });
      await Promise.resolve();
    });

    expect(screen.queryByTestId("native-browser-snapshot")).toBeNull();
  });

  it("hides native view BEFORE clearing mask when visible turns false from masked state", () => {
    const callOrder: string[] = [];
    mockCtrl.setVisible.mockImplementation(async (v: boolean) => {
      callOrder.push(`visible:${v}`);
    });
    mockCtrl.setMasked.mockImplementation(async (m: boolean) => {
      callOrder.push(`masked:${m}`);
      return { ok: true, snapshot: null };
    });

    const { rerender } = render(
      <NativeBrowserView visible masked={false} onStatus={vi.fn()} onFallback={vi.fn()} />,
    );
    rerender(<NativeBrowserView visible masked onStatus={vi.fn()} onFallback={vi.fn()} />);
    callOrder.length = 0;

    rerender(<NativeBrowserView visible={false} masked onStatus={vi.fn()} onFallback={vi.fn()} />);
    expect(callOrder[0]).toBe("visible:false");
  });

  it("detects un-registered portaled DOM dialogs overlapping the slot via MutationObserver safety net", async () => {
    render(<NativeBrowserView visible onStatus={vi.fn()} onFallback={vi.fn()} />);
    expect(mockCtrl.setMasked).not.toHaveBeenCalled();

    const strayDialog = document.createElement("div");
    strayDialog.setAttribute("role", "dialog");
    mockElementRect(strayDialog, { left: 820, top: 100, width: 320, height: 260 });
    document.body.append(strayDialog);

    try {
      await waitFor(() => {
        expect(mockCtrl.setMasked).toHaveBeenCalledWith(true, { captureSnapshot: true });
      });
    } finally {
      strayDialog.remove();
    }

    await waitFor(() => {
      expect(mockCtrl.setMasked).toHaveBeenLastCalledWith(false);
    });
  });

  it("ignores non-overlay DOM/style mutations while still catching nested and attribute-toggled overlays", async () => {
    const appShell = document.createElement("div");
    const statusBadge = document.createElement("span");
    statusBadge.className = "tone-badge status-badge";
    appShell.append(statusBadge);
    document.body.append(appShell);

    const querySpy = vi.spyOn(document.body, "querySelectorAll");
    try {
      render(<NativeBrowserView visible onStatus={vi.fn()} onFallback={vi.fn()} />);
      await act(async () => {
        await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
      });
      querySpy.mockClear();

      // High-frequency non-overlay mutations inside app shell must NOT trigger overlay scan/reflow
      statusBadge.style.transform = "translate3d(4px, 0, 0)";
      statusBadge.className = "tone-badge status-badge active";
      const textChild = document.createElement("span");
      textChild.textContent = "12ms";
      statusBadge.append(textChild);
      await act(async () => {
        await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
      });
      expect(querySpy).not.toHaveBeenCalled();

      // Hidden nested dialog mounted inside appShell then revealed via attribute toggle MUST still mask
      const wrapper = document.createElement("div");
      const nestedMenu = document.createElement("div");
      nestedMenu.setAttribute("role", "menu");
      nestedMenu.hidden = true;
      mockElementRect(nestedMenu, { left: 820, top: 100, width: 220, height: 180 });
      wrapper.append(nestedMenu);
      appShell.append(wrapper);

      await act(async () => {
        await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
      });
      expect(mockCtrl.setMasked).not.toHaveBeenCalled();

      nestedMenu.hidden = false;
      await waitFor(() => {
        expect(mockCtrl.setMasked).toHaveBeenCalledWith(true, { captureSnapshot: true });
      });

      wrapper.remove();
      await waitFor(() => {
        expect(mockCtrl.setMasked).toHaveBeenLastCalledWith(false);
      });
    } finally {
      querySpy.mockRestore();
      appShell.remove();
    }
  });

  it("forwards zoom, loading, and fail-closed-blocked bridge state events", () => {
    const onZoomChange = vi.fn();
    const onLoadingChange = vi.fn();
    const onBlockedChange = vi.fn();

    render(
      <NativeBrowserView
        visible
        onZoomChange={onZoomChange}
        onLoadingChange={onLoadingChange}
        onBlockedChange={onBlockedChange}
        onStatus={vi.fn()}
        onFallback={vi.fn()}
      />,
    );

    act(() => {
      mockCtrl.emit({ type: "zoom", zoom: 1.25 });
      mockCtrl.emit({ type: "loading", loading: true });
      mockCtrl.emit({ type: "fail-closed-blocked", blocked: true });
    });

    expect(onZoomChange).toHaveBeenCalledWith(1.25);
    expect(onLoadingChange).toHaveBeenCalledWith(true);
    expect(onBlockedChange).toHaveBeenCalledWith(true);
  });

  it("forwards fail-closed-blocked reason detail and does not clear blocked state across tab switches", () => {
    const onBlockedChange = vi.fn();

    const { rerender } = render(
      <NativeBrowserView
        visible
        tabId="tab-1"
        onBlockedChange={onBlockedChange}
        onStatus={vi.fn()}
        onFallback={vi.fn()}
      />,
    );

    act(() => {
      mockCtrl.emit({
        type: "fail-closed-blocked",
        blocked: true,
        reason: "wake_recheck",
        url: "https://claude.ai/",
      });
    });

    expect(onBlockedChange).toHaveBeenCalledWith(true, {
      reason: "wake_recheck",
      url: "https://claude.ai/",
    });

    onBlockedChange.mockClear();
    rerender(
      <NativeBrowserView
        visible
        tabId="tab-2"
        onBlockedChange={onBlockedChange}
        onStatus={vi.fn()}
        onFallback={vi.fn()}
      />,
    );
    expect(onBlockedChange).not.toHaveBeenCalled();
  });

  it("mounts NativeBrowserView inside IdeWorkspaceView drawer with incognito, DevTools, vertical tabs, and hides VNC settings in host-native mode", async () => {
    useIdeStore.getState().setBrowserDrawerOpen(true);
    const onNewIncognito = vi.fn();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    const { unmount: unmountWorkspace } = render(
      <QueryClientProvider client={client}>
        <MotionRoot reducedMotion="always">
          <IdeWorkspaceView
            ideStatus={{
              available: true,
              running: true,
              mode: "pure",
              origin: "http://localhost:18444",
              port: 18444,
              active_project: "/host/alpha",
              active_account_id: "default",
            }}
            selectedProject="/host/alpha"
            sidebarCollapsed={false}
            settingsOpen={false}
            ready
            busy={false}
            accounts={[]}
            browserTabs={[
              {
                id: "tab-1",
                kind: "web",
                title: "Claude",
                url: "https://claude.ai/",
              },
              {
                id: "tab-2",
                kind: "web",
                title: "OAuth 登录",
                url: "https://claude.ai/login",
                login: true,
              },
            ]}
            browserTabLayout="vertical"
            activeBrowserTabId="tab-1"
            onNewIncognitoBrowserTab={onNewIncognito}
            onOpenProject={vi.fn()}
            onManageAccounts={vi.fn()}
            onOpenSettings={vi.fn()}
            onNotify={vi.fn()}
            onFallbackClipboard={vi.fn()}
          />
        </MotionRoot>
      </QueryClientProvider>,
    );

    expect(screen.getByTestId("native-browser-view")).toBeInTheDocument();
    expect(screen.getByRole("tablist", { name: "侧边浏览器标签页" })).toHaveAttribute(
      "aria-orientation",
      "vertical",
    );
    expect(screen.getByRole("separator", { name: "调整浏览器抽屉宽度" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "新建无痕标签页" }));
    expect(onNewIncognito).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "更多浏览器操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /开发者工具/ }));
    expect(mockCtrl.openDevTools).toHaveBeenCalledTimes(1);
    unmountWorkspace();

    // SettingsPanel hides VNC-only display switches in host-native mode.
    const currentSettings: SettingsValues = {
      keyboard: "mac",
      clock_12_hour: false,
      balanced_display: true,
      lock_standard_resolution: true,
    };
    render(
      <QueryClientProvider client={client}>
        <MotionRoot reducedMotion="always">
          <SettingsPanel
            current={currentSettings}
            status={{ ready: true, vm_running: true, browser_mode: "host-native", job: {} }}
            onClose={vi.fn()}
            onSaved={vi.fn()}
            onConfirm={vi.fn(async () => true)}
          />
        </MotionRoot>
      </QueryClientProvider>,
    );

    expect(screen.queryByRole("switch", { name: "优先流畅" })).toBeNull();
    expect(screen.queryByRole("switch", { name: "锁定标准显示器分辨率" })).toBeNull();
  });

  it("masks during drawer drag-resize, persists resized width, supports find-in-page, and handles focusAddressBar", async () => {
    useIdeStore.getState().setBrowserDrawerOpen(true);
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    render(
      <QueryClientProvider client={client}>
        <MotionRoot reducedMotion="always">
          <KeyboardAndWorkspaceHarness />
        </MotionRoot>
      </QueryClientProvider>,
    );

    // 1. Full-width <-> split view mode transitions NativeBrowserView slot between "main" and "ide-drawer"
    expect(screen.getByTestId("native-browser-view")).toHaveAttribute("data-slot", "ide-drawer");
    fireEvent.click(screen.getByRole("button", { name: "更多浏览器操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "全幅展开浏览器" }));
    expect(screen.getByTestId("native-browser-view")).toHaveAttribute("data-slot", "main");
    fireEvent.click(screen.getByRole("button", { name: "更多浏览器操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "与工作区分屏对照" }));
    expect(screen.getByTestId("native-browser-view")).toHaveAttribute("data-slot", "ide-drawer");

    // 2. Drag-resize masks NativeBrowserView during drag and persists width on pointerUp
    const separator = screen.getByRole("separator", { name: "调整浏览器抽屉宽度" });
    fireEvent.pointerDown(separator, { button: 0, clientX: 800, pointerId: 1 });
    expect(mockCtrl.setMasked).toHaveBeenCalledWith(true, { captureSnapshot: true });

    fireEvent.pointerMove(separator, { clientX: 700, pointerId: 1 });
    fireEvent.pointerUp(separator, { clientX: 700, pointerId: 1 });
    expect(useIdeStore.getState().browserDrawerWidth).toBe(DEFAULT_BROWSER_DRAWER_WIDTH + 100);
    await waitFor(() => {
      expect(mockCtrl.setMasked).toHaveBeenLastCalledWith(false);
    });

    // Double-click restores default width
    fireEvent.doubleClick(separator);
    expect(useIdeStore.getState().browserDrawerWidth).toBe(DEFAULT_BROWSER_DRAWER_WIDTH);

    // 2. focusAddressBar menu action returns focus from native browser to drawer address input
    mockCtrl.blur.mockClear();
    await act(async () => {
      await window.cageWorkbenchAction?.("focusAddressBar");
    });
    expect(mockCtrl.blur).toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByLabelText("抽屉浏览器地址栏"));

    // 3. Find-in-page bar triggers bridge findInPage and stopFindInPage on Escape
    await act(async () => {
      await window.cageWorkbenchAction?.("findInPage");
    });
    const findInput = screen.getByLabelText("查找网页内容");
    fireEvent.change(findInput, { target: { value: "ladybox" } });
    expect(mockCtrl.findInPage).toHaveBeenCalledWith("ladybox", {
      forward: true,
      findNext: false,
    });
    fireEvent.keyDown(findInput, { key: "Enter" });
    expect(mockCtrl.findInPage).toHaveBeenCalledWith("ladybox", {
      forward: true,
      findNext: true,
    });
    fireEvent.keyDown(findInput, { key: "Escape" });
    expect(mockCtrl.stopFindInPage).toHaveBeenCalled();
    expect(screen.queryByLabelText("查找网页内容")).toBeNull();
  });

  it("hides VNC-only settings in SettingsSearch, honors host-native vibrancy without IME flag, and adapts browser capabilities", () => {
    // 1. Vibrancy activates from ladyboxBrowser without setting cageNativeIMEAvailable
    delete document.documentElement.dataset.nativeVibrancy;
    applyAppearanceToDocument(defaultAppearance, false, false, document);
    expect(document.documentElement.dataset.nativeVibrancy).toBe("true");

    // 2. SettingsSearch omits VNC-only display items when hostNativeBrowser is true
    render(<SettingsSearch hostNativeBrowser onSelect={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: /搜索设置/ }));
    const searchBox = screen.getByTestId("settings-search-input");
    fireEvent.change(searchBox, { target: { value: "优先流畅" } });
    expect(screen.queryByText("优先流畅")).toBeNull();
    fireEvent.change(searchBox, { target: { value: "1920" } });
    expect(screen.queryByText("锁定标准显示器分辨率（1920×1080）")).toBeNull();

    // 3. BrowserSettingsPage hides unsupported internal chrome:// links when capabilities.internalPages is false
    useWorkspaceStore.getState().setBrowser({
      tabs: [{ id: "t1", kind: "web", url: "https://example.com" }],
      capabilities: { mode: "host-native", internalPages: false, extensions: false },
    });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <BrowserSettingsPage
          tab={{ id: "t1", kind: "browser-settings", url: "ladybox://settings#privacy" }}
          tabs={[{ id: "t1", kind: "web", url: "https://example.com" }]}
          layout="horizontal"
          onLayoutChange={vi.fn()}
          onSaved={vi.fn()}
          onInternal={vi.fn()}
          onOpenPage={vi.fn()}
          onConfirm={vi.fn(async () => true)}
        />
      </QueryClientProvider>,
    );
    expect(screen.queryByRole("button", { name: "网站权限" })).toBeNull();
    expect(screen.queryByRole("button", { name: "清除普通会话浏览数据" })).toBeNull();
  });

  it("auto-opens browser drawer on Control WS secure_login_state, hides NativeBrowserView, and closes back to daily browser", async () => {
    const apiSpy = vi.mocked(api);
    apiSpy.mockImplementation(async (path: string) => {
      if (path === "/browser/secure-login/close") {
        return { active: false, phase: "idle", engine: "", account_id: "" };
      }
      return {};
    });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    expect(useIdeStore.getState().browserDrawerOpen).toBe(false);

    render(
      <QueryClientProvider client={client}>
        <MotionRoot reducedMotion="always">
          <IdeWorkspaceView
            ideStatus={{
              available: true,
              running: true,
              mode: "pure",
              origin: "http://localhost:18444",
              port: 18444,
              active_project: "/host/alpha",
              active_account_id: "default",
            }}
            selectedProject="/host/alpha"
            sidebarCollapsed={false}
            settingsOpen={false}
            ready
            busy={false}
            accounts={[]}
            browserTabs={[
              {
                id: "tab-1",
                kind: "web",
                title: "Claude",
                url: "https://claude.ai/",
              },
            ]}
            activeBrowserTabId="tab-1"
            onOpenProject={vi.fn()}
            onManageAccounts={vi.fn()}
            onOpenSettings={vi.fn()}
            onNotify={vi.fn()}
            onFallbackClipboard={vi.fn()}
          />
        </MotionRoot>
      </QueryClientProvider>,
    );

    expect(screen.queryByTestId("secure-login-status-bar")).toBeNull();

    // Backend pushes Control WS secure_login_state for Claude CLI OAuth
    act(() => {
      dispatchControlEnvelope(
        {
          seq: 42,
          type: "secure_login_state",
          timestamp: "2026-12-18T11:05:00Z",
          payload: {
            active: true,
            phase: "starting",
            engine: "firefox",
            account_id: "default",
            source: "oauth",
          },
        },
        client,
      );
    });

    await waitFor(() => {
      expect(useIdeStore.getState().browserDrawerOpen).toBe(true);
      expect(screen.getByTestId("secure-login-status-bar")).toHaveTextContent(
        "正在准备安全登录舱…",
      );
    });
    expect(screen.queryByTestId("native-browser-view")).toBeNull();

    // User clicks "返回日常浏览器" -> calls POST /browser/secure-login/close and restores NativeBrowserView
    fireEvent.click(screen.getByRole("button", { name: "返回日常浏览器" }));
    await waitFor(() => {
      expect(apiSpy).toHaveBeenCalledWith(
        "/browser/secure-login/close",
        { stop_display: true },
        "POST",
        {},
        undefined,
      );
      expect(screen.getByTestId("native-browser-view")).toBeInTheDocument();
    });
  });
});
