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
export type DhAccentPreset = "blue" | "emerald" | "violet" | "amber" | "rose" | "mono";
export type DhRadiusPreset = "sharp" | "balanced" | "soft";
export type DhDensityPreset = "micro" | "compact" | "comfortable" | "spacious";
export type DhSurfacePreset = "liquid-glass" | "crisp" | "soft-canvas" | "hairline-shadow";
export type DhMotionPreset = "instant" | "crisp" | "fluid";
export type ToneGlassClarity = "clear" | "regular" | "frosted" | "tinted";

export interface DahuangThemeKnobs {
  dhAccent: DhAccentPreset;
  dhRadius: DhRadiusPreset;
  dhDensity: DhDensityPreset;
  dhSurface: DhSurfacePreset;
  dhMotion: DhMotionPreset;
  glassClarity: ToneGlassClarity;
}

export const DH_ACCENT_OPTIONS: ReadonlyArray<{ value: DhAccentPreset; label: string }> = [
  { value: "blue", label: "功能蓝" },
  { value: "emerald", label: "翠绿" },
  { value: "violet", label: "靛紫" },
  { value: "amber", label: "琥珀" },
  { value: "rose", label: "玫瑰" },
  { value: "mono", label: "纯墨" },
];

export const DH_RADIUS_OPTIONS: ReadonlyArray<{ value: DhRadiusPreset; label: string }> = [
  { value: "sharp", label: "锐利" },
  { value: "balanced", label: "均衡" },
  { value: "soft", label: "圆润" },
];

export const DH_DENSITY_OPTIONS: ReadonlyArray<{ value: DhDensityPreset; label: string }> = [
  { value: "micro", label: "极紧" },
  { value: "compact", label: "紧凑" },
  { value: "comfortable", label: "舒适" },
  { value: "spacious", label: "宽松" },
];

export const DH_SURFACE_OPTIONS: ReadonlyArray<{ value: DhSurfacePreset; label: string }> = [
  { value: "liquid-glass", label: "液态玻璃" },
  { value: "crisp", label: "纯面" },
  { value: "soft-canvas", label: "柔底" },
  { value: "hairline-shadow", label: "微影" },
];

export const DH_MOTION_OPTIONS: ReadonlyArray<{ value: DhMotionPreset; label: string }> = [
  { value: "instant", label: "即时" },
  { value: "crisp", label: "利落" },
  { value: "fluid", label: "流畅" },
];

export const TONE_GLASS_CLARITY_OPTIONS: ReadonlyArray<{
  value: ToneGlassClarity;
  label: string;
}> = [
  { value: "clear", label: "通透" },
  { value: "regular", label: "均衡" },
  { value: "frosted", label: "磨砂" },
  { value: "tinted", label: "浓雾" },
];

export const GLASS_CLARITY_OPTIONS = TONE_GLASS_CLARITY_OPTIONS;

const DH_ACCENT_SET = new Set<string>(DH_ACCENT_OPTIONS.map((item) => item.value));
const DH_RADIUS_SET = new Set<string>(DH_RADIUS_OPTIONS.map((item) => item.value));
const DH_DENSITY_SET = new Set<string>(DH_DENSITY_OPTIONS.map((item) => item.value));
const DH_SURFACE_SET = new Set<string>(DH_SURFACE_OPTIONS.map((item) => item.value));
const DH_MOTION_SET = new Set<string>(DH_MOTION_OPTIONS.map((item) => item.value));
const TONE_GLASS_CLARITY_SET = new Set<string>(
  TONE_GLASS_CLARITY_OPTIONS.map((item) => item.value),
);

interface DhAccentPalette {
  accent: string;
  hover: string;
  ink: string;
  soft: string;
  border: string;
  ring: string;
  chart4: string;
}

