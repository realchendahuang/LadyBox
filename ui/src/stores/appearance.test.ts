import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyThemePreset, defaultAppearance } from "../appearance-state";
import {
  applyAppearanceToDocument,
  getActiveTheme,
  getEffectiveVariant,
  useAppearanceStore,
} from "./appearance";

describe("appearance store", () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.removeAttribute("data-translucent");
    document.documentElement.removeAttribute("data-font-smoothing");
    document.documentElement.removeAttribute("data-reduced-motion");
    document.documentElement.removeAttribute("data-tone-accent");
    document.documentElement.removeAttribute("data-tone-radius");
    document.documentElement.removeAttribute("data-tone-motion");
    document.documentElement.removeAttribute("data-tone-font-size");
    document.documentElement.removeAttribute("data-tone-density");
    document.documentElement.removeAttribute("data-tone-surface");
    document.documentElement.removeAttribute("data-tone-glass-clarity");
    document.documentElement.style.cssText = "";
    useAppearanceStore.getState().reset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("resolves effective variant and theme for system/light/dark modes", () => {
    expect(getEffectiveVariant(defaultAppearance, true)).toBe("dark");
    expect(getEffectiveVariant(defaultAppearance, false)).toBe("light");
    expect(getEffectiveVariant({ ...defaultAppearance, mode: "dark" }, false)).toBe("dark");
    expect(getActiveTheme(defaultAppearance, true)).toEqual(defaultAppearance.darkTheme);
  });

  it("applies CSS variables and data attributes to document root for light/dark themes", () => {
    const nordDark = applyThemePreset(defaultAppearance.darkTheme, "dark", "nord");
    const custom = {
      ...defaultAppearance,
      mode: "dark" as const,
      darkTheme: { ...nordDark, opaqueWindows: true },
      uiFontSize: 14,
      codeFontSize: 13,
      pointerCursors: true,
      fontSmoothing: false,
      reducedMotion: "on" as const,
    };

    const result = applyAppearanceToDocument(custom, false, false, document);
    expect(result.variant).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(document.documentElement.dataset.translucent).toBe("false");
    expect(document.documentElement.dataset.fontSmoothing).toBe("false");
    expect(document.documentElement.dataset.reducedMotion).toBe("true");
    expect(document.documentElement.style.getPropertyValue("--ui-font-size")).toBe("14px");
    expect(document.documentElement.style.getPropertyValue("--code-font-size")).toBe("13px");
    expect(document.documentElement.style.getPropertyValue("--control-cursor")).toBe("pointer");
    expect(document.documentElement.style.getPropertyValue("--paper")).toBe("#2e3440");
  });

  it("clears data-theme-switching after double rAF even when re-applied with the same signature mid-flight", () => {
    const doc = document.implementation.createHTMLDocument("switch-rerender-test");
    const rafQueue: FrameRequestCallback[] = [];
    const fakeWin = {
      requestAnimationFrame: vi.fn((cb: FrameRequestCallback) => {
        rafQueue.push(cb);
        return rafQueue.length;
      }),
      cancelAnimationFrame: vi.fn(),
    };
    Object.defineProperty(doc, "defaultView", { value: fakeWin, configurable: true });

    const lightConfig = { ...defaultAppearance, mode: "light" as const };
    const darkConfig = { ...defaultAppearance, mode: "dark" as const };

    // Initial hydration does not lock transitions.
    applyAppearanceToDocument(lightConfig, false, false, doc);
    expect(doc.documentElement.dataset.themeSwitching).toBeUndefined();

    // Switching light -> dark locks transitions and schedules frame 1.
    applyAppearanceToDocument(darkConfig, false, false, doc);
    expect(doc.documentElement.dataset.theme).toBe("dark");
    expect(doc.documentElement.dataset.themeSwitching).toBe("true");
    expect(rafQueue).toHaveLength(1);

    // Same-signature re-application (e.g. store save or font-size update) before rAF fires must NOT orphan cleanup.
    applyAppearanceToDocument({ ...darkConfig, uiFontSize: 14 }, false, false, doc);
    expect(doc.documentElement.dataset.themeSwitching).toBe("true");
    expect(rafQueue).toHaveLength(1);

    // First rAF schedules second rAF; second rAF clears the switching attribute cleanly.
    rafQueue.shift()?.(16);
    expect(doc.documentElement.dataset.themeSwitching).toBe("true");
    expect(rafQueue).toHaveLength(1);

    rafQueue.shift()?.(32);
    expect(doc.documentElement.dataset.themeSwitching).toBeUndefined();
  });

  it("avoids synchronous offsetWidth layout reflow during high-frequency color-picker drags", () => {
    const doc = document.implementation.createHTMLDocument("reflow-test");
    const rafQueue: FrameRequestCallback[] = [];
    const fakeWin = {
      requestAnimationFrame: vi.fn((cb: FrameRequestCallback) => {
        rafQueue.push(cb);
        return rafQueue.length;
      }),
      cancelAnimationFrame: vi.fn(),
    };
    Object.defineProperty(doc, "defaultView", { value: fakeWin, configurable: true });
    const offsetWidthSpy = vi.fn(() => 1024);
    Object.defineProperty(doc.documentElement, "offsetWidth", {
      get: offsetWidthSpy,
      configurable: true,
    });

    applyAppearanceToDocument({ ...defaultAppearance, mode: "light" }, false, false, doc);
    for (let i = 0; i < 8; i++) {
      const hex = `#${(0x30 + i * 10).toString(16).padStart(2, "0")}613f`;
      applyAppearanceToDocument(
        {
          ...defaultAppearance,
          mode: "light",
          lightTheme: {
            ...defaultAppearance.lightTheme,
            preset: "custom",
            accent: hex,
          },
        },
        false,
        false,
        doc,
      );
    }

    expect(offsetWidthSpy).not.toHaveBeenCalled();
    expect(doc.documentElement.dataset.themeSwitching).toBe("true");
    // Drain double rAF for the final drag frame
    const latest = rafQueue.at(-1);
    latest?.(16);
    rafQueue.at(-1)?.(32);
    expect(doc.documentElement.dataset.themeSwitching).toBeUndefined();
  });

  it("loads appearance from API and caches normalized payload in localStorage", async () => {
    await useAppearanceStore.getState().load(async () => ({
      mode: "dark",
      uiFontSize: 15,
    }));

    const state = useAppearanceStore.getState();
    expect(state.loading).toBe(false);
    expect(state.error).toBe("");
    expect(state.appearance.mode).toBe("dark");
    expect(state.appearance.uiFontSize).toBe(15);
    expect(JSON.parse(localStorage.getItem("cage-appearance") || "{}")).toMatchObject({
      mode: "dark",
      uiFontSize: 15,
    });
  });

  it("serializes optimistic updates and skips superseded revisions", async () => {
    const savedRevisions: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const p1 = useAppearanceStore.getState().update({ mode: "light" }, async (cfg) => {
      await firstGate;
      savedRevisions.push(cfg.mode);
    });
    const p2 = useAppearanceStore.getState().update({ mode: "dark" }, async (cfg) => {
      savedRevisions.push(cfg.mode);
    });

    expect(useAppearanceStore.getState().appearance.mode).toBe("dark");
    expect(useAppearanceStore.getState().saving).toBe(true);

    releaseFirst();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBe(false);
    expect(r2).toBe(true);
    expect(savedRevisions).toEqual(["dark"]);
    expect(useAppearanceStore.getState().saving).toBe(false);
  });

  it("captures save error and allows retry", async () => {
    let fail = true;
    const saver = vi.fn(async () => {
      if (fail) throw new Error("保存失败");
    });

    await expect(useAppearanceStore.getState().update({ mode: "dark" }, saver)).resolves.toBe(
      false,
    );
    expect(useAppearanceStore.getState().error).toBe("保存失败");

    fail = false;
    await expect(useAppearanceStore.getState().retry(saver)).resolves.toBe(true);
    expect(useAppearanceStore.getState().error).toBe("");
  });

  it("subscribes to matchMedia changes and cleans up listeners", () => {
    const listeners = new Map<string, Set<() => void>>();
    const state = { dark: false, reduced: false };

    window.matchMedia = vi.fn((query: string) => {
      const bucket = listeners.get(query) ?? new Set<() => void>();
      listeners.set(query, bucket);
      return {
        get matches() {
          return query.includes("dark") ? state.dark : state.reduced;
        },
        media: query,
        onchange: null,
        addEventListener: (_: string, cb: () => void) => bucket.add(cb),
        removeEventListener: (_: string, cb: () => void) => bucket.delete(cb),
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => true,
      } as unknown as MediaQueryList;
    });

    const cleanup = useAppearanceStore.getState().initMediaListeners();
    state.dark = true;
    for (const cb of listeners.get("(prefers-color-scheme: dark)") ?? []) cb();
    expect(useAppearanceStore.getState().systemDark).toBe(true);

    cleanup();
    expect(listeners.get("(prefers-color-scheme: dark)")?.size).toBe(0);
  });

  it("forces opaque windows in high-contrast mode and stores sanitized normalized payload in localStorage", async () => {
    const hcForcedTranslucent = {
      ...defaultAppearance,
      mode: "light" as const,
      lightTheme: {
        ...applyThemePreset(defaultAppearance.lightTheme, "light", "high-contrast"),
        opaqueWindows: false,
      },
    };
    const applied = applyAppearanceToDocument(hcForcedTranslucent, false, false, document);
    expect(applied.payload.translucent).toBe(false);
    expect(document.documentElement.dataset.highContrast).toBe("true");
    expect(document.documentElement.dataset.translucent).toBe("false");

    await useAppearanceStore.getState().load(async () => ({
      mode: "light",
      lightTheme: {
        ...defaultAppearance.lightTheme,
        accent: "bad-hex",
        fonts: { ui: "var(--bad)", code: "" },
      },
    }));
    const cached = JSON.parse(localStorage.getItem("cage-appearance") || "{}");
    expect(cached.lightTheme.accent).toBe(defaultAppearance.lightTheme.accent);
    expect(cached.lightTheme.fonts.ui).toBe("");
  });

  it("applies Tone UI v12 data-tone-* attributes, default compact desktop density, and overlay-only glass/solid surface", () => {
    // Default desktop appearance emits data-tone-density="compact" and data-tone-surface="glass".
    applyAppearanceToDocument(defaultAppearance, false, false, document);
    const root = document.documentElement;
    expect(root.dataset.toneDensity).toBe("compact");
    expect(root.dataset.toneSurface).toBe("glass");
    expect(root.dataset.toneAccent).toBe("terracotta");
    expect(root.style.getPropertyValue("--tone-ui-font-size")).toBe("13px");

    applyAppearanceToDocument(
      {
        ...defaultAppearance,
        mode: "light",
        uiFontSize: 15,
        dhAccent: "forest",
        dhRadius: "soft",
        dhDensity: "default",
        dhSurface: "liquid-glass",
        dhMotion: "fluid",
      },
      false,
      false,
      document,
    );

    expect(root.dataset.toneAccent).toBe("forest");
    expect(root.dataset.toneRadius).toBe("soft");
    expect(root.dataset.toneDensity).toBe("default");
    expect(root.dataset.toneSurface).toBe("glass");
    expect(root.dataset.toneMotion).toBe("fluid");
    expect(root.dataset.toneFontSize).toBe("15");
    expect(root.style.getPropertyValue("--tone-ui-font-size")).toBe("15px");
    expect(root.style.getPropertyValue("--tone-accent")).toBe("#1a7e64");
    expect(root.dataset.dhAccent).toBeUndefined();
    expect(root.dataset.dhSurface).toBeUndefined();
    expect(root.dataset.dhFontSize).toBeUndefined();
    expect(root.style.getPropertyValue("--dh-ui-font-size")).toBe("");

    // Out-of-preset font size (e.g. 18px) clears data-tone-font-size while keeping inline --tone-ui-font-size,
    // and legacy "crisp" maps to data-tone-surface="solid".
    applyAppearanceToDocument(
      { ...defaultAppearance, uiFontSize: 18, dhSurface: "crisp", glassClarity: "frosted" },
      false,
      false,
      document,
    );
    expect(root.dataset.toneFontSize).toBeUndefined();
    expect(root.dataset.toneSurface).toBe("solid");
    expect(root.dataset.toneGlassClarity).toBe("frosted");
    expect(root.style.getPropertyValue("--tone-ui-font-size")).toBe("18px");
    expect(root.style.getPropertyValue("--dh-ui-font-size")).toBe("");
  });

  it("preserves externally set data-tone-motion=instant across passive hydration while honoring explicit motion updates", async () => {
    const root = document.documentElement;

    // 1. External instant flag set before initial mount must survive first apply.
    root.dataset.toneMotion = "instant";
    applyAppearanceToDocument(defaultAppearance, false, false, document);
    expect(root.dataset.toneMotion).toBe("instant");

    // 2. Async GET /api/appearance hydration (even with a different saved preset) must NOT clobber external instant.
    await useAppearanceStore.getState().load(async () => ({
      mode: "light",
      dhMotion: "fluid",
      uiFontSize: 14,
    }));
    applyAppearanceToDocument(useAppearanceStore.getState().appearance, false, false, document);
    expect(root.dataset.toneMotion).toBe("instant");

    // 3. Subsequent non-motion updates (e.g. dark mode) continue preserving external instant.
    await useAppearanceStore.getState().update({ mode: "dark" });
    applyAppearanceToDocument(useAppearanceStore.getState().appearance, false, false, document);
    expect(root.dataset.toneMotion).toBe("instant");

    // 4. Explicit user motion change in Appearance Settings must update data-tone-motion immediately.
    await useAppearanceStore.getState().update({ dhMotion: "crisp" });
    applyAppearanceToDocument(useAppearanceStore.getState().appearance, false, false, document);
    expect(root.dataset.toneMotion).toBe("crisp");

    // 5. After normal apply, an externally injected instant flag still survives a late passive load().
    root.dataset.toneMotion = "instant";
    await useAppearanceStore.getState().load(async () => ({
      mode: "dark",
      dhMotion: "crisp",
    }));
    applyAppearanceToDocument(useAppearanceStore.getState().appearance, false, false, document);
    expect(root.dataset.toneMotion).toBe("instant");

    // 6. Explicit user selection of the same preset ("crisp") still overrides an external instant flag.
    await useAppearanceStore.getState().update({ dhMotion: "crisp" });
    applyAppearanceToDocument(useAppearanceStore.getState().appearance, false, false, document);
    expect(root.dataset.toneMotion).toBe("crisp");
  });
});
