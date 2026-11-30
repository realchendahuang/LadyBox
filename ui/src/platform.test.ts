import { afterEach, describe, expect, it, vi } from "vitest";
import { primaryModifier, shortcut, terminalModifier } from "./platform";

describe("platform", () => {
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");

  afterEach(() => {
    vi.resetModules();
    if (originalNavigator) {
      Object.defineProperty(globalThis, "navigator", originalNavigator);
    } else {
      delete (globalThis as { navigator?: Navigator }).navigator;
    }
  });

  it("Linux defaults to Ctrl and macOS keeps Command", async () => {
    for (const platform of ["Linux x86_64", "Win32", "MacIntel"]) {
      vi.resetModules();
      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: { platform, userAgent: "" },
      });
      const api = await import("./platform");
      const control = platform !== "MacIntel";
      expect(api.usesControl).toBe(control);
      expect(api.isWindows).toBe(platform === "Win32");
      expect(api.shortcut("⌘O")).toBe(control ? "Ctrl+O" : "⌘O");
      const event = { ctrlKey: true, metaKey: false, altKey: false, shiftKey: false };
      expect(api.primaryModifier(event)).toBe(control);
      expect(api.terminalModifier(event)).toBe(false);
      expect(api.terminalModifier({ ...event, shiftKey: true })).toBe(control);
    }
  });

  it("Windows shortcuts reserve Ctrl+C for terminal interruption and ignore AltGr", () => {
    const ctrl = { ctrlKey: true, altKey: false, metaKey: false, shiftKey: false };
    const meta = { ctrlKey: false, altKey: false, metaKey: true, shiftKey: false };
    expect(primaryModifier(ctrl, true)).toBe(true);
    expect(terminalModifier(ctrl, true)).toBe(false);
    expect(terminalModifier({ ...ctrl, shiftKey: true }, true)).toBe(true);
    expect(primaryModifier({ ...ctrl, altKey: true }, true)).toBe(false);
    expect(primaryModifier(meta, false)).toBe(true);
    expect(primaryModifier({ ...meta, altKey: true }, false)).toBe(false);
    expect(primaryModifier({ ...meta, ctrlKey: true }, false)).toBe(false);
    expect(shortcut("⌘⇧↵", true)).toBe("Ctrl+Shift+Enter");
    expect(shortcut("⌘W", false)).toBe("⌘W");
  });
});
