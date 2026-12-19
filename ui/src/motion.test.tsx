import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const { animateMock } = vi.hoisted(() => ({
  animateMock: vi.fn(),
}));

vi.mock("motion", async (importOriginal) => {
  const actual = await importOriginal<typeof import("motion")>();
  return {
    ...actual,
    animate: (...args: unknown[]) => animateMock(...args),
  };
});

import {
  AnimatedPill,
  AnimatedView,
  isReducedMotionActive,
  MotionRoot,
  type ReducedMotionMode,
  reducedMotionMode,
  resolveToneTransition,
  TONE_DURATIONS,
  TONE_EASE_EXIT,
  TONE_EXIT_TRANSITION,
  TONE_INSTANT_TRANSITION,
  TONE_PRESS,
  TONE_REDUCED_TRANSITION,
  TONE_SPRING_SNAPPY,
  toneStaggerDelay,
  useGlassGlint,
  useReducedMotionActive,
} from "./motion";

interface MockMediaQueryList {
  matches: boolean;
  media: string;
  listeners: Set<() => void>;
  addEventListener: (type: string, listener: () => void) => void;
  removeEventListener: (type: string, listener: () => void) => void;
  dispatchChange: (nextMatches: boolean) => void;
}

function installReducedMotionMedia(initialMatches: boolean): MockMediaQueryList {
  const listeners = new Set<() => void>();
  const mql: MockMediaQueryList = {
    matches: initialMatches,
    media: "(prefers-reduced-motion: reduce)",
    listeners,
    addEventListener: (_type, listener) => {
      listeners.add(listener);
    },
    removeEventListener: (_type, listener) => {
      listeners.delete(listener);
    },
    dispatchChange: (nextMatches: boolean) => {
      mql.matches = nextMatches;
      for (const listener of listeners) listener();
    },
  };
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: vi.fn((query: string) =>
      query === "(prefers-reduced-motion: reduce)"
        ? mql
        : {
            matches: false,
            media: query,
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
          },
    ),
  });
  return mql;
}

function MotionProbe({ mode }: { mode?: ReducedMotionMode }) {
  const active = useReducedMotionActive(mode);
  return <output data-testid="reduced-state">{active ? "reduced" : "animated"}</output>;
}

function GlassProbe() {
  const glint = useGlassGlint(true);
  return (
    <button
      type="button"
      data-testid="glass-btn"
      className="tone-glass-btn tone-glass-interactive relative"
      {...glint}
    >
      <AnimatedPill layoutId="glass-pill" className="motion-pill--glass" />
      浮层玻璃按钮
    </button>
  );
}