const DH_ACCENT_PALETTES: Readonly<Record<DhAccentPreset, Record<ThemeVariant, DhAccentPalette>>> =
  {
    blue: {
      light: {
        accent: "#0b7fff",
        hover: "#0066dd",
        ink: "#0066dd",
        soft: "#eff6ff",
        border: "#bfdbfe",
        ring: "rgba(11, 127, 255, 0.28)",
        chart4: "#0b7fff",
      },
      dark: {
        accent: "#4099ff",
        hover: "#60aaff",
        ink: "#7dc0ff",
        soft: "rgba(64, 153, 255, 0.14)",
        border: "rgba(64, 153, 255, 0.3)",
        ring: "rgba(64, 153, 255, 0.35)",
        chart4: "#4099ff",
      },
    },
    emerald: {
      light: {
        accent: "#10b981",
        hover: "#059669",
        ink: "#047857",
        soft: "#ecfdf5",
        border: "#a7f3d0",
        ring: "rgba(16, 185, 129, 0.28)",
        chart4: "#10b981",
      },
      dark: {
        accent: "#34d399",
        hover: "#6ee7b7",
        ink: "#6ee7b7",
        soft: "rgba(52, 211, 153, 0.14)",
        border: "rgba(52, 211, 153, 0.3)",
        ring: "rgba(52, 211, 153, 0.35)",
        chart4: "#34d399",
      },
    },
    violet: {
      light: {
        accent: "#7c3aed",
        hover: "#6d28d9",
        ink: "#6d28d9",
        soft: "#f5f3ff",
        border: "#ddd6fe",
        ring: "rgba(124, 58, 237, 0.28)",
        chart4: "#7c3aed",
      },
      dark: {
        accent: "#a78bfa",
        hover: "#c4b5fd",
        ink: "#c4b5fd",
        soft: "rgba(167, 139, 250, 0.14)",
        border: "rgba(167, 139, 250, 0.3)",
        ring: "rgba(167, 139, 250, 0.35)",
        chart4: "#a78bfa",
      },
    },
    amber: {
      light: {
        accent: "#d97706",
        hover: "#b45309",
        ink: "#92400e",
        soft: "#fffbeb",
        border: "#fde68a",
        ring: "rgba(217, 119, 6, 0.28)",
        chart4: "#d97706",
      },
      dark: {
        accent: "#fbbf24",
        hover: "#fcd34d",
        ink: "#fcd34d",
        soft: "rgba(251, 191, 36, 0.14)",
        border: "rgba(251, 191, 36, 0.3)",
        ring: "rgba(251, 191, 36, 0.35)",
        chart4: "#fbbf24",
      },
    },
    rose: {
      light: {
        accent: "#e11d48",
        hover: "#be123c",
        ink: "#be123c",
        soft: "#fff1f2",
        border: "#fecdd3",
        ring: "rgba(225, 29, 72, 0.28)",
        chart4: "#e11d48",
      },
      dark: {
        accent: "#fb7185",
        hover: "#fda4af",
        ink: "#fda4af",
        soft: "rgba(251, 113, 133, 0.14)",
        border: "rgba(251, 113, 133, 0.3)",
        ring: "rgba(251, 113, 133, 0.35)",
        chart4: "#fb7185",
      },
    },
    mono: {
      light: {
        accent: "#09090b",
        hover: "#27272a",
        ink: "#09090b",
        soft: "#f4f4f5",
        border: "#d4d4d8",
        ring: "rgba(9, 9, 11, 0.2)",
        chart4: "#27272a",
      },
      dark: {
        accent: "#fafafa",
        hover: "#e4e4e7",
        ink: "#fafafa",
        soft: "rgba(255, 255, 255, 0.1)",
        border: "rgba(255, 255, 255, 0.22)",
        ring: "rgba(250, 250, 250, 0.28)",
        chart4: "#d4d4d8",
      },
    },
  };

export interface CustomThemeEntry {
  id?: string;
  name: string;
  lightTheme: ThemeConfig;
  darkTheme: ThemeConfig;
}

