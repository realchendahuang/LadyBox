import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";

// jsdom logs "Not implemented: HTMLCanvasElement's getContext()" on every glass/canvas probe
// before returning null; stub it cleanly while keeping it configurable for per-test spies.
if (typeof HTMLCanvasElement !== "undefined") {
  Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
    configurable: true,
    writable: true,
    value: () => null,
  });
}

if (typeof window !== "undefined") {
  Object.defineProperty(window, "focus", {
    configurable: true,
    writable: true,
    value: () => {},
  });
}

afterEach(() => {
  cleanup();
});