describe("motion reduced-motion propagation & Tone v12 physics", () => {
  afterEach(() => {
    delete document.documentElement.dataset.reducedMotion;
    delete document.documentElement.dataset.toneMotion;
    animateMock.mockReset();
    vi.restoreAllMocks();
  });

  it("maps appearance reducedMotion preferences to ReducedMotionMode", () => {
    expect(reducedMotionMode({ reducedMotion: "on" })).toBe("always");
    expect(reducedMotionMode({ reducedMotion: "off" })).toBe("never");
    expect(reducedMotionMode({ reducedMotion: "system" })).toBe("user");
    expect(reducedMotionMode(undefined)).toBe("user");
  });

  it("resolves three-state Tone transitions and bounded stagger delays", () => {
    expect(resolveToneTransition(TONE_SPRING_SNAPPY, "normal")).toBe(TONE_SPRING_SNAPPY);
    expect(resolveToneTransition(TONE_SPRING_SNAPPY, "reduced")).toBe(TONE_REDUCED_TRANSITION);
    expect(resolveToneTransition(TONE_SPRING_SNAPPY, "instant")).toBe(TONE_INSTANT_TRANSITION);
    expect(toneStaggerDelay(0)).toBe(0);
    expect(toneStaggerDelay(2)).toBe(0.08);
    expect(toneStaggerDelay(20)).toBe(0.16);
    expect(TONE_PRESS).toEqual({ control: 0.98, card: 0.99, icon: 0.95 });
    expect(TONE_DURATIONS.pressIn).toBe(0.09);
    expect(TONE_DURATIONS.pressOut).toBe(0.2);
    expect(TONE_DURATIONS.sheet).toBeLessThanOrEqual(0.25);
    expect(TONE_EXIT_TRANSITION).toMatchObject({
      duration: TONE_DURATIONS.micro,
      ease: TONE_EASE_EXIT,
    });
    expect(TONE_SPRING_SNAPPY).toMatchObject({
      type: "spring",
      stiffness: 520,
      damping: 38,
      mass: 0.9,
    });

    installReducedMotionMedia(false);
    document.documentElement.setAttribute("data-tone-motion", "instant");
    expect(isReducedMotionActive("user")).toBe(true);
  });

  it("forces reduced motion when MotionRoot is always even if OS prefers motion", () => {
    installReducedMotionMedia(false);
    render(
      <MotionRoot reducedMotion="always">
        <MotionProbe mode="user" />
      </MotionRoot>,
    );
    expect(screen.getByTestId("reduced-state")).toHaveTextContent("reduced");
  });

  it("allows reducedMotion='never' to override OS prefers-reduced-motion: reduce", () => {
    installReducedMotionMedia(true);
    const { rerender } = render(
      <MotionRoot reducedMotion="never">
        <MotionProbe />
      </MotionRoot>,
    );
    expect(screen.getByTestId("reduced-state")).toHaveTextContent("animated");

    rerender(
      <MotionRoot reducedMotion="never">
        <MotionProbe mode="user" />
      </MotionRoot>,
    );
    expect(screen.getByTestId("reduced-state")).toHaveTextContent("animated");
    expect(isReducedMotionActive("never")).toBe(false);
  });

  it("reacts live to OS prefers-reduced-motion changes when mode is user", () => {
    const mql = installReducedMotionMedia(false);
    render(
      <MotionRoot reducedMotion="user">
        <MotionProbe mode="user" />
      </MotionRoot>,
    );
    expect(screen.getByTestId("reduced-state")).toHaveTextContent("animated");

    act(() => {
      mql.dispatchChange(true);
    });
    expect(screen.getByTestId("reduced-state")).toHaveTextContent("reduced");

    act(() => {
      mql.dispatchChange(false);
    });
    expect(screen.getByTestId("reduced-state")).toHaveTextContent("animated");
  });
});