export interface AppearanceConfig extends DahuangThemeKnobs {
  customThemes: CustomThemeEntry[];
  mode: AppearanceMode;
  lightTheme: ThemeConfig;
  darkTheme: ThemeConfig;
  uiFontSize: number;
  codeFontSize: number;
  claudeFontSize: number;
  pointerCursors: boolean;
  fontSmoothing: boolean;
  soundEffects: boolean;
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
  '"Geist Variable", "Geist", "Tone CJK Sans", -apple-system, BlinkMacSystemFont, "PingFang SC", "HarmonyOS Sans SC", "MiSans", "Hiragino Sans GB", "Noto Sans SC", "Microsoft YaHei UI", sans-serif';
export const systemCodeFont =
  '"Geist Mono Variable", "Geist Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "PingFang SC", "HarmonyOS Sans SC", "Microsoft YaHei UI", "Noto Sans SC", monospace';

const fallbackLightCodex: ThemePresetDefinition = presets.light.codex ?? {
  accent: "#0b7fff",
  surface: "#ffffff",
  ink: "#09090b",
  contrast: 45,
  colors: {},
  terminal: {},
};

const fallbackDarkCodex: ThemePresetDefinition = presets.dark.codex ?? {
  accent: "#4099ff",
  surface: "#09090b",
  ink: "#fafafa",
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

const legacyClaudeLightColors: Readonly<Record<string, string>> = {
  chrome: "#f5f4ed",
  chromeDark: "#f0eee6",
  sidebar: "#f5f4ed",
  sidebarInk: "#141413",
  toolbar: "#faf9f5",
  toolbarInk: "#141413",
  strong: "#141413",
  muted: "#5e5d59",
  line: "#e2dfd5",
  input: "#ffffff",
  hover: "#f0eee6",
  selected: "#e8e6dc",
  selection: "#ebc9b7",
  button: "#141413",
  buttonInk: "#faf9f5",
  accentInk: "#ffffff",
  link: "#c6613f",
  focus: "#c46849",
  success: "#457a68",
  warning: "#b86523",
  danger: "#bf4d43",
  inactive: "#73726c",
};

const legacyClaudeDarkColors: Readonly<Record<string, string>> = {
  chrome: "#2d2c29",
  chromeDark: "#1a1918",
  sidebar: "#1a1918",
  sidebarInk: "#faf9f5",
  toolbar: "#232220",
  toolbarInk: "#faf9f5",
  strong: "#faf9f5",
  muted: "#a8a69e",
  line: "#44433e",
  input: "#1d1c1a",
  hover: "#353430",
  selected: "#41403b",
  selection: "#4a372f",
  button: "#faf9f5",
  buttonInk: "#141413",
  accentInk: "#141413",
  link: "#e48a6b",
  focus: "#d97757",
  success: "#79b8a2",
  warning: "#d98d52",
  danger: "#d96b62",
  inactive: "#939188",
};

function matchesLegacyMap(
  colors: Partial<Record<ThemeColorKey, string>> | undefined,
  legacyMap: Readonly<Record<string, string>>,
): boolean {
  return Object.entries(colors ?? {}).every(
    ([key, value]) => !value || legacyMap[key]?.toLowerCase() === value.toLowerCase(),
  );
}

function isLegacyDefaultTheme(
  theme: Partial<ThemeConfig> | undefined,
  variant: ThemeVariant,
): boolean {
  if (!theme || (theme.preset && theme.preset !== "codex")) return false;
  const isLight = variant === "light";
  const accent = theme.accent?.toLowerCase();
  const surface = theme.surface?.toLowerCase();
  const ink = theme.ink?.toLowerCase();

  // 1. Legacy Zai default snapshots
  if (
    accent === (isLight ? "#0b7fff" : "#4099ff") &&
    surface === (isLight ? "#f8f8f8" : "#161616") &&
    ink === (isLight ? "#0d0d0d" : "#f5f5f5") &&
    matchesLegacyMap(theme.colors, isLight ? legacyZaiLightColors : legacyZaiDarkColors)
  ) {
    return true;
  }

  // 2. Legacy Claude warm parchment / charcoal default snapshots
  const matchesClaudeTriplet = isLight
    ? accent === "#c6613f" && surface === "#faf9f5" && ink === "#141413"
    : accent === "#d97757" && (surface === "#232220" || surface === "#262624") && ink === "#faf9f5";
  if (
    matchesClaudeTriplet &&
    matchesLegacyMap(theme.colors, isLight ? legacyClaudeLightColors : legacyClaudeDarkColors)
  ) {
    return true;
  }

  return false;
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

/** Resolves the Claude Code chat font name, falling back to UI font then system sans-serif stack. */
export function resolveClaudeFontFamily(claudeFont?: string, uiFont?: string): string {
  const effective = claudeFont?.trim() ? claudeFont : uiFont;
  return resolveFontFamily(effective, systemUIFont);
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
    fonts: { ui: "", code: "", claude: "" },
  },
  darkTheme: {
    ...fallbackDarkCodex,
    preset: "codex",
    opaqueWindows: false,
    fonts: { ui: "", code: "", claude: "" },
  },
  uiFontSize: 13,
  codeFontSize: 12,
  claudeFontSize: 14,
  pointerCursors: false,
  fontSmoothing: true,
  soundEffects: false,
  reducedMotion: "system",
  dhAccent: "blue",
  dhRadius: "balanced",
  dhDensity: "comfortable",
  dhSurface: "liquid-glass",
  dhMotion: "crisp",
  glassClarity: "regular",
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
    ...(typeof rawFonts?.claude === "string" && validateFontName(rawFonts.claude) === null
      ? { claude: rawFonts.claude }
      : { claude: fallback.fonts.claude ?? "" }),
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
  const claudeFontSize =
    typeof input.claudeFontSize === "number" &&
    Number.isFinite(input.claudeFontSize) &&
    input.claudeFontSize > 0
      ? Math.min(22, Math.max(11, Math.round(input.claudeFontSize)))
      : defaultAppearance.claudeFontSize;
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
    claudeFontSize,
    pointerCursors:
      typeof input.pointerCursors === "boolean"
        ? input.pointerCursors
        : defaultAppearance.pointerCursors,
    fontSmoothing:
      typeof input.fontSmoothing === "boolean"
        ? input.fontSmoothing
        : defaultAppearance.fontSmoothing,
    soundEffects:
      typeof input.soundEffects === "boolean" ? input.soundEffects : defaultAppearance.soundEffects,
    reducedMotion,
    dhAccent:
      typeof input.dhAccent === "string" && DH_ACCENT_SET.has(input.dhAccent)
        ? (input.dhAccent as DhAccentPreset)
        : defaultAppearance.dhAccent,
    dhRadius:
      typeof input.dhRadius === "string" && DH_RADIUS_SET.has(input.dhRadius)
        ? (input.dhRadius as DhRadiusPreset)
        : defaultAppearance.dhRadius,
    dhDensity:
      typeof input.dhDensity === "string" && DH_DENSITY_SET.has(input.dhDensity)
        ? (input.dhDensity as DhDensityPreset)
        : defaultAppearance.dhDensity,
    dhSurface:
      typeof input.dhSurface === "string" && DH_SURFACE_SET.has(input.dhSurface)
        ? (input.dhSurface as DhSurfacePreset)
        : defaultAppearance.dhSurface,
    dhMotion:
      typeof input.dhMotion === "string" && DH_MOTION_SET.has(input.dhMotion)
        ? (input.dhMotion as DhMotionPreset)
        : defaultAppearance.dhMotion,
    glassClarity:
      typeof input.glassClarity === "string" && TONE_GLASS_CLARITY_SET.has(input.glassClarity)
        ? (input.glassClarity as ToneGlassClarity)
        : defaultAppearance.glassClarity,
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
  return contrastRatio(background, "#ffffff") >= contrastRatio(background, "#09090b")
    ? "#ffffff"
    : "#09090b";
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

export function themeVariables(
  theme: ThemeConfig,
  variant: ThemeVariant,
  knobs?: Partial<DahuangThemeKnobs>,
): Record<string, string> {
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
    "--success": variant === "dark" ? "#34d399" : "#15803d",
    "--danger": variant === "dark" ? "#f87171" : "#dc2626",
    "--warning": variant === "dark" ? "#fbbf24" : "#a16207",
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
  const resolvedChromeDark =
    variables["--chrome-dark"] ||
    (variant === "dark" ? mix(surface, "#000000", 0.24) : mix(surface, ink, 0.05));
  const resolvedInput = variables["--input"] || resolvedPaper;
  const resolvedInk = variables["--ink"] || ink;
  const resolvedStrong = variables["--strong"] || resolvedInk;
  const resolvedAccent = variables["--accent"] || accent;
  const resolvedLink = variables["--link"] || resolvedAccent;
  const resolvedLine = variables["--line"] || line;
  const resolvedHover =
    variables["--hover"] || mix(surface, ink, variant === "dark" ? 0.08 : 0.055);
  const resolvedSelected =
    variables["--selected"] || mix(surface, ink, variant === "dark" ? 0.14 : 0.095);
  const resolvedSuccess = variables["--success"] || (variant === "dark" ? "#34d399" : "#15803d");
  const resolvedWarning = variables["--warning"] || (variant === "dark" ? "#fbbf24" : "#a16207");
  const resolvedDanger = variables["--danger"] || (variant === "dark" ? "#f87171" : "#dc2626");
  const resolvedButton = variables["--button"] || ink;
  const resolvedButtonInk = variables["--button-ink"] || surface;

  const isDarkSurface = luminance(resolvedPaper) < 0.25;
  const isDefaultObsidian =
    isDarkSurface &&
    resolvedPaper.toLowerCase() === "#09090b" &&
    resolvedChrome.toLowerCase() === "#111113";
  const elevatedBase =
    luminance(resolvedChrome) >= luminance(resolvedPaper) ? resolvedChrome : resolvedPaper;
  const resolvedCard = isDarkSurface ? resolvedChrome : resolvedPaper;
  const resolvedElevated = isDefaultObsidian
    ? "#18181b"
    : variant === "light" && !isDarkSurface
      ? mix(resolvedPaper, "#ffffff", 0.78)
      : mix(elevatedBase, "#ffffff", 0.043);
  const resolvedMutedBg = isDefaultObsidian
    ? "#27272a"
    : isDarkSurface
      ? mix(resolvedChrome, resolvedInk, 0.1)
      : resolvedChromeDark;

  const isHighContrast = isHighContrastTheme({ preset: theme.preset, contrast });
  const isAccessiblePreset = isHighContrast || theme.preset === "color-vision";
  const textBackgrounds = [
    resolvedPaper,
    resolvedInput,
    resolvedChrome,
    resolvedCard,
    resolvedElevated,
  ];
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

  const resolvedMuted = variables["--muted"] || defaultMuted;
  const resolvedSubtle = variables["--subtle"] || defaultSubtle;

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
  variables["--sidebar"] = sanitizeHex(theme.colors?.sidebar, resolvedChrome);
  variables["--sidebar-ink"] = sanitizeHex(theme.colors?.sidebarInk, resolvedInk);
  variables["--toolbar"] = sanitizeHex(theme.colors?.toolbar, resolvedPaper);
  variables["--toolbar-ink"] = sanitizeHex(theme.colors?.toolbarInk, resolvedInk);
  variables["--border"] = resolvedLine;
  variables["--surface"] = resolvedPaper;

  // Dynamic Dahuang UI (--dh-*) semantic bridge so both default and custom presets stay cohesive.
  const isDefaultLight =
    !isDarkSurface &&
    resolvedPaper.toLowerCase() === "#ffffff" &&
    resolvedInk.toLowerCase() === "#09090b" &&
    resolvedLine.toLowerCase() === "#e4e4e7";
  const resolvedDangerSolid = isAccessiblePreset ? resolvedDanger : "#dc2626";
  const resolvedDangerOnSolid = isAccessiblePreset ? bestContrastInk(resolvedDanger) : "#ffffff";

  variables["--dh-bg"] = resolvedPaper;
  variables["--dh-bg-surface"] = resolvedCard;
  variables["--dh-bg-card"] = resolvedCard;
  variables["--dh-bg-sidebar"] = variables["--sidebar"];
  variables["--dh-bg-recessed"] = isDefaultObsidian ? "#0c0c0e" : resolvedChrome;
  variables["--dh-bg-subtle"] = isDefaultObsidian ? "#141416" : resolvedChrome;
  variables["--dh-bg-muted"] = resolvedMutedBg;
  variables["--dh-bg-elevated"] = resolvedElevated;
  variables["--dh-bg-popover"] = resolvedElevated;
  variables["--dh-bg-input"] = resolvedInput;
  variables["--dh-bg-hover"] = isDefaultObsidian
    ? "rgba(255, 255, 255, 0.055)"
    : isDefaultLight
      ? "rgba(9, 9, 11, 0.04)"
      : resolvedHover;
  variables["--dh-bg-selected"] = isDefaultObsidian
    ? "rgba(255, 255, 255, 0.09)"
    : resolvedSelected;
  variables["--dh-bg-active"] = isDefaultObsidian
    ? "rgba(255, 255, 255, 0.12)"
    : isDefaultLight
      ? "rgba(9, 9, 11, 0.07)"
      : resolvedSelected;
  variables["--dh-bg-bubble"] = isDefaultObsidian ? "#18181b" : resolvedMutedBg;

  variables["--dh-ink"] = resolvedInk;
  variables["--dh-ink-secondary"] = isDefaultObsidian
    ? "#d4d4d8"
    : isDefaultLight
      ? "#3f3f46"
      : mix(resolvedInk, resolvedPaper, 0.22);
  variables["--dh-ink-muted"] = resolvedMuted;
  variables["--dh-ink-faint"] = resolvedSubtle;

  variables["--dh-primary"] = resolvedButton;
  variables["--dh-primary-hover"] = isDefaultObsidian
    ? "#e4e4e7"
    : isDefaultLight
      ? "#27272a"
      : mix(resolvedButton, resolvedButtonInk, 0.14);
  variables["--dh-primary-active"] = isDefaultObsidian
    ? "#ffffff"
    : isDefaultLight
      ? "#000000"
      : resolvedButton;
  variables["--dh-ink-on-primary"] = resolvedButtonInk;

  variables["--dh-secondary"] = resolvedMutedBg;
  variables["--dh-secondary-hover"] = isDefaultObsidian
    ? "#3f3f46"
    : isDefaultLight
      ? "#e4e4e7"
      : mix(resolvedMutedBg, resolvedInk, 0.09);
  variables["--dh-ink-on-secondary"] = resolvedInk;

  variables["--dh-accent"] = resolvedAccent;
  variables["--dh-accent-hover"] = isDarkSurface
    ? mix(resolvedAccent, "#ffffff", 0.16)
    : mix(resolvedAccent, "#000000", 0.16);
  variables["--dh-accent-ink"] = resolvedLink;
  variables["--dh-accent-soft"] = isDarkSurface
    ? hexToRgba(resolvedAccent, 0.14)
    : mix(resolvedAccent, resolvedPaper, 0.91);
  variables["--dh-accent-border"] = isDarkSurface
    ? hexToRgba(resolvedAccent, 0.3)
    : mix(resolvedAccent, resolvedPaper, 0.72);
  variables["--dh-ring"] = hexToRgba(resolvedAccent, isDarkSurface ? 0.35 : 0.28);
  variables["--dh-shadow-focus"] = `0 0 0 3px ${variables["--dh-ring"]}`;

  variables["--dh-chart-1"] = isDarkSurface ? "#fafafa" : "#09090b";
  variables["--dh-chart-2"] = isDarkSurface ? "#a1a1aa" : "#52525b";
  variables["--dh-chart-3"] = isDarkSurface ? "#52525b" : "#a1a1aa";
  variables["--dh-chart-4"] = resolvedAccent;
  variables["--dh-chart-5"] = isDarkSurface ? "#4ade80" : "#15803d";

  variables["--dh-border"] = isDefaultObsidian ? "rgba(255, 255, 255, 0.1)" : resolvedLine;
  variables["--dh-border-subtle"] = isDefaultObsidian
    ? "rgba(255, 255, 255, 0.065)"
    : isDefaultLight
      ? "#f4f4f5"
      : mix(resolvedLine, resolvedPaper, 0.45);
  variables["--dh-border-strong"] = isDefaultObsidian
    ? "rgba(255, 255, 255, 0.18)"
    : isDefaultLight
      ? "#d4d4d8"
      : mix(resolvedLine, resolvedInk, 0.14);
  variables["--dh-border-hover"] = isDefaultObsidian
    ? "rgba(255, 255, 255, 0.24)"
    : isDefaultLight
      ? "#a1a1aa"
      : mix(resolvedLine, resolvedInk, 0.32);

  variables["--dh-scrim"] = isDarkSurface ? "rgba(0, 0, 0, 0.72)" : "rgba(0, 0, 0, 0.45)";
  variables["--dh-shadow-xs"] = isDarkSurface
    ? "0 1px 2px rgba(0, 0, 0, 0.36)"
    : "0 1px 2px rgba(0, 0, 0, 0.04)";
  variables["--dh-shadow-sm"] = isDarkSurface
    ? "0 2px 6px rgba(0, 0, 0, 0.42)"
    : "0 1px 3px rgba(0, 0, 0, 0.06), 0 1px 2px -1px rgba(0, 0, 0, 0.04)";

  // Apply v10.0 Dahuang Accent & Surface knob tokens cleanly without clobbering custom/accessible themes.
  const dhAccent =
    knobs?.dhAccent && DH_ACCENT_SET.has(knobs.dhAccent) ? knobs.dhAccent : undefined;
  if (dhAccent && theme.preset === "codex" && !isAccessiblePreset) {
    const accentPalette = DH_ACCENT_PALETTES[dhAccent][variant];
    variables["--dh-accent"] = accentPalette.accent;
    variables["--dh-accent-hover"] = accentPalette.hover;
    variables["--dh-accent-ink"] = accentPalette.ink;
    variables["--dh-accent-soft"] = accentPalette.soft;
    variables["--dh-accent-border"] = accentPalette.border;
    variables["--dh-ring"] = accentPalette.ring;
    variables["--dh-shadow-focus"] = `0 0 0 3px ${accentPalette.ring}`;
    variables["--dh-chart-4"] = accentPalette.chart4;
    variables["--accent"] = accentPalette.accent;
    variables["--focus"] = accentPalette.accent;
    variables["--link"] = accentPalette.ink;
    variables["--accent-ink"] = bestContrastInk(accentPalette.accent);
  }

  const dhSurface =
    knobs?.dhSurface && DH_SURFACE_SET.has(knobs.dhSurface) ? knobs.dhSurface : undefined;
  if (dhSurface === "liquid-glass" && !isAccessiblePreset) {
    variables["--dh-scrim"] = isDarkSurface ? "rgba(0, 0, 0, 0.58)" : "rgba(9, 9, 11, 0.28)";
    variables["--dh-shadow-xs"] = isDarkSurface
      ? "0 1px 2px rgba(0, 0, 0, 0.36)"
      : "0 1px 2px rgba(9, 9, 11, 0.04)";
  } else if (dhSurface === "soft-canvas" && theme.preset === "codex" && !isAccessiblePreset) {
    if (isDarkSurface) {
      variables["--dh-bg"] = "#070709";
      variables["--paper"] = "#070709";
      variables["--surface"] = "#070709";
      variables["--dh-bg-surface"] = "#131316";
      variables["--dh-bg-card"] = "#131316";
      variables["--chrome"] = "#131316";
      variables["--dh-bg-sidebar"] = "#09090b";
      variables["--sidebar"] = "#09090b";
      variables["--dh-bg-recessed"] = "#0b0b0d";
      variables["--dh-shadow-xs"] = "0 2px 6px rgba(0, 0, 0, 0.42)";
    } else {
      variables["--dh-bg"] = "#fafafa";
      variables["--paper"] = "#fafafa";
      variables["--surface"] = "#fafafa";
      variables["--dh-bg-surface"] = "#ffffff";
      variables["--dh-bg-card"] = "#ffffff";
      variables["--dh-bg-sidebar"] = "#fafafa";
      variables["--sidebar"] = "#fafafa";
      variables["--dh-bg-recessed"] = "#f4f4f5";
      variables["--dh-shadow-xs"] = "0 1px 2px rgba(0, 0, 0, 0.05)";
    }
  } else if (dhSurface === "hairline-shadow" && theme.preset === "codex" && !isAccessiblePreset) {
    if (isDarkSurface) {
      variables["--dh-border"] = "rgba(255, 255, 255, 0.07)";
      variables["--dh-shadow-xs"] =
        "inset 0 1px 0 0 rgba(255, 255, 255, 0.07), 0 0 0 1px rgba(255, 255, 255, 0.07), 0 2px 6px rgba(0, 0, 0, 0.45)";
      variables["--dh-shadow-sm"] =
        "inset 0 1px 0 0 rgba(255, 255, 255, 0.08), 0 0 0 1px rgba(255, 255, 255, 0.09), 0 4px 12px rgba(0, 0, 0, 0.52)";
    } else {
      variables["--dh-border"] = "rgba(9, 9, 11, 0.08)";
      variables["--dh-shadow-xs"] =
        "0 0 0 1px rgba(9, 9, 11, 0.06), 0 1px 2px rgba(9, 9, 11, 0.04)";
      variables["--dh-shadow-sm"] =
        "0 0 0 1px rgba(9, 9, 11, 0.08), 0 2px 6px rgba(9, 9, 11, 0.05)";
    }
  }

  variables["--dh-success"] = isDefaultLight ? "#16a34a" : resolvedSuccess;
  variables["--dh-success-ink"] = isDefaultObsidian ? "#6ee7b7" : resolvedSuccess;
  variables["--dh-warning"] = isDefaultLight ? "#d97706" : resolvedWarning;
  variables["--dh-warning-ink"] = isDefaultObsidian ? "#fcd34d" : resolvedWarning;
  variables["--dh-danger"] = resolvedDanger;
  variables["--dh-danger-solid"] = resolvedDangerSolid;
  variables["--dh-danger-ink"] = isDefaultObsidian
    ? "#fca5a5"
    : isDefaultLight
      ? "#b91c1c"
      : resolvedDanger;
  variables["--dh-danger-soft"] = isDarkSurface
    ? hexToRgba(resolvedDanger, 0.12)
    : mix(resolvedDanger, resolvedPaper, 0.93);
  variables["--dh-danger-border"] = isDarkSurface
    ? hexToRgba(resolvedDanger, 0.24)
    : mix(resolvedDanger, resolvedPaper, 0.78);
  variables["--dh-ink-on-danger"] = resolvedDangerOnSolid;

  variables["--dh-font-sans"] = variables["--ui-font-family"] ?? systemUIFont;
  variables["--dh-font-mono"] = variables["--code-font-family"] ?? systemCodeFont;
  variables["--dh-specular-top"] = isDarkSurface
    ? "inset 0 1px 0 0 rgba(255, 255, 255, 0.06)"
    : "inset 0 1px 0 0 rgba(255, 255, 255, 0.85)";
  variables["--ds-card-inset-highlight"] = isDarkSurface ? variables["--dh-specular-top"] : "none";

  // Tone UI v12.0 (--tone-*) live semantic bindings.
  // For the default Tone UI Liquid Glass preset (`codex` + `liquid-glass`), let canonical
  // `tone-tokens.css` own surface, canvas, translucent alpha border, shadow, Display P3 accent,
  // and status colors directly so inline styles never flatten 4-tier Liquid Glass contrast.
  const hasCustomSurfaceOrInk =
    surface.toLowerCase() !== fallback.surface.toLowerCase() ||
    ink.toLowerCase() !== fallback.ink.toLowerCase();
  const hasCustomAccentOverride = accent.toLowerCase() !== fallback.accent.toLowerCase();
  const isCanonicalToneLiquidDefault =
    theme.preset === "codex" &&
    !isAccessiblePreset &&
    dhSurface === "liquid-glass" &&
    !hasCustomSurfaceOrInk;
  const isCanonicalDefaultAccent =
    isCanonicalToneLiquidDefault && dhAccent === "blue" && !hasCustomAccentOverride;

  const toneAlwaysSyncedPairs: ReadonlyArray<readonly [string, string]> = [
    ["--tone-scrim", "--dh-scrim"],
    ["--tone-primary", "--dh-primary"],
    ["--tone-primary-hover", "--dh-primary-hover"],
    ["--tone-primary-active", "--dh-primary-active"],
    ["--tone-ink-on-primary", "--dh-ink-on-primary"],
    ["--tone-font-sans", "--dh-font-sans"],
    ["--tone-font-display", "--dh-font-sans"],
    ["--tone-font-mono", "--dh-font-mono"],
  ];
  const toneAccentPairs: ReadonlyArray<readonly [string, string]> = [
    ["--tone-accent", "--dh-accent"],
    ["--tone-accent-hover", "--dh-accent-hover"],
    ["--tone-accent-ink", "--dh-accent-ink"],
    ["--tone-accent-soft", "--dh-accent-soft"],
    ["--tone-accent-border", "--dh-accent-border"],
    ["--tone-ring", "--dh-ring"],
    ["--tone-shadow-focus", "--dh-shadow-focus"],
    ["--tone-chart-4", "--dh-chart-4"],
  ];
  const toneSurfaceAndPalettePairs: ReadonlyArray<readonly [string, string]> = [
    ["--tone-bg", "--dh-bg"],
    ["--tone-bg-surface", "--dh-bg-surface"],
    ["--tone-bg-card", "--dh-bg-card"],
    ["--tone-bg-sidebar", "--dh-bg-sidebar"],
    ["--tone-bg-recessed", "--dh-bg-recessed"],
    ["--tone-bg-subtle", "--dh-bg-subtle"],
    ["--tone-bg-muted", "--dh-bg-muted"],
    ["--tone-bg-elevated", "--dh-bg-elevated"],
    ["--tone-bg-popover", "--dh-bg-popover"],
    ["--tone-bg-input", "--dh-bg-input"],
    ["--tone-bg-hover", "--dh-bg-hover"],
    ["--tone-bg-selected", "--dh-bg-selected"],
    ["--tone-bg-active", "--dh-bg-active"],
    ["--tone-bg-bubble", "--dh-bg-bubble"],
    ["--tone-ink", "--dh-ink"],
    ["--tone-ink-secondary", "--dh-ink-secondary"],
    ["--tone-ink-muted", "--dh-ink-muted"],
    ["--tone-ink-faint", "--dh-ink-faint"],
    ["--tone-secondary", "--dh-secondary"],
    ["--tone-secondary-hover", "--dh-secondary-hover"],
    ["--tone-ink-on-secondary", "--dh-ink-on-secondary"],
    ["--tone-border", "--dh-border"],
    ["--tone-border-subtle", "--dh-border-subtle"],
    ["--tone-border-strong", "--dh-border-strong"],
    ["--tone-border-hover", "--dh-border-hover"],
    ["--tone-specular-top", "--dh-specular-top"],
    ["--tone-success", "--dh-success"],
    ["--tone-success-ink", "--dh-success-ink"],
    ["--tone-warning", "--dh-warning"],
    ["--tone-warning-ink", "--dh-warning-ink"],
    ["--tone-danger", "--dh-danger"],
    ["--tone-danger-solid", "--dh-danger-solid"],
    ["--tone-danger-ink", "--dh-danger-ink"],
    ["--tone-danger-soft", "--dh-danger-soft"],
    ["--tone-danger-border", "--dh-danger-border"],
    ["--tone-ink-on-danger", "--dh-ink-on-danger"],
    ["--tone-chart-1", "--dh-chart-1"],
    ["--tone-chart-2", "--dh-chart-2"],
    ["--tone-chart-3", "--dh-chart-3"],
    ["--tone-chart-5", "--dh-chart-5"],
    ["--tone-shadow-xs", "--dh-shadow-xs"],
    ["--tone-shadow-sm", "--dh-shadow-sm"],
  ];

  for (const [toneKey, dhKey] of toneAlwaysSyncedPairs) {
    const val = variables[dhKey];
    if (val !== undefined) variables[toneKey] = val;
  }
  if (!isCanonicalDefaultAccent) {
    for (const [toneKey, dhKey] of toneAccentPairs) {
      const val = variables[dhKey];
      if (val !== undefined) variables[toneKey] = val;
    }
    const effectiveAccent = variables["--tone-accent"] ?? resolvedAccent;
    variables["--tone-accent-solid"] =
      effectiveAccent.toLowerCase() === "#0b7fff"
        ? "#0064e3"
        : effectiveAccent.toLowerCase() === "#4099ff"
          ? "#0b7fff"
          : effectiveAccent;
    variables["--tone-ink-on-accent"] = bestContrastInk(variables["--tone-accent-solid"]);
  }
  if (!isCanonicalToneLiquidDefault) {
    for (const [toneKey, dhKey] of toneSurfaceAndPalettePairs) {
      const val = variables[dhKey];
      if (val !== undefined) variables[toneKey] = val;
    }
  }

  if (theme.preset !== "codex" && !isAccessiblePreset) {
    variables["--tone-canvas-base"] = resolvedPaper;
  }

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
    Object.keys(fonts).some((key) => key !== "ui" && key !== "code" && key !== "claude") ||
    [fonts.ui, fonts.code, ...(fonts.claude !== undefined ? [fonts.claude] : [])].some(
      (font) => validateFontName(font) !== null,
    )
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
        valid.fonts.claude ?? "",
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
