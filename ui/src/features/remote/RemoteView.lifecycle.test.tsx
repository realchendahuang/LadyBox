import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { apiMock, rfbInstances, capturedInputOptions } = vi.hoisted(() => ({
  apiMock: vi.fn(),
  rfbInstances: [] as FakeRFBInstance[],
  capturedInputOptions: [] as Array<Record<string, unknown>>,
}));

interface FakeRFBInstance {
  container: HTMLElement;
  url: string;
  options: Record<string, unknown>;
  canvas: HTMLCanvasElement;
  scaleViewport: boolean;
  resizeSession: boolean;
  background: string;
  qualityLevel: number;
  compressionLevel: number;
  disconnected: boolean;
  continuousUpdatesCalls: boolean[];
  disconnect: ReturnType<typeof vi.fn>;
  setContinuousUpdates: ReturnType<typeof vi.fn>;
  focus: ReturnType<typeof vi.fn>;
  sendKey: ReturnType<typeof vi.fn>;
  cageSetKeyboardTarget: ReturnType<typeof vi.fn>;
  cageRunInput: ReturnType<typeof vi.fn>;
  cagePasteContent: ReturnType<typeof vi.fn>;
  cagePasteText: ReturnType<typeof vi.fn>;
  emit: (type: string, detail?: Record<string, unknown>) => void;
}

vi.mock("../../../.generated/novnc/core/rfb.js", () => {
  class MockRFB extends EventTarget {
    container: HTMLElement;
    url: string;
    options: Record<string, unknown>;
    canvas: HTMLCanvasElement;
    scaleViewport = false;
    resizeSession = false;
    background = "";
    qualityLevel = 6;
    compressionLevel = 2;
    disconnected = false;
    continuousUpdatesCalls: boolean[] = [];

    disconnect = vi.fn(() => {
      this.disconnected = true;
      this.canvas.remove();
    });

    setContinuousUpdates = vi.fn((enabled: boolean) => {
      this.continuousUpdatesCalls.push(enabled);
    });

    focus = vi.fn();
    sendKey = vi.fn();
    cageSetKeyboardTarget = vi.fn();
    cageRunInput = vi.fn((fn: () => unknown) => Promise.resolve(fn()));
    cagePasteContent = vi.fn(() => Promise.resolve());
    cagePasteText = vi.fn(() => Promise.resolve());

    constructor(container: HTMLElement, url: string, options: Record<string, unknown> = {}) {
      super();
      this.container = container;
      this.url = url;
      this.options = options;
      this.canvas = container.ownerDocument.createElement("canvas");
      this.canvas.width = 1440;
      this.canvas.height = 900;
      container.appendChild(this.canvas);
      rfbInstances.push(this as unknown as FakeRFBInstance);
    }

    emit(type: string, detail: Record<string, unknown> = {}) {
      this.dispatchEvent(new CustomEvent(type, { detail }));
    }
  }

  return { default: MockRFB };
});

vi.mock("../../api", () => ({
  api: (...args: unknown[]) => apiMock(...args),
}));

vi.mock("../../client-context", () => ({
  runtimeSocketURL: (path: string) => `ws://127.0.0.1:17777/api${path}`,
}));

vi.mock("../../remote-input", () => ({
  installRemoteInput: (_transport: unknown, _container: unknown, opts: Record<string, unknown>) => {
    capturedInputOptions.push(opts);
    return {
      dispose: vi.fn(),
      cancelCopy: vi.fn(),
      focused: () => false,
      edit: () => false,
      copy: () => Promise.resolve(),
      receiveCopy: () => Promise.resolve(),
      readAndPaste: () => Promise.resolve(),
      paste: vi.fn(),
      text: () => "",
    };
  },
}));

import { MotionRoot } from "../../motion";
import { RemoteView, WINDOW_BACKGROUND_KEEPALIVE_MS } from "./RemoteView";

function setHostWindowVisible(nextVisible: boolean): void {
  window.cageWindowVisible = nextVisible;
  window.dispatchEvent(new Event("cage-window-visibility"));
}

