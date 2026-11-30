import {
  presets,
  type TerminalColorKey,
  type ThemeColorKey,
  type ThemeConfig,
  type ThemeFonts,
  type ThemePresetDefinition,
  type ThemeVariant,
} from "./appearance-presets";

export type {
  TerminalColorKey,
  ThemeCatalogItem,
  ThemeColorKey,
  ThemeConfig,
  ThemeFonts,
  ThemePresetDefinition,
  ThemeVariant,
} from "./appearance-presets";
export {
  applyThemePreset,
  getPresetDisplayName,
  presetDisplayName,
  presetGroups,
  presetInfo,
  presetNames,
  presets,
  themeCatalog,
} from "./appearance-presets";

export type AppearanceMode = "system" | ThemeVariant;
export type ReducedMotionPreference = "system" | "on" | "off";

export interface CustomThemeEntry {
  id?: string;
  name: string;
  lightTheme: ThemeConfig;
  darkTheme: ThemeConfig;
}

export interface AppearanceConfig {
  customThemes: CustomThemeEntry[];
  mode: AppearanceMode;
  lightTheme: ThemeConfig;
  darkTheme: ThemeConfig;
  uiFontSize: number;
  codeFontSize: number;
  pointerCursors: boolean;
  fontSmoothing: boolean;
  reducedMotion: ReducedMotionPreference;
}

export interface ThemeDocument {
  format: "cage-theme";
  version: 1;
  name: string;
  lightTheme: ThemeConfig;
  darkTheme: ThemeConfig;
}

export interface ThemeGroupEntry {
  label: string;
  entries: ReadonlyArray<readonly [string, string]>;
}

export const systemUIFont =
  '"Inter", system-ui, -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Noto Sans SC", "Microsoft YaHei", "Hiragino Sans GB", sans-serif';
export const systemCodeFont =
  '"JetBrains Mono", "SF Mono", Menlo, ui-monospace, SFMono-Regular, Consolas, monospace';

const fallbackLightCodex: ThemePresetDefinition = presets.light.codex ?? {
  accent: "#c6613f",
  surface: "#faf9f5",
  ink: "#141413",
  contrast: 45,
  colors: {},
  terminal: {},
};

const fallbackDarkCodex: ThemePresetDefinition = presets.dark.codex ?? {
  accent: "#d97757",
  surface: "#232220",
  ink: "#faf9f5",
  contrast: 60,
  colors: {},
  terminal: {},
};

const legacyZaiLightColors: Readonly<Record<string, string>> = {
  chrome: "#ffffff",
  chromeDark: "#efefef",
  sidebar: "#ececee",
  sidebarInk: "#0d0d0d",
  toolbar: "#f8f8f8",
  toolbarInk: "#0d0d0d",
  strong: "#0d0d0d",
  muted: "#666666",
  line: "#e2e2e4",
  input: "#ffffff",
  hover: "#eaeaea",
  selected: "#e2e2e5",
  selection: "#d6e9ff",
  button: "#0d0d0d",
  buttonInk: "#ffffff",
  link: "#0b7fff",
  focus: "#999999",
  success: "#1e8a3e",
  warning: "#e07b00",
  danger: "#e03131",
  inactive: "#8c8c8c",
};

const legacyZaiDarkColors: Readonly<Record<string, string>> = {
  chrome: "#202020",
  chromeDark: "#2b2b2b",
  sidebar: "#202020",
  sidebarInk: "#f5f5f5",
  toolbar: "#161616",
  toolbarInk: "#f5f5f5",
  strong: "#ffffff",
  muted: "#9a9a9a",
  line: "#2e2e2e",
  input: "#2a2a2a",
  hover: "#2a2a2a",
  selected: "#343434",
  selection: "#264f78",
  button: "#ffffff",
  buttonInk: "#0d0d0d",
  link: "#4099ff",
  focus: "#666666",
  success: "#46bf72",
  warning: "#ff8a30",
  danger: "#ff5c5c",
  inactive: "#737373",
};

