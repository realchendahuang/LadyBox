import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveRemoteCanvasBackground } from "./RemoteView";

describe("resolveRemoteCanvasBackground", () => {
  afterEach(() => {
    delete document.documentElement.dataset.theme;
    document.documentElement.style.removeProperty("--paper");
    vi.restoreAllMocks();
  });

  it("uses explicit non-transparent container background when set", () => {
    const container = document.createElement("div");
    container.style.backgroundColor = "rgb(18, 18, 17)";
    document.body.appendChild(container);
    expect(resolveRemoteCanvasBackground(container)).toBe("rgb(18, 18, 17)");
    container.remove();
  });

  it("reads root --paper CSS token when container is transparent", () => {
    document.documentElement.style.setProperty("--paper", "#262624");
    const container = document.createElement("div");
    document.body.appendChild(container);
    expect(resolveRemoteCanvasBackground(container)).toBe("#262624");
    container.remove();
  });

  it("falls back to dark canvas background based on data-theme='dark' without .dark class", () => {
    document.documentElement.dataset.theme = "dark";
    expect(document.documentElement.classList.contains("dark")).toBe(false);
    const container = document.createElement("div");
    document.body.appendChild(container);
    expect(resolveRemoteCanvasBackground(container)).toBe("#262624");
    container.remove();
  });

  it("falls back to light canvas background when data-theme='light'", () => {
    document.documentElement.dataset.theme = "light";
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      configurable: true,
      value: vi.fn(() => ({ matches: true })),
    });
    const container = document.createElement("div");
    document.body.appendChild(container);
    expect(resolveRemoteCanvasBackground(container)).toBe("#faf9f5");
    container.remove();
  });

  it("respects OS prefers-color-scheme: dark when data-theme is unset", () => {
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      configurable: true,
      value: vi.fn((query: string) => ({ matches: query === "(prefers-color-scheme: dark)" })),
    });
    const container = document.createElement("div");
    document.body.appendChild(container);
    expect(resolveRemoteCanvasBackground(container)).toBe("#262624");
    container.remove();
  });
});