describe("RemoteView two-tier window switch recovery and deep background release", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    rfbInstances.length = 0;
    capturedInputOptions.length = 0;
    apiMock.mockReset();
    window.cageWindowVisible = true;
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      configurable: true,
      value: vi.fn((query: string) => ({
        matches: false,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });
    globalThis.ResizeObserver ??= class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    apiMock.mockImplementation((path: string) => {
      if (path === "/vnc-credentials") {
        return Promise.resolve({
          password: "secret",
          display_scale: 2,
          dynamic_scale: false,
          pixel_wheel: true,
        });
      }
      if (path === "/browser/resize") {
        return Promise.resolve({ scale: 2 });
      }
      return Promise.resolve({});
    });
  });

  afterEach(() => {
    cleanup();
    delete window.cageWindowVisible;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("keeps VNC socket and canvas alive with 0ms flicker-free resume during <15s Cmd+Tab switches", async () => {
    render(
      <MotionRoot reducedMotion="never">
        <RemoteView visible={true} onStatus={vi.fn()} onFallback={vi.fn()} />
      </MotionRoot>,
    );

    expect(screen.getByText("正在连接画面")).toBeTruthy();

    await act(async () => {
      await Promise.resolve();
    });
    expect(rfbInstances).toHaveLength(1);
    const firstClient = rfbInstances[0];
    if (!firstClient) throw new Error("expected first RFB client");

    act(() => {
      firstClient.emit("connect");
    });
    expect(screen.queryByText("正在连接画面")).toBeNull();

    // Short Cmd+Tab away: immediately pauses continuous frame encoding without disconnecting WS or canvas.
    act(() => {
      setHostWindowVisible(false);
    });
    expect(firstClient.disconnect).not.toHaveBeenCalled();
    expect(firstClient.continuousUpdatesCalls).toEqual([false]);
    expect(firstClient.canvas.isConnected).toBe(true);

    // Stay hidden for 10s (< 15s threshold): still connected.
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(firstClient.disconnect).not.toHaveBeenCalled();

    // Cmd+Tab back at 10s: 0ms instant resume, zero reconnect, zero "正在连接画面" overlay flicker.
    act(() => {
      setHostWindowVisible(true);
    });
    expect(rfbInstances).toHaveLength(1);
    expect(firstClient.disconnect).not.toHaveBeenCalled();
    expect(firstClient.continuousUpdatesCalls).toEqual([false, true]);
    expect(screen.queryByText("正在连接画面")).toBeNull();

    // Verify the cancelled 15s timer does not fire later after returning to foreground.
    act(() => {
      vi.advanceTimersByTime(WINDOW_BACKGROUND_KEEPALIVE_MS + 5_000);
    });
    expect(firstClient.disconnect).not.toHaveBeenCalled();
  });

  it("cleanly disconnects VNC lease after >=15s deep background and reconnects when visible again", async () => {
    render(
      <MotionRoot reducedMotion="always">
        <RemoteView visible={true} onStatus={vi.fn()} onFallback={vi.fn()} />
      </MotionRoot>,
    );

    // Under reducedMotion="always", the connecting icon never spins infinitely.
    const heading = screen.getByText("正在连接画面");
    const icon = heading.parentElement?.querySelector("svg");
    expect(icon?.getAttribute("class") ?? "").not.toContain("spin");

    await act(async () => {
      await Promise.resolve();
    });
    expect(rfbInstances).toHaveLength(1);
    const firstClient = rfbInstances[0];
    if (!firstClient) throw new Error("expected first RFB client");

    act(() => {
      firstClient.emit("connect");
    });

    act(() => {
      setHostWindowVisible(false);
    });
    expect(firstClient.continuousUpdatesCalls).toEqual([false]);
    expect(firstClient.disconnect).not.toHaveBeenCalled();

    // Advance past 15s deep-background lease release timer.
    act(() => {
      vi.advanceTimersByTime(WINDOW_BACKGROUND_KEEPALIVE_MS);
    });
    expect(firstClient.disconnect).toHaveBeenCalledTimes(1);

    // Returning to foreground establishes a fresh VNC session and preserves error/reconnect UI contracts.
    await act(async () => {
      setHostWindowVisible(true);
      await Promise.resolve();
    });
    expect(rfbInstances).toHaveLength(2);
    const secondClient = rfbInstances[1];
    if (!secondClient) throw new Error("expected second RFB client");

    act(() => {
      secondClient.emit("disconnect");
    });
    expect(screen.getByText("画面连接已断开")).toBeTruthy();
    const retryBtn = screen.getByRole("button", { name: "重新连接画面" });
    await act(async () => {
      fireEvent.click(retryBtn);
      await Promise.resolve();
    });
    expect(rfbInstances).toHaveLength(3);
  });

  it("shows captured snapshot and suppresses overlay on the very first frame when returning after >=15s", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation((() => ({
      drawImage: vi.fn(),
    })) as unknown as typeof HTMLCanvasElement.prototype.getContext);

    const { container } = render(
      <MotionRoot reducedMotion="never">
        <RemoteView visible={true} onStatus={vi.fn()} onFallback={vi.fn()} />
      </MotionRoot>,
    );

    await act(async () => {
      await Promise.resolve();
    });
    const firstClient = rfbInstances[0];
    if (!firstClient) throw new Error("expected first RFB client");
    act(() => {
      firstClient.emit("connect");
    });

    // Enter deep background >= 15s: snapshot is captured and session is released.
    act(() => {
      setHostWindowVisible(false);
    });
    act(() => {
      vi.advanceTimersByTime(WINDOW_BACKGROUND_KEEPALIVE_MS);
    });
    expect(firstClient.disconnect).toHaveBeenCalledTimes(1);

    // Synchronously check the immediate render upon returning to foreground (before async VNC reconnect resolves).
    act(() => {
      setHostWindowVisible(true);
    });
    const snapshotContainer = container.querySelector(".remote-canvas-snapshot");
    const overlay = container.querySelector(".view-overlay");
    expect(snapshotContainer?.className ?? "").not.toContain("hidden");
    expect(snapshotContainer?.querySelector("canvas")).not.toBeNull();
    expect(overlay?.className ?? "").toContain("opacity-0");
  });

  it("uses secure-login VNC credentials, skips Chromium CDP hooks, and resizes via resizeEndpoint in secureLoginMode", async () => {
    apiMock.mockImplementation((path: string) => {
      if (path === "/vnc-credentials?mode=secure-login") {
        return Promise.resolve({
          password: "pod-secret",
          display_scale: 1,
          dynamic_scale: false,
          pixel_wheel: true,
        });
      }
      if (path === "/browser/secure-login/resize") {
        return Promise.resolve({ ok: true, width: 1024, height: 768 });
      }
      return Promise.resolve({});
    });

    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      width: 1024,
      height: 768,
      right: 1024,
      bottom: 768,
      toJSON: () => ({}),
    } as DOMRect);

    const { container } = render(
      <MotionRoot reducedMotion="always">
        <RemoteView
          visible={true}
          secureLoginMode={true}
          resizeEndpoint="/api/browser/secure-login/resize"
          onStatus={vi.fn()}
          onFallback={vi.fn()}
        />
      </MotionRoot>,
    );

    await act(async () => {
      await Promise.resolve();
    });

    expect(apiMock).toHaveBeenCalledWith("/vnc-credentials?mode=secure-login");
    expect(container.querySelector('[data-secure-login="true"]')).not.toBeNull();
    expect(rfbInstances).toHaveLength(1);
    const client = rfbInstances[0];
    if (!client) throw new Error("expected RFB client");
    expect(client.options.cageWheelSink).toBeUndefined();

    await act(async () => {
      client.emit("connect");
      vi.advanceTimersByTime(500);
      await Promise.resolve();
    });

    const inputOpts = capturedInputOptions.at(-1);
    expect(inputOpts).toBeDefined();
    expect(inputOpts?.setCopyContext).toBeUndefined();
    expect(inputOpts?.copyText).toBeUndefined();
    expect(inputOpts?.insertComposition).toBeNull();
    expect(inputOpts?.caretRect).toBeNull();

    // insertText uses native RFB paste instead of Chromium /browser/insert-text
    const insertText = inputOpts?.insertText as ((text: string) => Promise<unknown>) | undefined;
    await act(async () => {
      await insertText?.("hello@example.com");
    });
    expect(client.cagePasteText).toHaveBeenCalledWith("hello@example.com");
    expect(apiMock).not.toHaveBeenCalledWith("/browser/insert-text", expect.anything());
    expect(apiMock).not.toHaveBeenCalledWith("/browser/copy-context", expect.anything());
    expect(apiMock).not.toHaveBeenCalledWith("/browser/resize", expect.anything());
    expect(apiMock).toHaveBeenCalledWith(
      "/browser/secure-login/resize",
      expect.objectContaining({ width: expect.any(Number), height: expect.any(Number) }),
    );
  });
});