function isLegacyDefaultTheme(
  theme: Partial<ThemeConfig> | undefined,
  variant: ThemeVariant,
): boolean {
  if (!theme || (theme.preset && theme.preset !== "codex")) return false;
  const isLight = variant === "light";
  const expectedAccent = isLight ? "#0b7fff" : "#4099ff";
  const expectedSurface = isLight ? "#f8f8f8" : "#161616";
  const expectedInk = isLight ? "#0d0d0d" : "#f5f5f5";
  if (
    theme.accent?.toLowerCase() !== expectedAccent ||
    theme.surface?.toLowerCase() !== expectedSurface ||
    theme.ink?.toLowerCase() !== expectedInk
  ) {
    return false;
  }
  const legacyMap = isLight ? legacyZaiLightColors : legacyZaiDarkColors;
  const colors = theme.colors ?? {};
  return Object.entries(colors).every(
    ([key, value]) => !value || legacyMap[key]?.toLowerCase() === value.toLowerCase(),
  );
}

export const themeFileLimit = 256 * 1024;
export const customThemeLimit = 50;
export const FONT_NAME_MAX_LENGTH = 200;
const hexColor = /^#[0-9a-fA-F]{6}$/;
const invalidFontControlPattern =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: Reject C0/DEL/C1 control characters and Unicode BiDi format characters in font family names
  /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
const invalidFontSyntaxPattern = /[;{}<>()\\]|\/\*|\*\//;
const cssFontFunctionPattern = /\b(?:var|url|calc|env|attr|expression)\s*\(/i;

const GENERIC_FONT_FAMILIES: Readonly<Record<string, string>> = {
  serif: "serif",
  "sans-serif": "sans-serif",
  monospace: "monospace",
  cursive: "cursive",
  fantasy: "fantasy",
  "system-ui": "system-ui",
  "ui-serif": "ui-serif",
  "ui-sans-serif": "ui-sans-serif",
  "ui-monospace": "ui-monospace",
  "ui-rounded": "ui-rounded",
  emoji: "emoji",
  math: "math",
  fangsong: "fangsong",
  "-apple-system": "-apple-system",
  blinkmacsystemfont: "BlinkMacSystemFont",
};

/** Returns whether a value is a strict 6-digit `#rrggbb` hex color string. */
export function isValidHexColor(value: unknown): value is string {
  return typeof value === "string" && hexColor.test(value);
}

function sanitizeHex(value: unknown, fallback: string): string {
  return isValidHexColor(value) ? value : fallback;
}

function parseFontFamilyTokens(font: string): { tokens: string[]; error?: string } {
  if (font.length > FONT_NAME_MAX_LENGTH) {
    return { tokens: [], error: `字体名称不能超过 ${FONT_NAME_MAX_LENGTH} 个字符` };
  }
  if (
    cssFontFunctionPattern.test(font) ||
    invalidFontSyntaxPattern.test(font) ||
    invalidFontControlPattern.test(font)
  ) {
    return { tokens: [], error: "字体名称不能包含 ; { } < > ( ) \\ 或控制字符" };
  }
  const tokens: string[] = [];
  let i = 0;
  const len = font.length;
  while (i < len) {
    while (i < len && /\s/.test(font[i] ?? "")) i++;
    if (i >= len) break;
    const ch = font[i];
    if (ch === ",") {
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      const start = i;
      while (i < len && font[i] !== quote) i++;
      if (i >= len) {
        return { tokens: [], error: "字体名称不能包含未闭合的引号" };
      }
      const segment = font.slice(start, i).trim();
      i++;
      while (i < len && /\s/.test(font[i] ?? "")) i++;
      if (i < len && font[i] !== ",") {
        return { tokens: [], error: "字体名称不能包含位置无效的引号" };
      }
      if (i < len && font[i] === ",") i++;
      if (!segment) {
        return { tokens: [], error: "字体名称不能包含空引号" };
      }
      tokens.push(segment);
    } else {
      const start = i;
      while (i < len && font[i] !== ",") {
        if (font[i] === '"' || font[i] === "'") {
          return { tokens: [], error: "字体名称不能包含未成对或位置无效的引号" };
        }
        i++;
      }
      const segment = font.slice(start, i).trim();
      if (i < len && font[i] === ",") i++;
      if (segment) tokens.push(segment);
    }
  }
  return { tokens };
}

/** Validates custom UI/code font family names before committing to appearance config. */
export function validateFontName(font: unknown): string | null {
  if (typeof font !== "string") return "字体名称无效";
  const parsed = parseFontFamilyTokens(font);
  return parsed.error ?? null;
}

/** Builds a safe CSS/Canvas font-family string that always preserves the complete fallback stack. */
export function resolveFontFamily(font: string | undefined, fallback: string): string {
  if (typeof font !== "string" || !font.trim()) return fallback;
  const parsed = parseFontFamilyTokens(font);
  if (parsed.error || parsed.tokens.length === 0) return fallback;
  const formatted = parsed.tokens.map((token) => {
    const generic = GENERIC_FONT_FAMILIES[token.toLowerCase()];
    return generic ?? `"${token}"`;
  });
  return `${formatted.join(", ")}, ${fallback}`;
}

/** Resolves a custom UI font name while preserving the full CJK/system sans-serif fallback stack. */
export function resolveUIFontFamily(font?: string): string {
  return resolveFontFamily(font, systemUIFont);
}

/** Resolves a custom code/terminal font name while preserving the full monospace fallback stack. */
export function resolveCodeFontFamily(font?: string): string {
  return resolveFontFamily(font, systemCodeFont);
}

/** Returns whether a theme should be treated as high-contrast (disabling translucent window overlays). */
export function isHighContrastTheme(theme: Pick<ThemeConfig, "preset" | "contrast">): boolean {
  return theme.preset === "high-contrast" || theme.contrast >= 85;
}

export const defaultAppearance: AppearanceConfig = {
  customThemes: [],
  mode: "system",
  lightTheme: {
    ...fallbackLightCodex,
    preset: "codex",
    opaqueWindows: false,
    fonts: { ui: "", code: "" },
  },
  darkTheme: {
    ...fallbackDarkCodex,
    preset: "codex",
    opaqueWindows: false,
    fonts: { ui: "", code: "" },
  },
  uiFontSize: 13,
  codeFontSize: 12,
  pointerCursors: false,
  fontSmoothing: true,
  reducedMotion: "system",
};

function sanitizeColorMap<K extends string>(
  raw: unknown,
  allowedKeys: ReadonlySet<string>,
): Partial<Record<K, string>> {
  if (!isPlainObject(raw)) return {};
  const result: Partial<Record<K, string>> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (allowedKeys.has(key) && isValidHexColor(value)) {
      result[key as K] = value;
    }
  }
  return result;
}

