import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connectDisplay, framePoint, viewportSize } from "./browser-session";
import type { DisplayState } from "./types";

describe("mobile-cli browser-session helpers", () => {
  const originalResizeObserver = globalThis.ResizeObserver;
  const originalImage = globalThis.Image;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    globalThis.Image = class {
      src = "";
      decode() {
        return Promise.resolve();
      }
    } as unknown as typeof Image;
  });

  afterEach(() => {
    globalThis.ResizeObserver = originalResizeObserver;
    globalThis.Image = originalImage;
    globalThis.fetch = originalFetch;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("clamps viewport dimensions to supported bounds", () => {
    expect(viewportSize({ clientWidth: 100, clientHeight: 80 })).toEqual({
      width: 240,
      height: 160,
    });
    expect(viewportSize({ clientWidth: 390, clientHeight: 844 })).toEqual({
      width: 390,
      height: 844,
    });
    expect(viewportSize({ clientWidth: 2000, clientHeight: 2400 })).toEqual({
      width: 1440,
      height: 1600,
    });
  });

  it("maps client coordinates to frame coordinates and rejects out-of-bounds points", () => {
    const rect = { left: 10, top: 20, width: 400, height: 400 };
    const frame = { width: 800, height: 400 };
    // scale = 0.5 -> rendered box is 400x200 centered vertically (top offset 100 -> y=120..320)
    expect(framePoint(rect, frame, 10, 120)).toEqual({ x: 0, y: 0, scale: 0.5 });
    expect(framePoint(rect, frame, 210, 220)).toEqual({ x: 400, y: 200, scale: 0.5 });
    expect(framePoint(rect, frame, 210, 50)).toBeNull();
    expect(framePoint(rect, frame, 5, 220)).toBeNull();
  });

  it("opens a remote browser display, decodes frames, sends actions, and closes cleanly", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/open")) {
        return new Response(
          JSON.stringify({ id: "disp-1", action_frame: true, home_notice: "已打开主页" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/frame")) {
        return new Response(
          JSON.stringify({
            id: "disp-1",
            image: "AQID",
            document: "doc-1",
            width: 390,
            height: 700,
            url: "about:blank",
            title: "新标签页",
            focus: "input-1",
            frame_tag: "0123456789abcdef0123456789abcdef",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/action")) {
        const body = JSON.parse(String(init?.body || "{}"));
        expect(body.return_frame).toBe(true);
        return new Response(
          JSON.stringify({
            id: "disp-1",
            image: "BAUG",
            document: "doc-2",
            width: 390,
            height: 700,
            url: "https://example.com/",
            title: "Example",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    globalThis.fetch = fetchMock as typeof fetch;

    const stage = { clientWidth: 390, clientHeight: 700 } as HTMLElement;
    const states: DisplayState[] = [];
    const session = connectDisplay(
      stage,
      (next) => states.push(next),
      "disp-1",
      true,
      "browser",
      "https://example.com/",
    );

    await vi.waitFor(() => {
      expect(states.some((s) => s.frame?.document === "doc-1")).toBe(true);
    });
    const lastState = states.at(-1);
    expect(lastState?.homeNotice).toBe("已打开主页");
    expect(session.canSend(lastState?.frame, "input-1")).toBe(true);

    const navigated = await session.navigate("https://example.com/");
    expect(navigated).toBe(true);
    await vi.waitFor(() => {
      expect(states.some((s) => s.frame?.url === "https://example.com/")).toBe(true);
    });

    session.close();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/mobile/browser/disp-1/close",
      expect.objectContaining({ method: "POST", keepalive: true }),
    );
  });
});
