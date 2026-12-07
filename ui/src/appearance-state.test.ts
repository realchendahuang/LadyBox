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
  resolveUIFontFamily,
  sameTheme,
  systemCodeFont,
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
    expect(defaultAppearance.lightTheme.accent).toBe("#0b7fff");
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
      expect(contrastRatio(vars["--ink"] ?? "", vars["--muted"] ?? "")).toBeGreaterThanOrEqual(2.2);
      expect(contrastRatio(vars["--muted"] ?? "", vars["--paper"] ?? "")).toBeGreaterThanOrEqual(
        3.6,
      );
      expect(contrastRatio(vars["--subtle"] ?? "", vars["--paper"] ?? "")).toBeGreaterThanOrEqual(
        4.5,
      );
      expect(
        contrastRatio(vars["--dh-ink-on-primary"] ?? "", vars["--dh-primary"] ?? ""),
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(vars["--dh-ink-on-danger"] ?? "", vars["--dh-danger-solid"] ?? ""),
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(vars["--danger-ink"] ?? "", vars["--danger"] ?? ""),
      ).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("dark mode maintains distinct Dahuang obsidian elevation and accessible subtle/primary contrast", () => {
    const vars = themeVariables(defaultAppearance.darkTheme, "dark");
    expect(vars["--sidebar"]).toBe("#09090b");
    expect(vars["--paper"]).toBe("#09090b");
    expect(vars["--chrome"]).toBe("#111113");
    expect(vars["--dh-bg-elevated"]).toBe("#18181b");
    expect(vars["--subtle"]).toBe("#8e8e96");
    expect(vars["--dh-primary"]).toBe("#fafafa");
    expect(vars["--dh-ink-on-primary"]).toBe("#09090b");
    expect(contrastRatio(vars["--subtle"] ?? "", vars["--paper"] ?? "")).toBeGreaterThanOrEqual(
      4.5,
    );
    expect(
      contrastRatio(vars["--accent-ink"] ?? "", vars["--accent"] ?? ""),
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

  it("migrates untouched legacy Zai and Claude default snapshots to Dahuang UI while keeping custom colors", () => {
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
    expect(legacyZai.lightTheme.surface).toBe("#ffffff");
    expect(legacyZai.lightTheme.accent).toBe("#0b7fff");
    expect(legacyZai.lightTheme.colors.sidebar).toBe("#ffffff");
    expect(legacyZai.lightTheme.colors.chrome).toBe("#fafafa");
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
    expect(legacyClaude.lightTheme.surface).toBe("#ffffff");
    expect(legacyClaude.lightTheme.accent).toBe("#0b7fff");
    expect(legacyClaude.darkTheme.surface).toBe("#09090b");
    expect(legacyClaude.darkTheme.accent).toBe("#4099ff");
    expect(legacyClaude.darkTheme.colors.chrome).toBe("#111113");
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

  it("keeps default dark --success aligned with tokens.css and Solarized Light accent/link at WCAG AA", () => {
    expect(defaultAppearance.darkTheme.colors.success).toBe("#34d399");
    expect(defaultAppearance.darkTheme.terminal.green).toBe("#34d399");
    const darkVars = themeVariables(defaultAppearance.darkTheme, "dark");
    expect(darkVars["--success"]).toBe("#34d399");
    expect(
      contrastRatio(darkVars["--success"] ?? "", darkVars["--paper"] ?? ""),
    ).toBeGreaterThanOrEqual(5.5);
    expect(
      contrastRatio(darkVars["--success"] ?? "", darkVars["--chrome"] ?? ""),
    ).toBeGreaterThanOrEqual(5.5);
    expect(
      contrastRatio(darkVars["--success"] ?? "", darkVars["--dh-bg-elevated"] ?? ""),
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
      contrastRatio(vars["--ink"] ?? "", vars["--dh-bg-elevated"] ?? ""),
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

        for (const bgKey of ["--paper", "--input", "--chrome", "--dh-bg-elevated"] as const) {
          const ratio = contrastRatio(vars["--subtle"] ?? "", vars[bgKey] ?? "");
          expect(
            ratio,
            `${item.id}:${variant} --subtle on ${bgKey}: ${ratio.toFixed(2)} < ${subtleMin}`,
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

    // Preserves full fallback stacks (CJK for UI, monospace for code/terminal) and keeps generic families unquoted
    expect(resolveUIFontFamily("")).toBe(systemUIFont);
    expect(resolveUIFontFamily("Inter")).toBe(`"Inter", ${systemUIFont}`);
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

  it("normalizes Dahuang UI v10.0 theme knobs with safe defaults and applies accent/surface tokens without clobbering custom or accessible presets", () => {
    expect(defaultAppearance.dhAccent).toBe("blue");
    expect(defaultAppearance.dhRadius).toBe("balanced");
    expect(defaultAppearance.dhDensity).toBe("comfortable");
    expect(defaultAppearance.dhSurface).toBe("liquid-glass");
    expect(defaultAppearance.dhMotion).toBe("crisp");

    // Legacy payloads missing v10.0 knobs or holding invalid values fall back cleanly.
    const normalized = normalizeAppearance({
      dhAccent: "neon" as unknown as "blue",
      dhRadius: "huge" as unknown as "balanced",
      dhDensity: "ultra" as unknown as "comfortable",
      dhSurface: "frosted" as unknown as "liquid-glass",
      dhMotion: "bouncy" as unknown as "crisp",
    });
    expect(normalized.dhAccent).toBe("blue");
    expect(normalized.dhRadius).toBe("balanced");
    expect(normalized.dhDensity).toBe("comfortable");
    expect(normalized.dhSurface).toBe("liquid-glass");
    expect(normalized.dhMotion).toBe("crisp");

    // Valid v10.0 knobs round-trip through normalizeAppearance.
    const customKnobs = normalizeAppearance({
      dhAccent: "emerald",
      dhRadius: "soft",
      dhDensity: "compact",
      dhSurface: "soft-canvas",
      dhMotion: "fluid",
    });
    expect(customKnobs).toMatchObject({
      dhAccent: "emerald",
      dhRadius: "soft",
      dhDensity: "compact",
      dhSurface: "soft-canvas",
      dhMotion: "fluid",
    });

    // Accent + surface knobs update Dahuang codex tokens while preserving monochrome primary CTA.
    const emeraldSoft = themeVariables(defaultAppearance.lightTheme, "light", {
      dhAccent: "emerald",
      dhSurface: "soft-canvas",
    });
    expect(emeraldSoft["--dh-accent"]).toBe("#10b981");
    expect(emeraldSoft["--dh-chart-4"]).toBe("#10b981");
    expect(emeraldSoft["--dh-primary"]).toBe("#09090b");
    expect(emeraldSoft["--dh-bg"]).toBe("#fafafa");
    expect(emeraldSoft["--dh-bg-card"]).toBe("#ffffff");

    const liquidGlassDark = themeVariables(defaultAppearance.darkTheme, "dark", {
      dhAccent: "violet",
      dhSurface: "liquid-glass",
    });
    expect(liquidGlassDark["--dh-accent"]).toBe("#a78bfa");
    expect(liquidGlassDark["--dh-primary"]).toBe("#fafafa");
    expect(liquidGlassDark["--dh-scrim"]).toBe("rgba(0, 0, 0, 0.58)");
    expect(liquidGlassDark["--dh-chart-1"]).toBe("#fafafa");

    // Accessible high-contrast preset never gets accent/surface overridden by knobs.
    const hc = applyThemePreset(defaultAppearance.lightTheme, "light", "high-contrast");
    const hcVars = themeVariables(hc, "light", { dhAccent: "rose", dhSurface: "soft-canvas" });
    expect(hcVars["--dh-accent"]).toBe("#002b66");
    expect(hcVars["--dh-bg"]).toBe("#ffffff");

    // Tone UI v12.0 (--tone-*) live variables & glassClarity backward-compatible normalization.
    expect(defaultAppearance.glassClarity).toBe("regular");
    expect(
      normalizeAppearance({ glassClarity: "invalid" as unknown as "regular" }).glassClarity,
    ).toBe("regular");
    expect(normalizeAppearance({ glassClarity: "frosted" }).glassClarity).toBe("frosted");
    expect(emeraldSoft["--tone-accent"]).toBe("#10b981");
    expect(emeraldSoft["--tone-primary"]).toBe("#09090b");
    expect(liquidGlassDark["--tone-primary"]).toBe("#fafafa");
    expect(liquidGlassDark["--tone-scrim"]).toBe("rgba(0, 0, 0, 0.58)");
  });
});