function normalizeThemeConfig(
  raw: Partial<ThemeConfig> | undefined,
  fallback: ThemeConfig,
  variant: ThemeVariant,
  allowedColors: ReadonlySet<string>,
  allowedTerminal: ReadonlySet<string>,
): ThemeConfig {
  const input = isPlainObject(raw) ? (raw as Partial<ThemeConfig>) : undefined;
  const rawFonts = isPlainObject(input?.fonts) ? (input.fonts as Partial<ThemeFonts>) : undefined;
  const fonts: ThemeFonts = {
    ui:
      typeof rawFonts?.ui === "string" && validateFontName(rawFonts.ui) === null
        ? rawFonts.ui
        : fallback.fonts.ui,
    code:
      typeof rawFonts?.code === "string" && validateFontName(rawFonts.code) === null
        ? rawFonts.code
        : fallback.fonts.code,
  };
  if (isLegacyDefaultTheme(input, variant)) {
    return {
      ...fallback,
      opaqueWindows:
        typeof input?.opaqueWindows === "boolean" ? input.opaqueWindows : fallback.opaqueWindows,
      colors: { ...fallback.colors },
      terminal: {
        ...fallback.terminal,
        ...sanitizeColorMap<TerminalColorKey>(input?.terminal, allowedTerminal),
      },
      fonts,
    };
  }
  const preset =
    typeof input?.preset === "string" && input.preset.length > 0 && input.preset.length <= 80
      ? input.preset
      : fallback.preset;
  const contrast =
    typeof input?.contrast === "number" && Number.isFinite(input.contrast)
      ? Math.min(100, Math.max(0, Math.round(input.contrast)))
      : fallback.contrast;
  return {
    preset,
    accent: sanitizeHex(input?.accent, fallback.accent),
    surface: sanitizeHex(input?.surface, fallback.surface),
    ink: sanitizeHex(input?.ink, fallback.ink),
    contrast,
    opaqueWindows:
      typeof input?.opaqueWindows === "boolean" ? input.opaqueWindows : fallback.opaqueWindows,
    colors:
      input?.colors !== undefined
        ? sanitizeColorMap<ThemeColorKey>(input.colors, allowedColors)
        : preset === "codex"
          ? { ...fallback.colors }
          : {},
    terminal: sanitizeColorMap<TerminalColorKey>(input?.terminal, allowedTerminal),
    fonts,
  };
}

