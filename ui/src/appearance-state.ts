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
  surface: "#262624",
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

export function normalizeAppearance(
  value: Partial<AppearanceConfig> | null = {},
): AppearanceConfig {
  const input: Partial<AppearanceConfig> = value && typeof value === "object" ? value : {};
  const lightPreset = input.lightTheme?.preset || defaultAppearance.lightTheme.preset;
  const darkPreset = input.darkTheme?.preset || defaultAppearance.darkTheme.preset;
  const migrateLight = isLegacyDefaultTheme(input.lightTheme, "light");
  const migrateDark = isLegacyDefaultTheme(input.darkTheme, "dark");
  return {
    ...defaultAppearance,
    ...input,
    customThemes: Array.isArray(input.customThemes) ? input.customThemes : [],
    lightTheme: migrateLight
      ? {
          ...defaultAppearance.lightTheme,
          opaqueWindows:
            input.lightTheme?.opaqueWindows ?? defaultAppearance.lightTheme.opaqueWindows,
          colors: { ...defaultAppearance.lightTheme.colors },
          terminal: { ...defaultAppearance.lightTheme.terminal, ...input.lightTheme?.terminal },
          fonts: {
            ...defaultAppearance.lightTheme.fonts,
            ...input.lightTheme?.fonts,
          },
        }
      : {
          ...defaultAppearance.lightTheme,
          ...input.lightTheme,
          colors:
            input.lightTheme?.colors !== undefined
              ? { ...input.lightTheme.colors }
              : lightPreset === "codex"
                ? { ...defaultAppearance.lightTheme.colors }
                : {},
          terminal: { ...input.lightTheme?.terminal },
          fonts: {
            ...defaultAppearance.lightTheme.fonts,
            ...input.lightTheme?.fonts,
          },
        },
    darkTheme: migrateDark
      ? {
          ...defaultAppearance.darkTheme,
          opaqueWindows:
            input.darkTheme?.opaqueWindows ?? defaultAppearance.darkTheme.opaqueWindows,
          colors: { ...defaultAppearance.darkTheme.colors },
          terminal: { ...defaultAppearance.darkTheme.terminal, ...input.darkTheme?.terminal },
          fonts: {
            ...defaultAppearance.darkTheme.fonts,
            ...input.darkTheme?.fonts,
          },
        }
      : {
          ...defaultAppearance.darkTheme,
          ...input.darkTheme,
          colors:
            input.darkTheme?.colors !== undefined
              ? { ...input.darkTheme.colors }
              : darkPreset === "codex"
                ? { ...defaultAppearance.darkTheme.colors }
                : {},
          terminal: { ...input.darkTheme?.terminal },
          fonts: {
            ...defaultAppearance.darkTheme.fonts,
            ...input.darkTheme?.fonts,
          },
        },
  };
}

export function mix(a: string, b: string, weight: number): string {
  const rgb = (hex: string): number[] =>
    [1, 3, 5].map((index) => Number.parseInt(hex.slice(index, index + 2), 16));
  const left = rgb(a);
  const right = rgb(b);
  return `#${left
    .map((value, index) =>
      Math.round(value + ((right[index] ?? 0) - value) * weight)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

function luminance(hex: string): number {
  const [r = 0, g = 0, b = 0] = [1, 3, 5]
    .map((index) => Number.parseInt(hex.slice(index, index + 2), 16) / 255)
    .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return r * 0.2126 + g * 0.7152 + b * 0.0722;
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
  const { surface, ink, accent, contrast } = theme;
  const chrome = mix(
    surface,
    ink,
    variant === "dark" ? 0.03 + contrast * 0.0004 : 0.02 + contrast * 0.0005,
  );
  const line =
    variant === "dark"
      ? mix(surface, ink, 0.06 + contrast * 0.0008)
      : mix(surface, ink, 0.08 + contrast * 0.001);
  const variables: Record<string, string> = {
    "--paper": surface,
    "--chrome": chrome,
    "--chrome-dark": mix(surface, ink, 0.075),
    "--claude-bg-elevated":
      variant === "light" ? mix(surface, "#ffffff", 0.72) : mix(surface, "#ffffff", 0.045),
    "--ink": ink,
    "--strong": mix(ink, variant === "light" ? "#000000" : "#ffffff", 0.16),
    "--muted": mix(ink, surface, 0.46),
    "--subtle": mix(ink, surface, 0.65),
    "--accent": accent,
    "--focus": accent,
    "--input": surface,
    "--line": line,
    "--hover": mix(surface, ink, 0.055),
    "--selected": mix(surface, ink, 0.095),
    "--selection": mix(surface, accent, 0.3),
    "--button": ink,
    "--button-ink": surface,
    "--link": accent,
    "--success": variant === "dark" ? "#5cc46a" : "#287d4e",
    "--danger": variant === "dark" ? "#f26d78" : "#c43636",
    "--warning": variant === "dark" ? "#e3b341" : "#b07818",
    "--inactive": mix(ink, surface, 0.58),
    "--ui-font-family": theme.fonts.ui || systemUIFont,
    "--code-font-family": theme.fonts.code || systemCodeFont,
    "--accent-ink": luminance(accent) > 0.4 ? "#111111" : "#ffffff",
  };
  for (const [key, value] of Object.entries(theme.colors || {})) {
    const token = colorTokens[key as ThemeColorKey];
    if (token && value) variables[token] = value;
  }
  variables["--sidebar"] = theme.colors?.sidebar || variables["--chrome"] || chrome;
  variables["--sidebar-ink"] = theme.colors?.sidebarInk || ink;
  variables["--toolbar"] = theme.colors?.toolbar || surface;
  variables["--toolbar-ink"] = theme.colors?.toolbarInk || ink;
  variables["--border"] = variables["--line"] || line;
  variables["--surface"] = variables["--paper"] || surface;
  return variables;
}

export function terminalTheme(
  theme: ThemeConfig,
  variant: ThemeVariant,
): Record<TerminalColorKey, string> {
  const vars = themeVariables(theme, variant);
  return {
    background: theme.surface,
    foreground: theme.ink,
    cursor: theme.ink,
    cursorAccent: theme.surface,
    selectionBackground: vars["--selection"] ?? "",
    black: variant === "dark" ? "#202020" : "#242424",
    red: variant === "dark" ? "#f26d78" : "#c43d3d",
    green: variant === "dark" ? "#aad94c" : "#4b7b23",
    yellow: theme.accent,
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
    ...theme.terminal,
  };
}

export const themeFileLimit = 256 * 1024;
export const customThemeLimit = 50;
const hexColor = /^#[0-9a-fA-F]{6}$/;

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
    [fonts.ui, fonts.code].some(
      (font) => typeof font !== "string" || font.length > 200 || /[;{}<>\r\n]/.test(font),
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
  if (!isPlainObject(data) || data.format !== "cage-theme" || data.version !== 1) {
    throw new Error("不支持的主题格式或版本，请使用 Lady Box 导出的主题文件");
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
  const canonical = (theme: ThemeConfig) => {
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
  };
  return (
    canonical(left.lightTheme) === canonical(right.lightTheme) &&
    canonical(left.darkTheme) === canonical(right.darkTheme)
  );
}
