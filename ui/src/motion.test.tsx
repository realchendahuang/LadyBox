import { act, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isReducedMotionActive,
  MotionRoot,
  type ReducedMotionMode,
  reducedMotionMode,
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

describe("motion reduced-motion propagation", () => {
  afterEach(() => {
    delete document.documentElement.dataset.reducedMotion;
    vi.restoreAllMocks();
  });

  it("maps appearance reducedMotion preferences to ReducedMotionMode", () => {
    expect(reducedMotionMode({ reducedMotion: "on" })).toBe("always");
    expect(reducedMotionMode({ reducedMotion: "off" })).toBe("never");
    expect(reducedMotionMode({ reducedMotion: "system" })).toBe("user");
    expect(reducedMotionMode(undefined)).toBe("user");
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

    // Passing default "user" from appearance also inherits contextMode="never".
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
