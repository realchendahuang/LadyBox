import { describe, expect, it, vi } from "vitest";
import {
  applyThemePreset,
  presetGroups,
  presetNames,
  presets,
  themeCatalog,
} from "./appearance-presets";
import {
  colorGroups,
  defaultAppearance,
  mix,
  normalizeAppearance,
  parseThemeDocument,
  resolveCodeFontFamily,
  resolveDisplayFontFamily,
  resolveUIFontFamily,
  sameTheme,
  systemCodeFont,
  systemDisplayFont,
  systemUIFont,
  type TerminalColorKey,
  type ThemeColorKey,
  type ThemeVariant,
  terminalColorGroups,
  terminalTheme,
  themeDocument,
  themeVariables,
  validateFontName,
} from "./appearance-state";
import { applyAppearanceToDocument } from "./stores/appearance";

function contrastRatio(left: string, right: string): number {
  const luminance = (color: string) => {
    const [r = 0, g = 0, b = 0] = [1, 3, 5]
      .map((index) => Number.parseInt(color.slice(index, index + 2), 16) / 255)
      .map((value) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const a = luminance(left);
  const b = luminance(right);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

describe("appearance-state", () => {
  it("element overrides stay independent, reset returns to derived colors, and terminal follows live values", () => {
    const appearance = normalizeAppearance(structuredClone(defaultAppearance));
    const theme = appearance.lightTheme;
    const before = themeVariables(theme, "light");
    theme.colors = {
      chrome: "#123456",
      button: "#654321",
      buttonInk: "#abcdef",
      selection: "#aabbcc",
    };
    theme.terminal = { background: "#112233", red: "#fedcba", cursor: "#445566" };
    theme.surface = "#fafafa";
    const vars = themeVariables(theme, "light");
    expect(vars["--chrome"]).toBe("#123456");
    expect(vars["--button-ink"]).toBe("#abcdef");
    expect(vars["--surface"]).toBe("#fafafa");
    expect(vars["--border"]).toBe(vars["--line"]);
    expect(vars["--line"]).not.toBe(before["--line"]);
    const terminal = terminalTheme(theme, "light");
    expect(terminal.background).toBe("#112233");
    expect(terminal.red).toBe("#fedcba");
    expect(terminal.selectionBackground).toBe("#aabbcc");
    delete theme.colors.chrome;
    expect(themeVariables(theme, "light")["--chrome"]).not.toBe("#123456");
  });

  it("theme document round trips both variants and all editable colors, without device preferences or library", () => {
    const appearance = normalizeAppearance(structuredClone(defaultAppearance));
    appearance.lightTheme.colors = Object.fromEntries(
      colorGroups.flatMap((group) => group.entries.map(([key]) => [key, "#123456"])),
    ) as Partial<Record<ThemeColorKey, string>>;
    appearance.darkTheme.terminal = Object.fromEntries(
      terminalColorGroups.flatMap((group) => group.entries.map(([key]) => [key, "#abcdef"])),
    ) as Partial<Record<TerminalColorKey, string>>;
    appearance.darkTheme.fonts.code = "Menlo";
    const document = themeDocument("  自定义主题  ", appearance);
    const imported = parseThemeDocument(JSON.stringify(document));
    expect(imported.name).toBe("自定义主题");
    expect(sameTheme(appearance, imported)).toBe(true);
    expect(Object.keys(imported).sort()).toEqual([
      "darkTheme",
      "format",
      "lightTheme",
      "name",
      "version",
    ]);
    const copy = structuredClone(imported);
    copy.lightTheme.colors = Object.fromEntries(Object.entries(copy.lightTheme.colors).reverse());
    expect(sameTheme(copy, imported)).toBe(true);
    copy.darkTheme.terminal.red = "#000000";
    expect(sameTheme(copy, imported)).toBe(false);
  });

  it("invalid theme files are rejected before any mutation", () => {
    const valid = themeDocument("主题", defaultAppearance);
    const reject = (mutate: (data: Record<string, unknown>) => void) => {
      const data = structuredClone(valid) as unknown as Record<string, unknown>;
      mutate(data);
      expect(() => parseThemeDocument(JSON.stringify(data))).toThrow();
    };
    for (const input of ["not json", "null", "[]", "{}", " ".repeat(256 * 1024 + 1)]) {
      expect(() => parseThemeDocument(input)).toThrow();
    }
    reject((data) => {
      data.version = 2;
    });
    reject((data) => {
      data.name = "  ";
    });
    reject((data) => {
      delete data.darkTheme;
    });
    reject((data) => {
      (data.lightTheme as Record<string, unknown>).accent = "#abc";
    });
    reject((data) => {
      (data.lightTheme as Record<string, unknown>).colors = { chrome: "red" };
    });
    reject((data) => {
      (data.lightTheme as Record<string, unknown>).colors = { unknown: "#abcdef" };
    });
    reject((data) => {
      (data.lightTheme as Record<string, unknown>).terminal = {
        foreground: "url(https://example.com)",
      };
    });
    reject((data) => {
      ((data.lightTheme as Record<string, unknown>).fonts as Record<string, unknown>).code =
        "Menlo; color:red";
    });
    reject((data) => {
      (data.lightTheme as Record<string, unknown>).contrast = 10.5;
    });
    reject((data) => {
      data.mode = "dark";
    });
    expect(defaultAppearance.lightTheme.accent).toBe("#ba5b3c");
    expect(defaultAppearance.lightTheme.surface).toBe("#fdfdfc");
    expect(defaultAppearance.darkTheme.accent).toBe("#d27f65");
    expect(defaultAppearance.darkTheme.surface).toBe("#101010");
  });

  it("all built-in palettes produce valid, independently editable theme documents", () => {
    expect(new Set(themeCatalog.map((item) => item.id)).size).toBe(themeCatalog.length);
    expect(Object.keys(presets.light).length).toBeGreaterThanOrEqual(10);
    expect(Object.keys(presets.dark).length).toBeGreaterThanOrEqual(12);
    for (const item of themeCatalog) {
      expect(presetGroups).toContain(item.group);
      expect(presetNames[item.id]).toBe(item.name);
      for (const variant of ["light", "dark"] as const) {
        if (!item[variant]) continue;
        const baseTheme =
          variant === "light" ? defaultAppearance.lightTheme : defaultAppearance.darkTheme;
        const current = structuredClone(baseTheme);
        current.colors = { danger: "#123456", toolbar: "#123456" };
        current.terminal = { foreground: "#123456", brightRed: "#123456" };
        current.fonts.code = "Menlo";
        const applied = applyThemePreset(current, variant, item.id);
        const appearance = normalizeAppearance(
          variant === "light" ? { lightTheme: applied } : { darkTheme: applied },
        );
        const imported = parseThemeDocument(JSON.stringify(themeDocument(item.name, appearance)));
        expect(sameTheme(appearance, imported)).toBe(true);
        expect(applied.fonts.code).toBe("Menlo");
        expect(applied.colors.danger).not.toBe("#123456");
        expect(applied.terminal.foreground).not.toBe("#123456");
        expect(
          Object.values(themeVariables(applied, variant)).every(
            (value) => !String(value).includes("NaN"),
          ),
        ).toBe(true);
        applied.colors.line = "#123456";
        applied.terminal.red = "#123456";
        expect(presets[variant][item.id]?.colors.line).not.toBe("#123456");
        expect(presets[variant][item.id]?.terminal.red).not.toBe("#123456");
      }
    }
  });

  it("accessible presets keep text, state colors, focus, borders and all ANSI text legible", () => {
    for (const id of ["color-vision", "high-contrast"]) {
      for (const variant of ["light", "dark"] as ThemeVariant[]) {
        const baseTheme =
          variant === "light" ? defaultAppearance.lightTheme : defaultAppearance.darkTheme;
        const theme = applyThemePreset(baseTheme, variant, id);
        const vars = themeVariables(theme, variant);
        const terminal = terminalTheme(theme, variant);
        const threshold = id === "high-contrast" ? 7 : 4.5;
        const check = (foreground: string, background: string, minimum: number, name: string) => {
          const ratio = contrastRatio(foreground, background);
          expect(
            ratio,
            `${id}/${variant}/${name}: ${ratio.toFixed(3)} < ${minimum}`,
          ).toBeGreaterThanOrEqual(minimum);
        };
        for (const key of [
          "--ink",
          "--strong",
          "--muted",
          "--link",
          "--success",
          "--danger",
          "--warning",
          "--inactive",
        ]) {
          for (const background of [
            "--paper",
            "--chrome",
            "--chrome-dark",
            "--hover",
            "--selected",
            "--input",
          ]) {
            if (
              ["--hover", "--selected"].includes(background) &&
              !["--ink", "--strong"].includes(key)
            ) {
              continue;
            }
            check(vars[key] ?? "", vars[background] ?? "", threshold, `${key} on ${background}`);
          }
        }
        check(vars["--sidebar-ink"] ?? "", vars["--sidebar"] ?? "", threshold, "sidebar");
        check(vars["--toolbar-ink"] ?? "", vars["--toolbar"] ?? "", threshold, "toolbar");
        check(vars["--button-ink"] ?? "", vars["--button"] ?? "", threshold, "button");
        for (const background of ["--paper", "--chrome", "--input"]) {
          check(vars["--line"] ?? "", vars[background] ?? "", 3, "border");
          check(vars["--focus"] ?? "", vars[background] ?? "", 3, "focus");
        }
        for (const group of terminalColorGroups) {
          for (const [key] of group.entries) {
            if (["background", "selectionBackground", "cursorAccent"].includes(key)) continue;
            check(
              terminal[key as TerminalColorKey],
              terminal.background,
              threshold,
              `terminal ${key}`,
            );
          }
        }
        expect(theme.opaqueWindows).toBe(true);
        expect(vars["--success"]).not.toBe(vars["--danger"]);
        check(terminal.foreground, terminal.selectionBackground, threshold, "terminal selection");
        check(terminal.cursorAccent, terminal.cursor, threshold, "cursor text");
      }
    }
  });

  it("default desktop appearance uses compact 13/12 typography and clear muted/border hierarchy", () => {
    expect(defaultAppearance.uiFontSize).toBe(13);
    expect(defaultAppearance.codeFontSize).toBe(12);
    for (const variant of ["light", "dark"] as const) {
      const theme =
        variant === "light" ? defaultAppearance.lightTheme : defaultAppearance.darkTheme;
      const vars = themeVariables(theme, variant);
      expect(vars["--subtle"]).toMatch(/^#[0-9a-f]{6}$/);
      expect(contrastRatio(vars["--ink"] ?? "", vars["--muted"] ?? "")).toBeGreaterThanOrEqual(1.8);
      expect(contrastRatio(vars["--muted"] ?? "", vars["--paper"] ?? "")).toBeGreaterThanOrEqual(
        3.6,
      );
      expect(contrastRatio(vars["--subtle"] ?? "", vars["--paper"] ?? "")).toBeGreaterThanOrEqual(
        4.5,
      );
      expect(
        contrastRatio(vars["--tone-ink-on-primary"] ?? "", vars["--tone-primary"] ?? ""),
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(vars["--danger-ink"] ?? "", vars["--danger"] ?? ""),
      ).toBeGreaterThanOrEqual(4.5);
      expect(Object.keys(vars).filter((key) => key.startsWith("--dh-"))).toEqual([]);
    }
  });

  it("dark mode maintains monotonic Tone v1.2.1 Radix Sand elevation, Claude Orange accent, and accessible contrast", () => {
    const vars = themeVariables(defaultAppearance.darkTheme, "dark");
    expect(vars["--sidebar"]).toBe("#161515");
    expect(vars["--paper"]).toBe("#101010");
    expect(vars["--chrome"]).toBe("#161515");
    expect(vars["--chrome-dark"]).toBe("#141413");
    expect(vars["--toolbar"]).toBe("#1b1a19");
    expect(vars["--line"]).toBe("#292725");
    // Canonical default preset defers neutral surface, border, and font tokens directly to tone-tokens.css.
    expect(vars["--tone-bg-elevated"]).toBeUndefined();
    expect(vars["--tone-border-control"]).toBeUndefined();
    expect(vars["--tone-font-sans"]).toBeUndefined();
    expect(vars["--tone-font-display"]).toBeUndefined();
    expect(vars["--subtle"]).toBe("#97948e");
    expect(vars["--tone-primary"]).toBe("#f5f4f2");
    expect(vars["--tone-ink-on-primary"]).toBe("#101010");
    expect(vars["--accent"]).toBe("#d27f65");
    expect(vars["--accent-ink"]).toBe("#101010");
    expect(vars["--ds-card-inset-highlight"]).toBe("none");
    expect(contrastRatio(vars["--subtle"] ?? "", vars["--paper"] ?? "")).toBeGreaterThanOrEqual(
      4.5,
    );
    expect(
      contrastRatio(vars["--accent-ink"] ?? "", vars["--accent"] ?? ""),
    ).toBeGreaterThanOrEqual(4.5);

    // Cold-white / Obsidian Zinc studio palette remains available as an independent preset.
    const zincLight = applyThemePreset(defaultAppearance.lightTheme, "light", "zinc-studio");
    const zincDark = applyThemePreset(defaultAppearance.darkTheme, "dark", "zinc-studio");
    expect(zincLight.surface).toBe("#ffffff");
    expect(zincLight.accent).toBe("#0b7fff");
    expect(zincDark.surface).toBe("#09090b");
    expect(zincDark.accent).toBe("#4099ff");
    const zincDarkVars = themeVariables(zincDark, "dark");
    expect(zincDarkVars["--tone-bg-elevated"]).toBe("#18181b");
    expect(zincDarkVars["--tone-specular-top"]).toBe("inset 0 1px 0 rgba(255, 255, 255, 0.055)");
    expect(zincDarkVars["--tone-bevel-solid"]).toBe("0 1px 2px rgba(0, 0, 0, 0.34)");
    expect(zincDarkVars["--tone-border-control"]).not.toBe(zincDarkVars["--tone-border-strong"]);
    expect(
      contrastRatio(zincDarkVars["--tone-border-control"] ?? "", zincDarkVars["--paper"] ?? ""),
    ).toBeGreaterThanOrEqual(3.0);
    expect(
      contrastRatio(
        zincDarkVars["--tone-ink-on-danger"] ?? "",
        zincDarkVars["--tone-danger-solid"] ?? "",
      ),
    ).toBeGreaterThanOrEqual(4.5);
  });

  it("accepts both legacy cage-theme and ladybox-theme JSON documents on import", () => {
    const doc = themeDocument("暖纸主题", defaultAppearance);
    const ladyboxDoc = { ...doc, format: "ladybox-theme" };
    const parsedLegacy = parseThemeDocument(JSON.stringify(doc));
    const parsedLadybox = parseThemeDocument(JSON.stringify(ladyboxDoc));
    expect(parsedLegacy.name).toBe("暖纸主题");
    expect(parsedLadybox.name).toBe("暖纸主题");
    expect(sameTheme(parsedLegacy, parsedLadybox)).toBe(true);
  });

  it("applies atomic data-theme-switching lock across theme swaps and clears after double rAF", () => {
    const doc = document.implementation.createHTMLDocument("theme-test");
    const rafQueue: FrameRequestCallback[] = [];
    const fakeWin = {
      requestAnimationFrame: vi.fn((cb: FrameRequestCallback) => {
        rafQueue.push(cb);
        return rafQueue.length;
      }),
      cancelAnimationFrame: vi.fn(),
    };
    Object.defineProperty(doc, "defaultView", { value: fakeWin, configurable: true });

    // Initial hydration does not set switching lock.
    applyAppearanceToDocument({ ...defaultAppearance, mode: "light" }, false, false, doc);
    expect(doc.documentElement.dataset.themeSwitching).toBeUndefined();

    // Switching light -> dark locks transitions until two animation frames complete.
    applyAppearanceToDocument({ ...defaultAppearance, mode: "dark" }, false, false, doc);
    expect(doc.documentElement.dataset.theme).toBe("dark");
    expect(doc.documentElement.dataset.themeSwitching).toBe("true");
    expect(rafQueue).toHaveLength(1);

    rafQueue.shift()?.(16);
    expect(doc.documentElement.dataset.themeSwitching).toBe("true");
    expect(rafQueue).toHaveLength(1);

    rafQueue.shift()?.(32);
    expect(doc.documentElement.dataset.themeSwitching).toBeUndefined();
  });

  it("migrates untouched legacy Zai, Claude, and Zinc default snapshots to Tone v12 Radix Sand while keeping custom colors", () => {
    const legacyZai = normalizeAppearance({
      mode: "light",
      lightTheme: {
        preset: "codex",
        accent: "#0b7fff",
        surface: "#f8f8f8",
        ink: "#0d0d0d",
        contrast: 45,
        opaqueWindows: false,
        fonts: { ui: "", code: "" },
        colors: { sidebar: "#ececee", line: "#e2e2e4" },
        terminal: {},
      },
      darkTheme: {
        preset: "codex",
        accent: "#4099ff",
        surface: "#161616",
        ink: "#f5f5f5",
        contrast: 60,
        opaqueWindows: false,
        fonts: { ui: "", code: "" },
        colors: { sidebar: "#202020", chrome: "#123456" },
        terminal: {},
      },
    });
    expect(legacyZai.mode).toBe("light");
    expect(legacyZai.lightTheme.surface).toBe("#fdfdfc");
    expect(legacyZai.lightTheme.accent).toBe("#ba5b3c");
    expect(legacyZai.lightTheme.colors.sidebar).toBe("#f9f9f8");
    expect(legacyZai.lightTheme.colors.chrome).toBe("#f9f9f8");
    expect(legacyZai.darkTheme.surface).toBe("#161616");
    expect(legacyZai.darkTheme.colors.chrome).toBe("#123456");

    const legacyClaude = normalizeAppearance({
      mode: "dark",
      lightTheme: {
        preset: "codex",
        accent: "#c6613f",
        surface: "#faf9f5",
        ink: "#141413",
        contrast: 45,
        opaqueWindows: false,
        fonts: { ui: "", code: "" },
        colors: { sidebar: "#f5f4ed", line: "#e2dfd5" },
        terminal: {},
      },
      darkTheme: {
        preset: "codex",
        accent: "#d97757",
        surface: "#232220",
        ink: "#faf9f5",
        contrast: 60,
        opaqueWindows: false,
        fonts: { ui: "", code: "" },
        colors: { sidebar: "#1a1918", chrome: "#2d2c29" },
        terminal: {},
      },
    });
    expect(legacyClaude.lightTheme.surface).toBe("#fdfdfc");
    expect(legacyClaude.lightTheme.accent).toBe("#ba5b3c");
    expect(legacyClaude.darkTheme.surface).toBe("#101010");
    expect(legacyClaude.darkTheme.accent).toBe("#d27f65");
    expect(legacyClaude.darkTheme.colors.chrome).toBe("#161515");

    const legacyToneSandV1 = normalizeAppearance({
      mode: "dark",
      lightTheme: {
        preset: "codex",
        accent: "#cc3a1d",
        surface: "#fdfdfc",
        ink: "#1a1a17",
        contrast: 45,
        opaqueWindows: false,
        fonts: { ui: "", code: "" },
        colors: { muted: "#5b5a55", line: "#e3e3e0", warning: "#945400", inactive: "#6e6d68" },
        terminal: {},
      },
      darkTheme: {
        preset: "codex",
        accent: "#c43519",
        surface: "#111110",
        ink: "#f0f0ec",
        contrast: 60,
        opaqueWindows: false,
        fonts: { ui: "", code: "" },
        colors: {
          chrome: "#151514",
          chromeDark: "#1c1c1a",
          sidebar: "#181817",
          toolbar: "#151514",
          muted: "#adaba3",
          line: "#2e2d2a",
          input: "#161615",
          inactive: "#8d8b83",
        },
        terminal: {},
      },
    });
    expect(legacyToneSandV1.lightTheme.surface).toBe("#fdfdfc");
    expect(legacyToneSandV1.lightTheme.accent).toBe("#ba5b3c");
    expect(legacyToneSandV1.lightTheme.colors.line).toBe("#eceae6");
    expect(legacyToneSandV1.lightTheme.colors.muted).toBe("#504e4b");
    expect(legacyToneSandV1.darkTheme.accent).toBe("#d27f65");
    expect(legacyToneSandV1.darkTheme.colors.chrome).toBe("#161515");
    expect(legacyToneSandV1.darkTheme.colors.sidebar).toBe("#161515");
    expect(legacyToneSandV1.darkTheme.colors.toolbar).toBe("#1b1a19");
    expect(legacyToneSandV1.darkTheme.colors.line).toBe("#292725");
    expect(
      themeVariables(legacyToneSandV1.darkTheme, "dark")["--tone-bg-elevated"],
    ).toBeUndefined();

    const legacyToneSandV2 = normalizeAppearance({
      mode: "light",
      lightTheme: {
        preset: "codex",
        accent: "#cc3a1d",
        surface: "#fdfdfc",
        ink: "#1a1a17",
        contrast: 45,
        opaqueWindows: false,
        fonts: { ui: "", code: "" },
        colors: { chrome: "#f9f9f8", line: "#ecece9", muted: "#52514c" },
        terminal: {},
      },
      darkTheme: {
        preset: "codex",
        accent: "#c43519",
        surface: "#111110",
        ink: "#f0f0ec",
        contrast: 60,
        opaqueWindows: false,
        fonts: { ui: "", code: "" },
        colors: { chrome: "#141413", line: "#252522", muted: "#b3b1a9" },
        terminal: {},
      },
    });
    expect(legacyToneSandV2.lightTheme.surface).toBe("#fdfdfc");
    expect(legacyToneSandV2.lightTheme.accent).toBe("#ba5b3c");
    expect(legacyToneSandV2.darkTheme.accent).toBe("#d27f65");

    const legacyToneSandV3 = normalizeAppearance({
      mode: "light",
      lightTheme: {
        preset: "codex",
        accent: "#1a1a17",
        surface: "#f7f7f5",
        ink: "#1a1a17",
        contrast: 45,
        opaqueWindows: false,
        fonts: { ui: "", code: "" },
        colors: { chrome: "#f2f2ef", line: "#e6e6e1", muted: "#504f4a" },
        terminal: {},
      },
      darkTheme: {
        preset: "codex",
        accent: "#eeeeec",
        surface: "#111110",
        ink: "#f0f0ec",
        contrast: 60,
        opaqueWindows: false,
        fonts: { ui: "", code: "" },
        colors: { chrome: "#141413", line: "#252522", muted: "#b3b1a9" },
        terminal: {},
      },
    });
    expect(legacyToneSandV3.lightTheme.surface).toBe("#fdfdfc");
    expect(legacyToneSandV3.lightTheme.accent).toBe("#ba5b3c");
    expect(legacyToneSandV3.darkTheme.surface).toBe("#101010");
    expect(legacyToneSandV3.darkTheme.accent).toBe("#d27f65");

    const legacyZinc = normalizeAppearance({
      mode: "light",
      lightTheme: {
        preset: "codex",
        accent: "#0b7fff",
        surface: "#ffffff",
        ink: "#09090b",
        contrast: 45,
        opaqueWindows: false,
        fonts: { ui: "", code: "" },
        colors: { sidebar: "#ffffff", chrome: "#fafafa", line: "#e4e4e7" },
        terminal: {},
      },
      darkTheme: {
        preset: "codex",
        accent: "#4099ff",
        surface: "#09090b",
        ink: "#fafafa",
        contrast: 60,
        opaqueWindows: false,
        fonts: { ui: "", code: "" },
        colors: { sidebar: "#09090b", chrome: "#111113", line: "#27272a" },
        terminal: {},
      },
    });
    expect(legacyZinc.lightTheme.surface).toBe("#fdfdfc");
    expect(legacyZinc.lightTheme.accent).toBe("#ba5b3c");
    expect(legacyZinc.darkTheme.surface).toBe("#101010");
    expect(legacyZinc.darkTheme.accent).toBe("#d27f65");
  });

  it("sameTheme safely returns false instead of throwing on invalid custom font names", () => {
    const corrupted = normalizeAppearance(structuredClone(defaultAppearance));
    corrupted.lightTheme.fonts.ui = "Inter; background: red";
    expect(() => sameTheme(defaultAppearance, corrupted)).not.toThrow();
    expect(sameTheme(defaultAppearance, corrupted)).toBe(false);

    const tooLong = normalizeAppearance(structuredClone(defaultAppearance));
    tooLong.darkTheme.fonts.code = "A".repeat(201);
    expect(() => sameTheme(tooLong, defaultAppearance)).not.toThrow();
    expect(sameTheme(tooLong, defaultAppearance)).toBe(false);

    expect(validateFontName("Inter, PingFang SC")).toBeNull();
    expect(validateFontName("")).toBeNull();
    expect(validateFontName("Menlo; color: red")).toMatch(/不能包含/);
    expect(validateFontName("Foo{bar}")).toMatch(/不能包含/);
    expect(validateFontName("Foo<script>")).toMatch(/不能包含/);
    expect(validateFontName("A".repeat(201))).toMatch(/200/);
  });

  it("keeps default dark --success aligned with Tone v1.2.1 tokens and Solarized Light accent/link at WCAG AA", () => {
    expect(defaultAppearance.darkTheme.colors.success).toBe("#75c3a8");
    expect(defaultAppearance.darkTheme.terminal.green).toBe("#75c3a8");
    const darkVars = themeVariables(defaultAppearance.darkTheme, "dark");
    expect(darkVars["--success"]).toBe("#75c3a8");
    expect(
      contrastRatio(darkVars["--success"] ?? "", darkVars["--paper"] ?? ""),
    ).toBeGreaterThanOrEqual(5.5);
    expect(
      contrastRatio(darkVars["--success"] ?? "", darkVars["--chrome"] ?? ""),
    ).toBeGreaterThanOrEqual(5.5);
    expect(
      contrastRatio(darkVars["--success"] ?? "", darkVars["--tone-bg-elevated"] ?? "#232221"),
    ).toBeGreaterThanOrEqual(5.0);

    const solarizedLight = applyThemePreset(defaultAppearance.lightTheme, "light", "solarized");
    const solarizedVars = themeVariables(solarizedLight, "light");
    expect(
      contrastRatio(solarizedVars["--accent"] ?? "", solarizedVars["--paper"] ?? ""),
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrastRatio(solarizedVars["--link"] ?? "", solarizedVars["--paper"] ?? ""),
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrastRatio(solarizedVars["--accent-ink"] ?? "", solarizedVars["--accent"] ?? ""),
    ).toBeGreaterThanOrEqual(4.5);
  });

  it("keeps elevated cards dark and readable when light theme surface is customized to dark", () => {
    const customDarkOnLight = {
      ...structuredClone(defaultAppearance.lightTheme),
      preset: "custom",
      surface: "#18181b",
      ink: "#fafafa",
      colors: {},
    };
    const vars = themeVariables(customDarkOnLight, "light");
    expect(
      contrastRatio(vars["--ink"] ?? "", vars["--tone-bg-elevated"] ?? ""),
    ).toBeGreaterThanOrEqual(7);
  });

  it("enforces WCAG contrast floors for --subtle/--muted and emits semantic scrollbar tokens across all built-in themes", () => {
    const parseRgbaAlpha = (value: string | undefined): number => {
      const match = /^rgba\(\d+,\s*\d+,\s*\d+,\s*([0-9.]+)\)$/.exec(value ?? "");
      return match ? Number(match[1]) : Number.NaN;
    };

    for (const item of themeCatalog) {
      for (const variant of ["light", "dark"] as const) {
        if (!item[variant]) continue;
        const base =
          variant === "light" ? defaultAppearance.lightTheme : defaultAppearance.darkTheme;
        const theme = applyThemePreset(base, variant, item.id);
        const vars = themeVariables(theme, variant);
        const isHighContrast = item.id === "high-contrast";
        const isAccessible = isHighContrast || item.id === "color-vision";
        const subtleMin = isHighContrast ? 7.0 : isAccessible ? 4.5 : 3.2;

        const elevatedBg =
          vars["--tone-bg-elevated"] ?? (variant === "dark" ? "#222220" : "#ffffff");
        for (const [bgLabel, bgValue] of [
          ["--paper", vars["--paper"] ?? ""],
          ["--input", vars["--input"] ?? ""],
          ["--chrome", vars["--chrome"] ?? ""],
          ["--tone-bg-elevated", elevatedBg],
        ] as const) {
          const ratio = contrastRatio(vars["--subtle"] ?? "", bgValue);
          expect(
            ratio,
            `${item.id}:${variant} --subtle on ${bgLabel}: ${ratio.toFixed(2)} < ${subtleMin}`,
          ).toBeGreaterThanOrEqual(subtleMin);
        }

        for (const bgKey of ["--paper", "--input"] as const) {
          const mutedRatio = contrastRatio(vars["--muted"] ?? "", vars[bgKey] ?? "");
          expect(
            mutedRatio,
            `${item.id}:${variant} --muted on ${bgKey}: ${mutedRatio.toFixed(2)} < 4.5`,
          ).toBeGreaterThanOrEqual(4.5);
        }

        const thumbAlpha = parseRgbaAlpha(vars["--scrollbar-thumb"]);
        const hoverAlpha = parseRgbaAlpha(vars["--scrollbar-thumb-hover"]);
        const activeAlpha = parseRgbaAlpha(vars["--scrollbar-thumb-active"]);
        expect(thumbAlpha).toBeGreaterThanOrEqual(isHighContrast ? 0.58 : 0.24);
        expect(hoverAlpha).toBeGreaterThanOrEqual(isHighContrast ? 0.76 : 0.42);
        expect(activeAlpha).toBeGreaterThan(hoverAlpha);
      }
    }

    // Even when a high-contrast or solarized theme clears explicit inactive color,
    // derived --subtle must still satisfy its WCAG contrast floor.
    const clearedHighContrast = applyThemePreset(
      defaultAppearance.lightTheme,
      "light",
      "high-contrast",
    );
    delete clearedHighContrast.colors.inactive;
    const hcVars = themeVariables(clearedHighContrast, "light");
    expect(contrastRatio(hcVars["--subtle"] ?? "", hcVars["--paper"] ?? "")).toBeGreaterThanOrEqual(
      4.5,
    );
    expect(contrastRatio(hcVars["--subtle"] ?? "", hcVars["--input"] ?? "")).toBeGreaterThanOrEqual(
      4.5,
    );

    const clearedSolarized = applyThemePreset(defaultAppearance.lightTheme, "light", "solarized");
    delete clearedSolarized.colors.inactive;
    const solVars = themeVariables(clearedSolarized, "light");
    expect(
      contrastRatio(solVars["--subtle"] ?? "", solVars["--paper"] ?? ""),
    ).toBeGreaterThanOrEqual(3.2);
  });

  it("hardens custom font validation, preserves full fallback stacks, prevents #NaNNaNNaN on dirty hex, and resets sticky opaqueWindows", () => {
    // Rejects unclosed/misplaced quotes, backslashes, parens, var()/url(), CSS comments, control & BiDi chars
    for (const bad of [
      '"Inter',
      "'Menlo",
      'Inter"foo',
      '"Inter" extra',
      '""',
      "Inter\\003b",
      "var(--ui-font)",
      "url(https://evil.example)",
      "Inter /* comment */",
      "Inter\x00",
      "Inter\x7f",
      "Inter\u0085",
      "Inter\u202e",
    ]) {
      expect(validateFontName(bad), `expected reject for ${JSON.stringify(bad)}`).not.toBeNull();
    }

    // Preserves full fallback stacks (CJK for UI, Instrument Sans for display, IBM Plex Mono for code) and keeps generic families unquoted
    expect(systemUIFont).toContain('"InterVariable"');
    expect(systemDisplayFont).toContain('"Instrument Sans Variable"');
    expect(systemCodeFont).toContain('"IBM Plex Mono"');
    expect(resolveUIFontFamily("")).toBe(systemUIFont);
    expect(resolveDisplayFontFamily("")).toBe(systemDisplayFont);
    expect(resolveUIFontFamily("Inter")).toBe(`"Inter", ${systemUIFont}`);
    expect(resolveDisplayFontFamily("Inter")).toBe(`"Inter", ${systemDisplayFont}`);
    expect(resolveUIFontFamily('"SF Pro Text", system-ui')).toBe(
      `"SF Pro Text", system-ui, ${systemUIFont}`,
    );
    expect(resolveUIFontFamily("var(--bad)")).toBe(systemUIFont);
    expect(resolveCodeFontFamily("")).toBe(systemCodeFont);
    expect(resolveCodeFontFamily("Fira Code")).toBe(`"Fira Code", ${systemCodeFont}`);
    expect(resolveCodeFontFamily("Fira Code, monospace")).toBe(
      `"Fira Code", monospace, ${systemCodeFont}`,
    );
    expect(resolveCodeFontFamily('"Unclosed')).toBe(systemCodeFont);

    const customFontTheme = {
      ...structuredClone(defaultAppearance.lightTheme),
      fonts: { ui: "Inter", code: "Fira Code" },
    };
    const fontVars = themeVariables(customFontTheme, "light");
    expect(fontVars["--ui-font-family"]).toBe(`"Inter", ${systemUIFont}`);
    expect(fontVars["--code-font-family"]).toBe(`"Fira Code", ${systemCodeFont}`);
    expect(fontVars["--tone-font-sans"]).toBe(`"Inter", ${systemUIFont}`);
    expect(fontVars["--tone-font-display"]).toBe(`"Inter", ${systemDisplayFont}`);
    expect(fontVars["--tone-font-mono"]).toBe(`"Fira Code", ${systemCodeFont}`);

    // Dirty hex values never produce #NaNNaNNaN in normalizeAppearance, mix(), themeVariables(), or terminalTheme()
    expect(mix("not-a-hex", "#ffffff", 0.5)).toMatch(/^#[0-9a-f]{6}$/);
    expect(mix("bad", "worse", Number.NaN)).toMatch(/^#[0-9a-f]{6}$/);
    const dirtyNormalized = normalizeAppearance({
      mode: "invalid" as unknown as "light",
      uiFontSize: 999,
      codeFontSize: 2,
      lightTheme: {
        preset: "custom",
        accent: "not-a-hex",
        surface: "#zzz",
        ink: "",
        contrast: Number.NaN,
        opaqueWindows: false,
        fonts: { ui: "var(--evil)", code: 'Menlo"' },
        colors: { chrome: "red", sidebar: "#112233" },
        terminal: { red: "javascript:1", green: "#22aa44" },
      },
      customThemes: [
        {
          name: "无ID旧主题",
          lightTheme: structuredClone(defaultAppearance.lightTheme),
          darkTheme: structuredClone(defaultAppearance.darkTheme),
        },
      ],
    });
    expect(dirtyNormalized.mode).toBe("system");
    expect(dirtyNormalized.uiFontSize).toBe(18);
    expect(dirtyNormalized.codeFontSize).toBe(10);
    expect(dirtyNormalized.lightTheme.accent).toBe(defaultAppearance.lightTheme.accent);
    expect(dirtyNormalized.lightTheme.fonts.ui).toBe("");
    expect(dirtyNormalized.lightTheme.fonts.code).toBe("");
    expect(dirtyNormalized.lightTheme.colors.chrome).toBeUndefined();
    expect(dirtyNormalized.lightTheme.colors.sidebar).toBe("#112233");
    expect(dirtyNormalized.lightTheme.terminal.red).toBeUndefined();
    expect(dirtyNormalized.lightTheme.terminal.green).toBe("#22aa44");
    expect(dirtyNormalized.customThemes[0]?.id).toBeTruthy();

    const safeVars = themeVariables(dirtyNormalized.lightTheme, "light");
    expect(Object.values(safeVars).every((v) => !String(v).includes("NaN"))).toBe(true);
    const safeTerm = terminalTheme(dirtyNormalized.lightTheme, "light");
    expect(Object.values(safeTerm).every((v) => !String(v).includes("NaN"))).toBe(true);

    // Switching from high-contrast (opaqueWindows: true) back to a standard preset resets opaqueWindows to false
    const hc = applyThemePreset(defaultAppearance.lightTheme, "light", "high-contrast");
    expect(hc.opaqueWindows).toBe(true);
    const backToNord = applyThemePreset(hc, "light", "nord");
    expect(backToNord.opaqueWindows).toBe(false);
    const backToCodex = applyThemePreset(hc, "light", "codex");
    expect(backToCodex.opaqueWindows).toBe(false);
  });

  it("normalizes Tone UI v1.2.1 Claude Orange accents, three-tier density, and overlay-only surface knobs with legacy migration", () => {
    expect(defaultAppearance.dhAccent).toBe("terracotta");
    expect(defaultAppearance.dhRadius).toBe("balanced");
    expect(defaultAppearance.dhDensity).toBe("compact");
    expect(defaultAppearance.dhSurface).toBe("glass");
    expect(defaultAppearance.dhMotion).toBe("crisp");
    expect(defaultAppearance.glassClarity).toBe("regular");

    // Invalid values fall back cleanly to Tone v1.2.1 defaults and enforce 12px Claude font floor.
    const normalized = normalizeAppearance({
      dhAccent: "neon" as unknown as "terracotta",
      dhRadius: "huge" as unknown as "balanced",
      dhDensity: "ultra" as unknown as "compact",
      dhSurface: "frosted" as unknown as "glass",
      dhMotion: "bouncy" as unknown as "crisp",
      glassClarity: "invalid" as unknown as "regular",
      claudeFontSize: 11,
    });
    expect(normalized.dhAccent).toBe("terracotta");
    expect(normalized.dhRadius).toBe("balanced");
    expect(normalized.dhDensity).toBe("compact");
    expect(normalized.dhSurface).toBe("glass");
    expect(normalized.dhMotion).toBe("crisp");
    expect(normalized.glassClarity).toBe("regular");
    expect(normalized.claudeFontSize).toBe(12);

    // Legacy persisted accents migrate 1:1 to Tone v12 Flexoki accents.
    const legacyAccents: ReadonlyArray<readonly [string, string]> = [
      ["blue", "cobalt"],
      ["emerald", "forest"],
      ["violet", "indigo"],
      ["amber", "terracotta"],
      ["rose", "crimson"],
      ["mono", "obsidian"],
    ];
    for (const [legacy, expected] of legacyAccents) {
      expect(normalizeAppearance({ dhAccent: legacy as unknown as "terracotta" }).dhAccent).toBe(
        expected,
      );
    }

    // Legacy density and WebGL2 surface modes normalize cleanly into Tone v12 values.
    expect(normalizeAppearance({ dhDensity: "micro" as unknown as "compact" }).dhDensity).toBe(
      "compact",
    );
    expect(
      normalizeAppearance({ dhDensity: "comfortable" as unknown as "compact" }).dhDensity,
    ).toBe("default");
    expect(normalizeAppearance({ dhSurface: "liquid-glass" }).dhSurface).toBe("glass");
    expect(normalizeAppearance({ dhSurface: "crisp" }).dhSurface).toBe("solid");
    expect(normalizeAppearance({ dhSurface: "soft-canvas" }).dhSurface).toBe("solid");
    expect(normalizeAppearance({ dhSurface: "hairline-shadow" }).dhSurface).toBe("solid");

    // Canonical Tone v12 knobs round-trip cleanly.
    const customKnobs = normalizeAppearance({
      dhAccent: "forest",
      dhRadius: "soft",
      dhDensity: "spacious",
      dhSurface: "solid",
      dhMotion: "fluid",
      glassClarity: "frosted",
    });
    expect(customKnobs).toMatchObject({
      dhAccent: "forest",
      dhRadius: "soft",
      dhDensity: "spacious",
      dhSurface: "solid",
      dhMotion: "fluid",
      glassClarity: "frosted",
    });

    // Accent knob updates Tone v12 tokens while preserving monochrome primary CTA and plain Radix Sand panels.
    const forestSolid = themeVariables(defaultAppearance.lightTheme, "light", {
      dhAccent: "forest",
      dhSurface: "solid",
    });
    expect(forestSolid["--tone-accent"]).toBe("#1a7e64");
    expect(forestSolid["--tone-accent-solid"]).toBe("#1a7e64");
    expect(forestSolid["--tone-ink-on-accent"]).toBe("#ffffff");
    expect(forestSolid["--tone-switch-thumb-checked"]).toBe("#ffffff");
    expect(forestSolid["--tone-chart-4"]).toBe("#29a383");
    expect(forestSolid["--tone-primary"]).toBe("#171615");
    expect(forestSolid["--tone-scrim"]).toBe("rgba(17, 17, 16, 0.28)");
    expect(forestSolid["--paper"]).toBe("#fdfdfc");
    expect(forestSolid["--surface"]).toBe("#fdfdfc");
    expect(forestSolid["--tone-bg"]).toBeUndefined();
    expect(forestSolid["--tone-bg-surface"]).toBeUndefined();
    expect(forestSolid["--tone-bg-card"]).toBeUndefined();
    expect(Object.keys(forestSolid).filter((key) => key.startsWith("--dh-"))).toEqual([]);

    const indigoGlassDark = themeVariables(defaultAppearance.darkTheme, "dark", {
      dhAccent: "indigo",
      dhSurface: "glass",
    });
    expect(indigoGlassDark["--tone-accent"]).toBe("#5858d2");
    expect(indigoGlassDark["--tone-accent-ink"]).toBe("#b1a9ff");
    expect(indigoGlassDark["--tone-switch-thumb-checked"]).toBe("#ffffff");
    expect(indigoGlassDark["--tone-primary"]).toBe("#f5f4f2");
    expect(indigoGlassDark["--tone-scrim"]).toBe("rgba(0, 0, 0, 0.58)");
    expect(indigoGlassDark["--tone-chart-4"]).toBe("#5b5bd6");
    expect(Object.keys(indigoGlassDark).filter((key) => key.startsWith("--dh-"))).toEqual([]);

    const nordDark = applyThemePreset(defaultAppearance.darkTheme, "dark", "nord");
    const nordDarkVars = themeVariables(nordDark, "dark");
    expect(nordDarkVars["--tone-chart-1"]).toBe("#f5f4f2");
    expect(Object.keys(nordDarkVars).filter((key) => key.startsWith("--dh-"))).toEqual([]);

    // Accessible high-contrast preset never gets accent/surface overridden by knobs.
    const hc = applyThemePreset(defaultAppearance.lightTheme, "light", "high-contrast");
    const hcVars = themeVariables(hc, "light", { dhAccent: "crimson", dhSurface: "solid" });
    expect(hcVars["--tone-accent"]).toBe("#002b66");
    expect(hcVars["--tone-bg"]).toBe("#ffffff");
    expect(Object.keys(hcVars).filter((key) => key.startsWith("--dh-"))).toEqual([]);
  });
});