export function normalizeAppearance(
  value: Partial<AppearanceConfig> | null = {},
): AppearanceConfig {
  const input: Partial<AppearanceConfig> = value && typeof value === "object" ? value : {};
  const allowedColors = new Set(Object.keys(colorTokens));
  const allowedTerminal = new Set(
    terminalColorGroups.flatMap((group) => group.entries.map(([key]) => key)),
  );
  const mode: AppearanceMode =
    input.mode === "light" || input.mode === "dark" || input.mode === "system"
      ? input.mode
      : defaultAppearance.mode;
  const reducedMotion: ReducedMotionPreference =
    input.reducedMotion === "system" ||
    input.reducedMotion === "on" ||
    input.reducedMotion === "off"
      ? input.reducedMotion
      : defaultAppearance.reducedMotion;
  const uiFontSize =
    typeof input.uiFontSize === "number" && Number.isFinite(input.uiFontSize)
      ? Math.min(18, Math.max(12, Math.round(input.uiFontSize)))
      : defaultAppearance.uiFontSize;
  const codeFontSize =
    typeof input.codeFontSize === "number" && Number.isFinite(input.codeFontSize)
      ? Math.min(22, Math.max(10, Math.round(input.codeFontSize)))
      : defaultAppearance.codeFontSize;
  const usedThemeIds = new Set<string>();
  const customThemes: CustomThemeEntry[] = Array.isArray(input.customThemes)
    ? input.customThemes
        .filter((entry): entry is CustomThemeEntry => isPlainObject(entry))
        .map((entry, index) => {
          const rawId = typeof entry.id === "string" ? entry.id.trim() : "";
          let id = rawId;
          if (!id || usedThemeIds.has(id)) {
            let suffix = index + 1;
            id = `custom-theme-${suffix}`;
            while (usedThemeIds.has(id)) {
              suffix += 1;
              id = `custom-theme-${suffix}`;
            }
          }
          usedThemeIds.add(id);
          return {
            id,
            name: typeof entry.name === "string" ? entry.name : "",
            lightTheme: normalizeThemeConfig(
              entry.lightTheme,
              defaultAppearance.lightTheme,
              "light",
              allowedColors,
              allowedTerminal,
            ),
            darkTheme: normalizeThemeConfig(
              entry.darkTheme,
              defaultAppearance.darkTheme,
              "dark",
              allowedColors,
              allowedTerminal,
            ),
          };
        })
    : [];
  return {
    customThemes,
    mode,
    lightTheme: normalizeThemeConfig(
      input.lightTheme,
      defaultAppearance.lightTheme,
      "light",
      allowedColors,
      allowedTerminal,
    ),
    darkTheme: normalizeThemeConfig(
      input.darkTheme,
      defaultAppearance.darkTheme,
      "dark",
      allowedColors,
      allowedTerminal,
    ),
    uiFontSize,
    codeFontSize,
    pointerCursors:
      typeof input.pointerCursors === "boolean"
        ? input.pointerCursors
        : defaultAppearance.pointerCursors,
    fontSmoothing:
      typeof input.fontSmoothing === "boolean"
        ? input.fontSmoothing
        : defaultAppearance.fontSmoothing,
    reducedMotion,
  };
}

export function mix(a: string, b: string, weight: number): string {
  const safeA = isValidHexColor(a) ? a : isValidHexColor(b) ? b : "#808080";
  const safeB = isValidHexColor(b) ? b : safeA;
  const clampedWeight = Number.isFinite(weight) ? Math.min(1, Math.max(0, weight)) : 0;
  const rgb = (hex: string): number[] =>
    [1, 3, 5].map((index) => Number.parseInt(hex.slice(index, index + 2), 16));
  const left = rgb(safeA);
  const right = rgb(safeB);
  return `#${left
    .map((value, index) => {
      const mixed = Math.round(value + ((right[index] ?? 0) - value) * clampedWeight);
      return Math.min(255, Math.max(0, mixed)).toString(16).padStart(2, "0");
    })
    .join("")}`;
}

function luminance(hex: string): number {
  if (!isValidHexColor(hex)) return 0.5;
  const [r = 0, g = 0, b = 0] = [1, 3, 5]
    .map((index) => Number.parseInt(hex.slice(index, index + 2), 16) / 255)
    .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return r * 0.2126 + g * 0.7152 + b * 0.0722;
}

