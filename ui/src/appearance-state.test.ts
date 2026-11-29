import { describe, expect, it } from "vitest";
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
  normalizeAppearance,
  parseThemeDocument,
  sameTheme,
  type TerminalColorKey,
  type ThemeColorKey,
  type ThemeVariant,
  terminalColorGroups,
  terminalTheme,
  themeDocument,
  themeVariables,
} from "./appearance-state";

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
    expect(defaultAppearance.lightTheme.accent).toBe("#c6613f");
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
    }
  });

  it("migrates untouched legacy default snapshots to Claude warm parchment and charcoal while keeping custom colors", () => {
    const legacy = normalizeAppearance({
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
    expect(legacy.mode).toBe("light");
    expect(legacy.lightTheme.surface).toBe("#faf9f5");
    expect(legacy.lightTheme.accent).toBe("#c6613f");
    expect(legacy.lightTheme.colors.sidebar).toBe("#f5f4ed");
    expect(legacy.darkTheme.surface).toBe("#161616");
    expect(legacy.darkTheme.colors.chrome).toBe("#123456");
  });
});