describe("MotionRoot single-engine tactile press", () => {
  afterEach(() => {
    delete document.documentElement.dataset.reducedMotion;
    delete document.documentElement.dataset.toneMotion;
    animateMock.mockReset();
    vi.restoreAllMocks();
  });

  it("skips CSS-pressed buttons, full-width rows, select triggers, collapsibles, and wide controls", () => {
    installReducedMotionMedia(false);

    render(
      <MotionRoot reducedMotion="never">
        <button type="button" className="tone-pressable">
          CSS按压按钮
        </button>
        <button type="button" className="inline-select-trigger">
          下拉触发器
        </button>
        <button type="button" aria-expanded={false}>
          折叠头
        </button>
        <button type="button" className="w-full">
          全宽行按钮
        </button>
        <button type="button" data-testid="wide-btn">
          宽按钮
        </button>
      </MotionRoot>,
    );

    const wideBtn = screen.getByTestId("wide-btn");
    vi.spyOn(wideBtn, "getBoundingClientRect").mockReturnValue({
      width: 320,
      height: 36,
      top: 0,
      left: 0,
      right: 320,
      bottom: 36,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    for (const btn of screen.getAllByRole("button")) {
      fireEvent.pointerDown(btn, { button: 0, pointerType: "mouse" });
      fireEvent.pointerUp(window);
    }

    expect(animateMock).not.toHaveBeenCalled();
  });

  it("preserves original inline transform across rapid repeated presses without drift", async () => {
    installReducedMotionMedia(false);
    const finishResolvers: Array<() => void> = [];
    animateMock.mockImplementation((target: unknown, keyframes: unknown) => {
      const el = target as HTMLElement;
      if (keyframes && typeof keyframes === "object" && "scale" in keyframes) {
        el.style.transform = `scale(${String((keyframes as { scale: number }).scale)})`;
      }
      let resolveFinished!: () => void;
      const finished = new Promise<void>((resolve) => {
        resolveFinished = resolve;
      });
      finishResolvers.push(resolveFinished);
      return {
        stop: vi.fn(),
        finished,
      };
    });

    render(
      <MotionRoot reducedMotion="never">
        <button type="button" style={{ transform: "translateX(4px)" }}>
          紧凑按钮
        </button>
      </MotionRoot>,
    );

    const btn = screen.getByRole("button", { name: "紧凑按钮" });
    fireEvent.pointerDown(btn, { button: 0, pointerType: "mouse" });
    fireEvent.pointerUp(window);
    fireEvent.pointerDown(btn, { button: 0, pointerType: "mouse" });
    fireEvent.pointerUp(window);

    expect(animateMock).toHaveBeenCalled();
    await act(async () => {
      for (const resolve of finishResolvers) resolve();
      await Promise.resolve();
    });

    expect(btn.style.transform).toBe("translateX(4px)");
  });

  it("renders AnimatedPill as deterministic non-floating highlight without WebGL2 data attributes", () => {
    installReducedMotionMedia(false);
    const { container, rerender } = render(
      <MotionRoot reducedMotion="never">
        <button type="button" className="relative">
          <AnimatedPill layoutId="seg-pill" className="bg-surface" />
          <span className="relative z-10">选项 A</span>
        </button>
        <AnimatedView viewKey="section-a">
          <div>内容 A</div>
        </AnimatedView>
      </MotionRoot>,
    );

    const pill = container.querySelector('[data-pill-id="seg-pill"]');
    expect(pill).not.toBeNull();
    expect(pill?.className).toContain("-z-10");
    expect(pill?.hasAttribute("data-tone-glass-highlight")).toBe(false);
    expect(screen.getByText("内容 A")).toBeInTheDocument();

    rerender(
      <MotionRoot reducedMotion="never">
        <AnimatedView viewKey="section-b">
          <div>内容 B</div>
        </AnimatedView>
      </MotionRoot>,
    );
    expect(screen.getByText("内容 B")).toBeInTheDocument();
    expect(screen.queryByText("内容 A")).toBeNull();
  });

  it("supports motion-pill--glass, skips JS press on .tone-glass-interactive, and tracks mouse glint via useGlassGlint", () => {
    installReducedMotionMedia(false);

    const { container } = render(
      <MotionRoot reducedMotion="never">
        <GlassProbe />
      </MotionRoot>,
    );

    const glassPill = container.querySelector('[data-pill-id="glass-pill"]');
    expect(glassPill?.className).toContain("tone-glass-pill-active");
    expect(glassPill?.hasAttribute("data-tone-glass-highlight")).toBe(false);

    const glassBtn = screen.getByTestId("glass-btn");
    vi.spyOn(glassBtn, "getBoundingClientRect").mockReturnValue({
      width: 100,
      height: 40,
      top: 10,
      left: 20,
      right: 120,
      bottom: 50,
      x: 20,
      y: 10,
      toJSON: () => ({}),
    });

    fireEvent.pointerDown(glassBtn, { button: 0, pointerType: "mouse" });
    fireEvent.pointerUp(window);
    expect(animateMock).not.toHaveBeenCalled();

    fireEvent.pointerMove(glassBtn, { pointerType: "mouse", clientX: 70, clientY: 30 });
    expect(glassBtn.style.getPropertyValue("--tone-glint-x")).toBe("50%");
    expect(glassBtn.style.getPropertyValue("--tone-glint-y")).toBe("50%");
    expect(glassBtn.style.getPropertyValue("--tone-glint-o")).toBe("1");

    fireEvent.pointerLeave(glassBtn);
    expect(glassBtn.style.getPropertyValue("--tone-glint-o")).toBe("0");
  });
});
