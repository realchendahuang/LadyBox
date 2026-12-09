import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MotionRoot } from "../../motion";
import {
  getToneLiquidEngine,
  isToneLiquidOpticsRestricted,
  isToneLiquidReducedMotion,
  isToneLiquidWindowHidden,
  type ToneLiquidView,
} from "./glass";
import {
  formatToneNumber,
  ToneFluidPill,
  ToneFluidTabs,
  ToneFluidToolbar,
  ToneGlassBar,
  ToneGlassSurface,
  ToneKbd,
  TonePortal,
  ToneProgressiveBlur,
} from "./index";

function TabsHarness() {
  const [val, setVal] = useState<"nodes" | "disabled" | "sources">("nodes");
  return (
    <MotionRoot reducedMotion="always">
      <ToneFluidTabs
        ariaLabel="代理分段"
        value={val}
        onChange={setVal}
        options={[
          { value: "nodes", label: "节点" },
          { value: "disabled", label: "不可用", disabled: true },
          { value: "sources", label: "订阅" },
        ]}
      />
    </MotionRoot>
  );
}

describe("Tone UI v12 Liquid Glass & Fluid primitives", () => {
  afterEach(() => {
    delete document.documentElement.dataset.windowVisible;
    delete document.documentElement.dataset.reducedMotion;
    delete (globalThis as Record<string, unknown>).__toneLiquidEngineV2__;
    vi.restoreAllMocks();
  });

  it("prevents nested glass-on-glass and respects explicit solid fallback", () => {
    render(
      <ToneGlassSurface data-testid="outer-glass" variant="elevated">
        <ToneGlassBar data-testid="nested-bar">顶部</ToneGlassBar>
        <ToneGlassSurface data-testid="nested-glass">内层</ToneGlassSurface>
        <ToneProgressiveBlur data-testid="nested-blur" edge="top" />
      </ToneGlassSurface>,
    );

    const outer = screen.getByTestId("outer-glass");
    const nestedBar = screen.getByTestId("nested-bar");
    const nestedGlass = screen.getByTestId("nested-glass");
    const nestedBlur = screen.getByTestId("nested-blur");

    expect(outer).toHaveAttribute("data-tone-glass-surface", "true");
    expect(nestedBar).toHaveAttribute("data-tone-surface", "solid");
    expect(nestedGlass).toHaveAttribute("data-tone-surface", "solid");
    expect(nestedBlur).toHaveAttribute("data-tone-surface", "solid");
    expect(nestedBlur.querySelector('[data-tone-progressive-blur-layer="true"]')).toBeNull();
  });

  it("renders multi-stop progressive edge blur when outside glass", () => {
    render(<ToneProgressiveBlur data-testid="top-blur" edge="top" layers={4} />);
    const blur = screen.getByTestId("top-blur");
    expect(blur).not.toHaveAttribute("data-tone-surface", "solid");
    expect(blur.querySelectorAll('[data-tone-progressive-blur-layer="true"]')).toHaveLength(5);
  });

  it("supports keyboard arrow/Home/End navigation and disabled skipping in ToneFluidTabs", () => {
    render(<TabsHarness />);
    const nodesTab = screen.getByRole("tab", { name: "节点" });
    const sourcesTab = screen.getByRole("tab", { name: "订阅" });
    expect(nodesTab).toHaveAttribute("aria-selected", "true");

    fireEvent.keyDown(nodesTab, { key: "ArrowRight" });
    expect(sourcesTab).toHaveAttribute("aria-selected", "true");
    expect(document.activeElement).toBe(sourcesTab);

    fireEvent.keyDown(sourcesTab, { key: "Home" });
    expect(nodesTab).toHaveAttribute("aria-selected", "true");
  });

  it("renders ToneFluidPill, ToneFluidToolbar, TonePortal, ToneKbd, and formatToneNumber cleanly", () => {
    const onClear = vi.fn();
    const { container } = render(
      <MotionRoot reducedMotion="always">
        <ToneFluidPill active surface="primary">
          运行中
        </ToneFluidPill>
        <ToneFluidToolbar open count={3} label="已选" onClear={onClear}>
          <ToneKbd>⌘K</ToneKbd>
        </ToneFluidToolbar>
        <TonePortal>
          <div data-testid="portaled-node">浮层内容</div>
        </TonePortal>
      </MotionRoot>,
    );

    expect(screen.getByText("运行中")).toBeInTheDocument();
    expect(screen.getByText("3")).toBeInTheDocument();
    expect(screen.getByText("⌘K").tagName).toBe("KBD");
    const portaled = screen.getByTestId("portaled-node");
    expect(container.contains(portaled)).toBe(false);
    expect(document.body.contains(portaled)).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    expect(onClear).toHaveBeenCalledTimes(1);

    expect(formatToneNumber(-42)).toBe("\u221242");
    expect(formatToneNumber(null)).toBe("—");
  });

  it("honors in-app dataset.reducedMotion and pauses WebGL2 liquid engine rAF/observers when backgrounded (P1-9)", async () => {
    let osReducedMotion = false;
    const prevMatchMedia = window.matchMedia;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn((query: string) => ({
        matches: query === "(prefers-reduced-motion: reduce)" ? osReducedMotion : false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });

    // 1. In-app dataset.reducedMotion overrides OS prefers-reduced-motion
    expect(isToneLiquidReducedMotion()).toBe(false);
    document.documentElement.dataset.reducedMotion = "true";
    expect(isToneLiquidReducedMotion()).toBe(true);
    osReducedMotion = true;
    document.documentElement.dataset.reducedMotion = "false";
    expect(isToneLiquidReducedMotion()).toBe(false);
    delete document.documentElement.dataset.reducedMotion;
    expect(isToneLiquidReducedMotion()).toBe(true);
    osReducedMotion = false;

    // 2. Window visibility helper & optics restriction react to dataset.windowVisible and document.hidden
    expect(isToneLiquidWindowHidden()).toBe(false);
    document.documentElement.dataset.windowVisible = "false";
    expect(isToneLiquidWindowHidden()).toBe(true);
    expect(isToneLiquidOpticsRestricted()).toBe(true);
    document.documentElement.dataset.windowVisible = "true";
    expect(isToneLiquidWindowHidden()).toBe(false);

    // 3. Stub WebGL2 + 2D context so singleton engine boots in jsdom and verify wake/frame/observer gating
    const fakeGlTarget: Record<string, unknown> = {
      VERTEX_SHADER: 0x8b31,
      FRAGMENT_SHADER: 0x8b30,
      LINK_STATUS: 0x8b82,
      ARRAY_BUFFER: 0x8892,
      STATIC_DRAW: 0x88e4,
      FLOAT: 0x1406,
      TEXTURE_2D: 0x0de1,
      TEXTURE0: 0x84c0,
      RGBA: 0x1908,
      UNSIGNED_BYTE: 0x1401,
      UNPACK_FLIP_Y_WEBGL: 0x9240,
      TEXTURE_MIN_FILTER: 0x2801,
      TEXTURE_MAG_FILTER: 0x2800,
      TEXTURE_WRAP_S: 0x2802,
      TEXTURE_WRAP_T: 0x2803,
      LINEAR: 0x2601,
      LINEAR_MIPMAP_LINEAR: 0x2703,
      CLAMP_TO_EDGE: 0x812f,
      createShader: () => ({}),
      createProgram: () => ({}),
      getProgramParameter: () => true,
      createBuffer: () => ({}),
      getAttribLocation: () => 0,
      getUniformLocation: () => ({}),
      createTexture: () => ({}),
    };
    const fakeGl = new Proxy(fakeGlTarget, {
      get(target, prop) {
        if (typeof prop === "string" && prop in target) return target[prop];
        return vi.fn();
      },
    });
    const fake2d = {
      clearRect: vi.fn(),
      fillRect: vi.fn(),
      drawImage: vi.fn(),
      getImageData: () => ({ data: new Uint8ClampedArray([255, 255, 255, 255]) }),
      fillStyle: "",
    };
    const getContextSpy = vi
      .spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockImplementation((kind: string) => {
        if (kind === "webgl2") return fakeGl as unknown as WebGL2RenderingContext;
        if (kind === "2d") return fake2d as unknown as CanvasRenderingContext2D;
        return null;
      });

    let rafSeq = 0;
    const rafCallbacks = new Map<number, FrameRequestCallback>();
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafSeq += 1;
      rafCallbacks.set(rafSeq, cb);
      return rafSeq;
    });
    const cafSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      rafCallbacks.delete(id);
    });

    try {
      const engine = getToneLiquidEngine();
      expect(engine).not.toBeNull();

      const steppedWith: boolean[] = [];
      const hostCanvas = document.createElement("canvas");
      const view: ToneLiquidView = {
        canvas: hostCanvas,
        ctx: fake2d as unknown as CanvasRenderingContext2D,
        visible: false,
        dirty: true,
        step: (_dt, reduced) => {
          steppedWith.push(reduced);
          return false;
        },
        lens: () => null,
        lost: vi.fn(),
      };
      engine?.add(view);
      expect(rafSpy).toHaveBeenCalledTimes(1);

      // Enable in-app reducedMotion (OS prefers-reduced-motion is still false!) -> frame passes still=true
      document.documentElement.dataset.reducedMotion = "true";
      const firstCb = [...rafCallbacks.values()][0];
      rafCallbacks.clear();
      firstCb?.(16);
      expect(steppedWith).toEqual([true]);

      // Schedule a frame then transition windowVisible="false" -> active rAF is cancelled and future wake/events do nothing
      engine?.wake();
      expect(rafCallbacks.size).toBe(1);
      rafSpy.mockClear();
      cafSpy.mockClear();

      document.documentElement.dataset.windowVisible = "false";
      await Promise.resolve();
      expect(cafSpy).toHaveBeenCalledTimes(1);
      expect(rafCallbacks.size).toBe(0);

      // While backgrounded: wake(), resize, keydown, and theme mutations must schedule ZERO rAF frames
      engine?.wake();
      window.dispatchEvent(new Event("resize"));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
      document.documentElement.setAttribute("data-theme", "dark");
      await Promise.resolve();
      expect(rafSpy).not.toHaveBeenCalled();

      // Returning to foreground reconnects observers and schedules a single refresh frame
      document.documentElement.dataset.windowVisible = "true";
      await Promise.resolve();
      expect(rafSpy).toHaveBeenCalledTimes(1);

      // Transitioning document.hidden=true via visibilitychange also cancels rAF & blocks wake
      rafSpy.mockClear();
      cafSpy.mockClear();
      Object.defineProperty(document, "hidden", { configurable: true, value: true });
      document.dispatchEvent(new Event("visibilitychange"));
      expect(cafSpy).toHaveBeenCalledTimes(1);
      engine?.wake();
      expect(rafSpy).not.toHaveBeenCalled();

      // Restoring document.hidden=false resumes cleanly
      Object.defineProperty(document, "hidden", { configurable: true, value: false });
      document.dispatchEvent(new Event("visibilitychange"));
      expect(rafSpy).toHaveBeenCalledTimes(1);

      engine?.remove(view);
    } finally {
      Object.defineProperty(document, "hidden", { configurable: true, value: false });
      getContextSpy.mockRestore();
      rafSpy.mockRestore();
      cafSpy.mockRestore();
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        writable: true,
        value: prevMatchMedia,
      });
    }
  });
});