function contrastRatio(left: string, right: string): number {
  const a = luminance(left);
  const b = luminance(right);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

function bestContrastInk(background: string): string {
  return contrastRatio(background, "#ffffff") >= contrastRatio(background, "#141413")
    ? "#ffffff"
    : "#141413";
}

function ensureContrast(
  candidate: string,
  toward: string,
  backgrounds: readonly string[],
  minRatio: number,
): string {
  const minOn = (color: string): number =>
    Math.min(...backgrounds.map((bg) => contrastRatio(color, bg)));
  if (minOn(candidate) >= minRatio) return candidate;
  if (minOn(toward) < minRatio) {
    return minOn(toward) > minOn(candidate) ? toward : candidate;
  }
  let lo = 0;
  let hi = 1;
  let best = toward;
  for (let step = 0; step < 10; step++) {
    const mid = (lo + hi) / 2;
    const probe = mix(candidate, toward, mid);
    if (minOn(probe) >= minRatio) {
      best = probe;
      hi = mid;
    } else {
      lo = mid;
    }
  }
  return best;
}

function hexToRgba(hex: string, alpha: number): string {
  if (!isValidHexColor(hex)) {
    return `rgba(128, 128, 128, ${alpha})`;
  }
  const r = Number.parseInt(hex.slice(1, 3), 16);
  const g = Number.parseInt(hex.slice(3, 5), 16);
  const b = Number.parseInt(hex.slice(5, 7), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export const colorGroups: ThemeGroupEntry[] = [
  {
    label: "界面与层级",
    entries: [
      ["chrome", "面板背景"],
      ["sidebar", "侧栏背景"],
      ["sidebarInk", "侧栏文字"],
      ["toolbar", "工具栏背景"],
      ["toolbarInk", "工具栏文字"],
      ["chromeDark", "次级背景"],
      ["strong", "标题文字"],
      ["muted", "辅助文字"],
      ["line", "边框与分隔线"],
      ["input", "输入框背景"],
    ],
  },
  {
    label: "按钮与交互",
    entries: [
      ["button", "主按钮背景"],
      ["buttonInk", "主按钮文字"],
      ["accentInk", "强调色上的文字"],
      ["link", "链接"],
      ["focus", "焦点边框"],
      ["hover", "悬停背景"],
      ["selected", "选中背景"],
      ["selection", "文本选区"],
    ],
  },
  {
    label: "状态提示",
    entries: [
      ["success", "成功状态"],
      ["warning", "警告状态"],
      ["danger", "错误状态"],
      ["inactive", "未启动状态"],
    ],
  },
];

export const colorTokens = Object.fromEntries(
  colorGroups.flatMap((group) =>
    group.entries.map(([key]) => [key, `--${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`]),
  ),
) as Record<ThemeColorKey, string>;

export const terminalColorGroups: ThemeGroupEntry[] = [
  {
    label: "终端",
    entries: [
      ["background", "背景"],
      ["foreground", "文字"],
      ["cursor", "光标"],
      ["cursorAccent", "光标内文字"],
      ["selectionBackground", "选区背景"],
    ],
  },
  {
    label: "终端 ANSI 配色",
    entries: [
      ["black", "黑色"],
      ["red", "红色"],
      ["green", "绿色"],
      ["yellow", "黄色"],
      ["blue", "蓝色"],
      ["magenta", "品红"],
      ["cyan", "青色"],
      ["white", "白色"],
      ["brightBlack", "亮黑"],
      ["brightRed", "亮红"],
      ["brightGreen", "亮绿"],
      ["brightYellow", "亮黄"],
      ["brightBlue", "亮蓝"],
      ["brightMagenta", "亮品红"],
      ["brightCyan", "亮青"],
      ["brightWhite", "亮白"],
    ],
  },
];

export function themeVariables(theme: ThemeConfig, variant: ThemeVariant): Record<string, string> {
  const fallback = variant === "dark" ? defaultAppearance.darkTheme : defaultAppearance.lightTheme;
  const surface = sanitizeHex(theme.surface, fallback.surface);
  const ink = sanitizeHex(theme.ink, fallback.ink);
  const accent = sanitizeHex(theme.accent, fallback.accent);
  const contrast =
    typeof theme.contrast === "number" && Number.isFinite(theme.contrast)
      ? Math.min(100, Math.max(0, theme.contrast))
      : fallback.contrast;
  const chrome = mix(
    surface,
    ink,
    variant === "dark" ? 0.045 + contrast * 0.0004 : 0.02 + contrast * 0.0005,
  );
  const line =
    variant === "dark"
      ? mix(surface, ink, 0.08 + contrast * 0.0008)
      : mix(surface, ink, 0.085 + contrast * 0.001);
  const defaultMuted = variant === "dark" ? mix(ink, surface, 0.36) : mix(ink, surface, 0.42);
  const defaultSubtle = variant === "dark" ? mix(ink, surface, 0.47) : mix(ink, surface, 0.54);
  const variables: Record<string, string> = {
    "--paper": surface,
    "--chrome": chrome,
    "--chrome-dark": variant === "dark" ? mix(surface, "#000000", 0.24) : mix(surface, ink, 0.05),
    "--ink": ink,
    "--strong": mix(ink, variant === "light" ? "#000000" : "#ffffff", 0.16),
    "--muted": defaultMuted,
    "--subtle": defaultSubtle,
    "--accent": accent,
    "--focus": accent,
    "--input": variant === "dark" ? mix(surface, "#000000", 0.16) : surface,
    "--line": line,
    "--hover": mix(surface, ink, variant === "dark" ? 0.08 : 0.055),
    "--selected": mix(surface, ink, variant === "dark" ? 0.14 : 0.095),
    "--selection": mix(surface, accent, 0.3),
    "--button": ink,
    "--button-ink": surface,
    "--link": accent,
    "--success": variant === "dark" ? "#5cc46a" : "#287d4e",
    "--danger": variant === "dark" ? "#f26d78" : "#c43636",
    "--warning": variant === "dark" ? "#e3b341" : "#b07818",
    "--inactive": defaultSubtle,
    "--ui-font-family": resolveUIFontFamily(theme.fonts?.ui),
    "--code-font-family": resolveCodeFontFamily(theme.fonts?.code),
    "--accent-ink": bestContrastInk(accent),
  };
  for (const [key, value] of Object.entries(theme.colors || {})) {
    const token = colorTokens[key as ThemeColorKey];
    if (token && isValidHexColor(value)) variables[token] = value;
  }
  const resolvedPaper = variables["--paper"] || surface;
  const resolvedChrome = variables["--chrome"] || chrome;
  const resolvedInput = variables["--input"] || resolvedPaper;
  const resolvedInk = variables["--ink"] || ink;
  const resolvedStrong = variables["--strong"] || resolvedInk;
  const resolvedAccent = variables["--accent"] || accent;
  const resolvedDanger = variables["--danger"] || (variant === "dark" ? "#f26d78" : "#c43636");
  const resolvedButton = variables["--button"] || ink;
  const resolvedButtonInk = variables["--button-ink"] || surface;

  const elevatedBase =
    luminance(resolvedChrome) >= luminance(resolvedPaper) ? resolvedChrome : resolvedPaper;
  const isDarkSurface = luminance(resolvedPaper) < 0.25;
  const resolvedElevated =
    variant === "light" && !isDarkSurface
      ? mix(resolvedPaper, "#ffffff", 0.78)
      : mix(elevatedBase, "#ffffff", 0.043);
  variables["--claude-bg-elevated"] = resolvedElevated;

  const isHighContrast = isHighContrastTheme({ preset: theme.preset, contrast });
  const isAccessiblePreset = isHighContrast || theme.preset === "color-vision";
  const textBackgrounds = [resolvedPaper, resolvedInput, resolvedChrome, resolvedElevated];
  const minSubtleContrast = isHighContrast ? 7.0 : isAccessiblePreset ? 4.5 : 3.5;
  const minMutedContrast = isHighContrast ? 7.0 : 4.5;

  if (!isValidHexColor(theme.colors?.muted)) {
    variables["--muted"] = ensureContrast(
      defaultMuted,
      resolvedInk,
      textBackgrounds,
      minMutedContrast,
    );
  }
  if (isValidHexColor(theme.colors?.inactive)) {
    variables["--subtle"] = theme.colors.inactive;
  } else {
    const flooredSubtle = ensureContrast(
      defaultSubtle,
      resolvedInk,
      textBackgrounds,
      minSubtleContrast,
    );
    variables["--subtle"] = flooredSubtle;
    variables["--inactive"] = flooredSubtle;
  }

  const scrollbarBase =
    contrastRatio(resolvedInk, resolvedPaper) < 7 ? resolvedStrong : resolvedInk;
  const scrollbarThumbAlpha = isHighContrast ? 0.58 : theme.preset === "color-vision" ? 0.4 : 0.24;
  const scrollbarHoverAlpha = isHighContrast ? 0.76 : theme.preset === "color-vision" ? 0.58 : 0.42;
  const scrollbarActiveAlpha = isHighContrast
    ? 0.88
    : theme.preset === "color-vision"
      ? 0.72
      : 0.54;
  variables["--scrollbar-thumb"] = hexToRgba(scrollbarBase, scrollbarThumbAlpha);
  variables["--scrollbar-thumb-hover"] = hexToRgba(scrollbarBase, scrollbarHoverAlpha);
  variables["--scrollbar-thumb-active"] = hexToRgba(scrollbarBase, scrollbarActiveAlpha);

  variables["--danger-ink"] = bestContrastInk(resolvedDanger);
  const resolvedAccentInk = variables["--accent-ink"] || bestContrastInk(resolvedAccent);
  const clayNeedsDarkening =
    variant === "light" &&
    resolvedAccentInk.toLowerCase() === "#ffffff" &&
    contrastRatio(resolvedAccent, "#ffffff") < 4.5;
  variables["--claude-btn-clay-bg"] = clayNeedsDarkening
    ? mix(resolvedAccent, "#000000", 0.14)
    : resolvedAccent;
  variables["--claude-btn-clay-fg"] = clayNeedsDarkening
    ? "#ffffff"
    : contrastRatio(resolvedAccent, resolvedAccentInk) >= 4.5
      ? resolvedAccentInk
      : bestContrastInk(resolvedAccent);
  variables["--claude-switch-primary-on"] = variant === "dark" ? resolvedAccent : resolvedButton;
  variables["--claude-switch-thumb-on"] =
    variant === "dark"
      ? luminance(resolvedAccent) > 0.42
        ? "#141413"
        : "#ffffff"
      : resolvedButtonInk;

  variables["--sidebar"] = sanitizeHex(theme.colors?.sidebar, resolvedChrome);
  variables["--sidebar-ink"] = sanitizeHex(theme.colors?.sidebarInk, resolvedInk);
  variables["--toolbar"] = sanitizeHex(theme.colors?.toolbar, resolvedPaper);
  variables["--toolbar-ink"] = sanitizeHex(theme.colors?.toolbarInk, resolvedInk);
  variables["--border"] = variables["--line"] || line;
  variables["--surface"] = resolvedPaper;
  return variables;
}

export function terminalTheme(
  theme: ThemeConfig,
  variant: ThemeVariant,
): Record<TerminalColorKey, string> {
  const fallback = variant === "dark" ? defaultAppearance.darkTheme : defaultAppearance.lightTheme;
  const surface = sanitizeHex(theme.surface, fallback.surface);
  const ink = sanitizeHex(theme.ink, fallback.ink);
  const accent = sanitizeHex(theme.accent, fallback.accent);
  const vars = themeVariables(theme, variant);
  const allowedTerminalKeys = new Set(
    terminalColorGroups.flatMap((group) => group.entries.map(([key]) => key)),
  );
  const safeOverrides = sanitizeColorMap<TerminalColorKey>(theme.terminal, allowedTerminalKeys);
  return {
    background: surface,
    foreground: ink,
    cursor: ink,
    cursorAccent: surface,
    selectionBackground: vars["--selection"] ?? "",
    black: variant === "dark" ? "#202020" : "#242424",
    red: variant === "dark" ? "#f26d78" : "#c43d3d",
    green: variant === "dark" ? "#aad94c" : "#4b7b23",
    yellow: accent,
    blue: variant === "dark" ? "#59c2ff" : "#206bb1",
    magenta: variant === "dark" ? "#d2a6ff" : "#a03e9c",
    cyan: variant === "dark" ? "#95e6cb" : "#187b74",
    white: variant === "dark" ? "#bfbdb6" : "#dadada",
    brightBlack: "#737373",
    brightRed: "#fa7784",
    brightGreen: "#a4d86a",
    brightYellow: "#ffd173",
    brightBlue: "#73d0ff",
    brightMagenta: "#d4bfff",
    brightCyan: "#95e6cb",
    brightWhite: "#ffffff",
    ...safeOverrides,
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function validateTheme(theme: unknown): ThemeConfig {
  if (!isPlainObject(theme)) throw new Error("主题缺少浅色或深色配置");
  const allowed = [
    "preset",
    "accent",
    "surface",
    "ink",
    "contrast",
    "opaqueWindows",
    "fonts",
    "colors",
    "terminal",
  ];
  if (Object.keys(theme).some((key) => !allowed.includes(key))) {
    throw new Error("主题包含不支持的设置");
  }
  if (
    ![theme.accent, theme.surface, theme.ink].every(
      (value): value is string => typeof value === "string" && hexColor.test(value),
    )
  ) {
    throw new Error("颜色须为六位十六进制值，例如 #fdf6e3");
  }
  if (
    typeof theme.preset !== "string" ||
    theme.preset.length > 80 ||
    typeof theme.contrast !== "number" ||
    !Number.isInteger(theme.contrast) ||
    theme.contrast < 0 ||
    theme.contrast > 100 ||
    typeof theme.opaqueWindows !== "boolean"
  ) {
    throw new Error("主题配置无效");
  }
  const fonts = theme.fonts;
  if (
    !isPlainObject(fonts) ||
    Object.keys(fonts).some((key) => key !== "ui" && key !== "code") ||
    [fonts.ui, fonts.code].some((font) => validateFontName(font) !== null)
  ) {
    throw new Error("字体名称无效");
  }
  const fieldChecks: ReadonlyArray<[string, string[]]> = [
    ["colors", Object.keys(colorTokens)],
    ["terminal", terminalColorGroups.flatMap((group) => group.entries.map(([key]) => key))],
  ];
  for (const [field, keys] of fieldChecks) {
    const mapValue = theme[field];
    if (mapValue === undefined) continue;
    if (
      !isPlainObject(mapValue) ||
      Object.entries(mapValue).some(
        ([key, value]) => !keys.includes(key) || typeof value !== "string" || !hexColor.test(value),
      )
    ) {
      throw new Error("元素颜色无效或包含不支持的颜色项目");
    }
  }
  return structuredClone({
    preset: theme.preset,
    accent: theme.accent as string,
    surface: theme.surface as string,
    ink: theme.ink as string,
    contrast: theme.contrast,
    opaqueWindows: theme.opaqueWindows,
    fonts: fonts as unknown as ThemeFonts,
    colors: (theme.colors ?? {}) as Partial<Record<ThemeColorKey, string>>,
    terminal: (theme.terminal ?? {}) as Partial<Record<TerminalColorKey, string>>,
  });
}

export function validateThemeName(name: unknown): string {
  if (typeof name !== "string" || !name.trim() || name.trim().length > 80) {
    throw new Error("请输入 1–80 个字符的主题名称");
  }
  return name.trim();
}

export function themeDocument(
  name: string,
  appearance: Pick<AppearanceConfig, "lightTheme" | "darkTheme">,
): ThemeDocument {
  return {
    format: "cage-theme",
    version: 1,
    name: validateThemeName(name),
    lightTheme: validateTheme(appearance.lightTheme),
    darkTheme: validateTheme(appearance.darkTheme),
  };
}

export function parseThemeDocument(text: string): ThemeDocument {
  if (new TextEncoder().encode(text).length > themeFileLimit) {
    throw new Error("主题文件不能超过 256 KB");
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("无法读取主题，请选择有效的 JSON 文件");
  }
  if (
    !isPlainObject(data) ||
    (data.format !== "cage-theme" && data.format !== "ladybox-theme") ||
    data.version !== 1
  ) {
    throw new Error("不支持的主题格式或版本，请使用 LadyBox 导出的主题文件");
  }
  if (
    Object.keys(data).some(
      (key) => !["format", "version", "name", "lightTheme", "darkTheme"].includes(key),
    )
  ) {
    throw new Error("主题文件包含不支持的设置");
  }
  return themeDocument(String(data.name ?? ""), {
    lightTheme: data.lightTheme as ThemeConfig,
    darkTheme: data.darkTheme as ThemeConfig,
  });
}

export function sameTheme(
  left: Pick<AppearanceConfig, "lightTheme" | "darkTheme">,
  right: Pick<AppearanceConfig, "lightTheme" | "darkTheme">,
): boolean {
  const canonical = (theme: ThemeConfig): string | null => {
    try {
      const valid = validateTheme(theme);
      return JSON.stringify([
        valid.preset,
        valid.accent,
        valid.surface,
        valid.ink,
        valid.contrast,
        valid.opaqueWindows,
        valid.fonts.ui,
        valid.fonts.code,
        Object.entries(valid.colors || {}).sort(),
        Object.entries(valid.terminal || {}).sort(),
      ]);
    } catch {
      return null;
    }
  };
  const leftLight = canonical(left.lightTheme);
  const rightLight = canonical(right.lightTheme);
  const leftDark = canonical(left.darkTheme);
  const rightDark = canonical(right.darkTheme);
  if (leftLight === null || rightLight === null || leftDark === null || rightDark === null) {
    return false;
  }
  return leftLight === rightLight && leftDark === rightDark;
}
