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

export type ToneAccentPreset =
  | "terracotta"
  | "cobalt"
  | "forest"
  | "indigo"
  | "crimson"
  | "obsidian";
/** @deprecated Legacy persisted accent values normalized to Tone UI v12 Flexoki accents. */
export type LegacyDhAccentPreset = "blue" | "emerald" | "violet" | "amber" | "rose" | "mono";
export type DhAccentPreset = ToneAccentPreset;

export type ToneRadiusPreset = "sharp" | "balanced" | "soft";
export type DhRadiusPreset = ToneRadiusPreset;

export type ToneDensity = "compact" | "default" | "spacious";
/** @deprecated Legacy persisted density values (`micro` -> `compact`, `comfortable` -> `default`). */
export type LegacyDhDensityPreset = "micro" | "comfortable" | "dense";
export type DhDensityPreset = ToneDensity;

export type ToneSurfaceMode = "glass" | "solid";
/** @deprecated Legacy persisted surface values (`liquid-glass` -> `glass`, others -> `solid`). */
export type LegacyDhSurfacePreset = "liquid-glass" | "crisp" | "soft-canvas" | "hairline-shadow";
export type DhSurfacePreset = ToneSurfaceMode | LegacyDhSurfacePreset;

export type ToneMotionPreset = "instant" | "crisp" | "fluid";
export type DhMotionPreset = ToneMotionPreset;
export type ToneGlassClarity = "clear" | "regular" | "frosted" | "tinted";

export interface ToneThemeKnobs {
  dhAccent: ToneAccentPreset;
  dhRadius: ToneRadiusPreset;
  dhDensity: ToneDensity;
  dhSurface: DhSurfacePreset;
  dhMotion: ToneMotionPreset;
  glassClarity: ToneGlassClarity;
}

export type DahuangThemeKnobs = ToneThemeKnobs;

export interface ThemeVariableKnobsInput {
  dhAccent?: ToneAccentPreset | LegacyDhAccentPreset;
  dhRadius?: ToneRadiusPreset;
  dhDensity?: ToneDensity | LegacyDhDensityPreset;
  dhSurface?: DhSurfacePreset;
  dhMotion?: ToneMotionPreset;
  glassClarity?: ToneGlassClarity;
}

export const TONE_ACCENT_OPTIONS: ReadonlyArray<{ value: ToneAccentPreset; label: string }> = [
  { value: "terracotta", label: "赤陶" },
  { value: "obsidian", label: "曜石" },
  { value: "cobalt", label: "钴蓝" },
  { value: "forest", label: "松绿" },
  { value: "indigo", label: "靛蓝" },
  { value: "crimson", label: "绯红" },
];

export const DH_ACCENT_OPTIONS = TONE_ACCENT_OPTIONS;

export const TONE_RADIUS_OPTIONS: ReadonlyArray<{ value: ToneRadiusPreset; label: string }> = [
  { value: "sharp", label: "锐利" },
  { value: "balanced", label: "均衡" },
  { value: "soft", label: "圆润" },
];

export const DH_RADIUS_OPTIONS = TONE_RADIUS_OPTIONS;

export const TONE_DENSITY_OPTIONS: ReadonlyArray<{ value: ToneDensity; label: string }> = [
  { value: "compact", label: "紧凑" },
  { value: "default", label: "标准" },
  { value: "spacious", label: "宽松" },
];

export const DH_DENSITY_OPTIONS = TONE_DENSITY_OPTIONS;

export const TONE_SURFACE_OPTIONS: ReadonlyArray<{ value: ToneSurfaceMode; label: string }> = [
  { value: "glass", label: "浮层玻璃" },
  { value: "solid", label: "纯色" },
];

export const DH_SURFACE_OPTIONS = TONE_SURFACE_OPTIONS;

export const TONE_MOTION_OPTIONS: ReadonlyArray<{ value: ToneMotionPreset; label: string }> = [
  { value: "instant", label: "即时" },
  { value: "crisp", label: "利落" },
  { value: "fluid", label: "流畅" },
];

export const DH_MOTION_OPTIONS = TONE_MOTION_OPTIONS;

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

const TONE_ACCENT_SET = new Set<string>(TONE_ACCENT_OPTIONS.map((item) => item.value));
const LEGACY_ACCENT_MAP: Readonly<Record<string, ToneAccentPreset>> = {
  blue: "cobalt",
  emerald: "forest",
  violet: "indigo",
  amber: "terracotta",
  rose: "crimson",
  mono: "obsidian",
};
const TONE_RADIUS_SET = new Set<string>(TONE_RADIUS_OPTIONS.map((item) => item.value));
const TONE_DENSITY_SET = new Set<string>(TONE_DENSITY_OPTIONS.map((item) => item.value));
const LEGACY_DENSITY_MAP: Readonly<Record<string, ToneDensity>> = {
  micro: "compact",
  dense: "compact",
  comfortable: "default",
};
const TONE_SURFACE_SET = new Set<string>(TONE_SURFACE_OPTIONS.map((item) => item.value));
const LEGACY_SURFACE_MAP: Readonly<Record<string, ToneSurfaceMode>> = {
  "liquid-glass": "glass",
  crisp: "solid",
  "soft-canvas": "solid",
  "hairline-shadow": "solid",
};
const TONE_MOTION_SET = new Set<string>(TONE_MOTION_OPTIONS.map((item) => item.value));
const TONE_GLASS_CLARITY_SET = new Set<string>(
  TONE_GLASS_CLARITY_OPTIONS.map((item) => item.value),
);

function parseToneAccent(value: unknown): ToneAccentPreset | undefined {
  if (typeof value !== "string") return undefined;
  if (TONE_ACCENT_SET.has(value)) return value as ToneAccentPreset;
  return LEGACY_ACCENT_MAP[value];
}

/** Normalizes canonical Tone v1.2.1 accents (default Claude Orange `terracotta`) and legacy identifiers. */
export function normalizeToneAccent(value: unknown): ToneAccentPreset {
  return parseToneAccent(value) ?? "terracotta";
}

function parseToneDensity(value: unknown): ToneDensity | undefined {
  if (typeof value !== "string") return undefined;
  if (TONE_DENSITY_SET.has(value)) return value as ToneDensity;
  return LEGACY_DENSITY_MAP[value];
}

/** Normalizes Tone v12 three-tier density (`compact` | `default` | `spacious`) and legacy density values. */
export function normalizeToneDensity(value: unknown): ToneDensity {
  return parseToneDensity(value) ?? "compact";
}

function parseToneSurface(value: unknown): ToneSurfaceMode | undefined {
  if (typeof value !== "string") return undefined;
  if (TONE_SURFACE_SET.has(value)) return value as ToneSurfaceMode;
  return LEGACY_SURFACE_MAP[value];
}

/** Normalizes Tone v12 pure CSS overlay surface mode (`glass` | `solid`) and legacy `liquid-glass`/`crisp` values. */
export function normalizeToneSurface(value: unknown): ToneSurfaceMode {
  return parseToneSurface(value) ?? "glass";
}

interface ToneAccentPalette {
  accent: string;
  solid: string;
  solidHover: string;
  active: string;
  inkOnAccent: string;
  hover: string;
  ink: string;
  soft: string;
  border: string;
  selected: string;
  selectionBg: string;
  ring: string;
  chart4: string;
  switchThumbChecked: string;
  switchThumbCheckedShadow: string;
}

const CHROMATIC_SWITCH_THUMB_SHADOW =
  "0 1px 3px rgba(26, 26, 23, 0.24), 0 0.5px 1px rgba(26, 26, 23, 0.14), 0 0 0 0.5px rgba(26, 26, 23, 0.08), inset 0 0.5px 0 rgba(255, 255, 255, 0.92)";
const DARK_OBSIDIAN_SWITCH_THUMB_SHADOW =
  "0 1px 2.5px rgba(0, 0, 0, 0.28), 0 0.5px 1px rgba(0, 0, 0, 0.16), inset 0 0.5px 0 rgba(255, 255, 255, 0.14)";

const TONE_ACCENT_PALETTES: Readonly<
  Record<ToneAccentPreset, Record<ThemeVariant, ToneAccentPalette>>
> = {
  terracotta: {
    light: {
      accent: "#ba5b3c",
      solid: "#ac4f30",
      solidHover: "#983d1d",
      active: "#882e0b",
      inkOnAccent: "#ffffff",
      hover: "#983d1d",
      ink: "#ac4f30",
      soft: "#ffefea",
      border: "#f7cabc",
      selected: "rgba(186, 91, 60, 0.09)",
      selectionBg: "rgba(186, 91, 60, 0.16)",
      ring: "rgba(186, 91, 60, 0.28)",
      chart4: "#ba5b3c",
      switchThumbChecked: "#ffffff",
      switchThumbCheckedShadow: CHROMATIC_SWITCH_THUMB_SHADOW,
    },
    dark: {
      accent: "#d27f65",
      solid: "#d27f65",
      solidHover: "#e2947b",
      active: "#c17056",
      inkOnAccent: "#101010",
      hover: "#e2947b",
      ink: "#e19982",
      soft: "rgba(210, 127, 101, 0.15)",
      border: "rgba(210, 127, 101, 0.34)",
      selected: "rgba(210, 127, 101, 0.16)",
      selectionBg: "rgba(210, 127, 101, 0.24)",
      ring: "rgba(210, 127, 101, 0.36)",
      chart4: "#d27f65",
      switchThumbChecked: "#ffffff",
      switchThumbCheckedShadow: CHROMATIC_SWITCH_THUMB_SHADOW,
    },
  },
  cobalt: {
    light: {
      accent: "#006fca",
      solid: "#006fca",
      solidHover: "#005eb0",
      active: "#0863b5",
      inkOnAccent: "#ffffff",
      hover: "#005eb0",
      ink: "#1d5796",
      soft: "#e6f4fe",
      border: "#acd8fc",
      selected: "rgba(0, 144, 255, 0.09)",
      selectionBg: "rgba(0, 144, 255, 0.16)",
      ring: "rgba(0, 111, 202, 0.3)",
      chart4: "#0090ff",
      switchThumbChecked: "#ffffff",
      switchThumbCheckedShadow: CHROMATIC_SWITCH_THUMB_SHADOW,
    },
    dark: {
      accent: "#0068c0",
      solid: "#0068c0",
      solidHover: "#0b75d1",
      active: "#005eb0",
      inkOnAccent: "#ffffff",
      hover: "#93c5fd",
      ink: "#70b8ff",
      soft: "rgba(0, 112, 204, 0.16)",
      border: "rgba(0, 144, 255, 0.34)",
      selected: "rgba(0, 144, 255, 0.16)",
      selectionBg: "rgba(0, 144, 255, 0.24)",
      ring: "rgba(112, 184, 255, 0.38)",
      chart4: "#0090ff",
      switchThumbChecked: "#ffffff",
      switchThumbCheckedShadow: CHROMATIC_SWITCH_THUMB_SHADOW,
    },
  },
  forest: {
    light: {
      accent: "#1a7e64",
      solid: "#1a7e64",
      solidHover: "#146b54",
      active: "#105543",
      inkOnAccent: "#ffffff",
      hover: "#146b54",
      ink: "#156f57",
      soft: "#e6f7ed",
      border: "#b1dec8",
      selected: "rgba(41, 163, 131, 0.09)",
      selectionBg: "rgba(41, 163, 131, 0.16)",
      ring: "rgba(26, 126, 100, 0.3)",
      chart4: "#29a383",
      switchThumbChecked: "#ffffff",
      switchThumbCheckedShadow: CHROMATIC_SWITCH_THUMB_SHADOW,
    },
    dark: {
      accent: "#17785e",
      solid: "#17785e",
      solidHover: "#1e856a",
      active: "#146b54",
      inkOnAccent: "#ffffff",
      hover: "#4ee4b8",
      ink: "#1fd8a4",
      soft: "rgba(27, 127, 101, 0.16)",
      border: "rgba(41, 163, 131, 0.34)",
      selected: "rgba(41, 163, 131, 0.16)",
      selectionBg: "rgba(41, 163, 131, 0.24)",
      ring: "rgba(31, 216, 164, 0.36)",
      chart4: "#29a383",
      switchThumbChecked: "#ffffff",
      switchThumbCheckedShadow: CHROMATIC_SWITCH_THUMB_SHADOW,
    },
  },
  indigo: {
    light: {
      accent: "#5b5bd6",
      solid: "#5b5bd6",
      solidHover: "#5151cd",
      active: "#4747b8",
      inkOnAccent: "#ffffff",
      hover: "#5151cd",
      ink: "#524ec2",
      soft: "#f0f1fe",
      border: "#cbd1fb",
      selected: "rgba(91, 91, 214, 0.09)",
      selectionBg: "rgba(91, 91, 214, 0.16)",
      ring: "rgba(91, 91, 214, 0.3)",
      chart4: "#5b5bd6",
      switchThumbChecked: "#ffffff",
      switchThumbCheckedShadow: CHROMATIC_SWITCH_THUMB_SHADOW,
    },
    dark: {
      accent: "#5858d2",
      solid: "#5858d2",
      solidHover: "#6561db",
      active: "#5151cd",
      inkOnAccent: "#ffffff",
      hover: "#c7c2ff",
      ink: "#b1a9ff",
      soft: "rgba(91, 91, 214, 0.16)",
      border: "rgba(91, 91, 214, 0.34)",
      selected: "rgba(91, 91, 214, 0.16)",
      selectionBg: "rgba(91, 91, 214, 0.24)",
      ring: "rgba(177, 169, 255, 0.38)",
      chart4: "#5b5bd6",
      switchThumbChecked: "#ffffff",
      switchThumbCheckedShadow: CHROMATIC_SWITCH_THUMB_SHADOW,
    },
  },
  crimson: {
    light: {
      accent: "#ce2d32",
      solid: "#ce2d32",
      solidHover: "#b82328",
      active: "#a01c20",
      inkOnAccent: "#ffffff",
      hover: "#b82328",
      ink: "#bf2328",
      soft: "#feebec",
      border: "#f9c6c6",
      selected: "rgba(229, 72, 77, 0.09)",
      selectionBg: "rgba(229, 72, 77, 0.16)",
      ring: "rgba(206, 45, 50, 0.3)",
      chart4: "#e5484d",
      switchThumbChecked: "#ffffff",
      switchThumbCheckedShadow: CHROMATIC_SWITCH_THUMB_SHADOW,
    },
    dark: {
      accent: "#c6292e",
      solid: "#c6292e",
      solidHover: "#d6353a",
      active: "#b82328",
      inkOnAccent: "#ffffff",
      hover: "#ffb3b0",
      ink: "#ff9592",
      soft: "rgba(207, 46, 51, 0.16)",
      border: "rgba(229, 72, 77, 0.34)",
      selected: "rgba(229, 72, 77, 0.16)",
      selectionBg: "rgba(229, 72, 77, 0.24)",
      ring: "rgba(255, 149, 146, 0.38)",
      chart4: "#e5484d",
      switchThumbChecked: "#ffffff",
      switchThumbCheckedShadow: CHROMATIC_SWITCH_THUMB_SHADOW,
    },
  },
  obsidian: {
    light: {
      accent: "#171615",
      solid: "#171615",
      solidHover: "#2d2b29",
      active: "#101010",
      inkOnAccent: "#fdfdfc",
      hover: "#2d2b29",
      ink: "#171615",
      soft: "#f5f4f2",
      border: "#d8d5d0",
      selected: "rgba(23, 22, 21, 0.06)",
      selectionBg: "rgba(23, 22, 21, 0.14)",
      ring: "rgba(23, 22, 21, 0.22)",
      chart4: "#171615",
      switchThumbChecked: "#ffffff",
      switchThumbCheckedShadow: CHROMATIC_SWITCH_THUMB_SHADOW,
    },
    dark: {
      accent: "#f5f4f2",
      solid: "#f5f4f2",
      solidHover: "#e2dfd9",
      active: "#d7d4cf",
      inkOnAccent: "#101010",
      hover: "#ffffff",
      ink: "#f5f4f2",
      soft: "rgba(245, 244, 242, 0.1)",
      border: "rgba(245, 244, 242, 0.22)",
      selected: "rgba(245, 244, 242, 0.1)",
      selectionBg: "rgba(245, 244, 242, 0.2)",
      ring: "rgba(245, 244, 242, 0.28)",
      chart4: "#f5f4f2",
      switchThumbChecked: "#101010",
      switchThumbCheckedShadow: DARK_OBSIDIAN_SWITCH_THUMB_SHADOW,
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
  '"Tone CJK Sans", "Tone Sans", "InterVariable", "Inter Variable", "Inter", "MiSans VF", "MiSans", "HarmonyOS Sans", "HarmonyOS Sans SC", "OPPO Sans 4.0", "Tone CJK Local", "Tone CJK Fallback", -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", sans-serif';
export const systemDisplayFont =
  '"Tone CJK Sans", "Tone Display", "Instrument Sans Variable", "Instrument Sans", "Tone Sans", "InterVariable", "Inter Variable", "Inter", "MiSans VF", "MiSans", "HarmonyOS Sans", "HarmonyOS Sans SC", "OPPO Sans 4.0", "Tone CJK Local", "Tone CJK Fallback", -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", sans-serif';
export const systemCodeFont =
  '"Tone Mono", "IBM Plex Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Tone CJK Sans", "MiSans VF", "MiSans", "HarmonyOS Sans", "PingFang SC", "Microsoft YaHei UI", monospace';

const fallbackLightCodex: ThemePresetDefinition = presets.light.codex ?? {
  accent: "#ba5b3c",
  surface: "#fdfdfc",
  ink: "#171615",
  contrast: 45,
  colors: {},
  terminal: {},
};

const fallbackDarkCodex: ThemePresetDefinition = presets.dark.codex ?? {
  accent: "#d27f65",
  surface: "#101010",
  ink: "#f5f4f2",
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

const legacyDahuangLightColors: Readonly<Record<string, string>> = {
  chrome: "#fafafa",
  chromeDark: "#f4f4f5",
  sidebar: "#ffffff",
  sidebarInk: "#09090b",
  toolbar: "#ffffff",
  toolbarInk: "#09090b",
  strong: "#09090b",
  muted: "#52525b",
  line: "#e4e4e7",
  input: "#ffffff",
  hover: "#f4f4f5",
  selected: "#f4f4f5",
  selection: "#dbeafe",
  button: "#09090b",
  buttonInk: "#ffffff",
  accentInk: "#09090b",
  link: "#0066dd",
  focus: "#0b7fff",
  success: "#15803d",
  warning: "#a16207",
  danger: "#dc2626",
  inactive: "#63636b",
};

const legacyDahuangDarkColors: Readonly<Record<string, string>> = {
  chrome: "#111113",
  chromeDark: "#141416",
  sidebar: "#09090b",
  sidebarInk: "#fafafa",
  toolbar: "#09090b",
  toolbarInk: "#fafafa",
  strong: "#fafafa",
  muted: "#a1a1aa",
  line: "#27272a",
  input: "#09090b",
  hover: "#18181b",
  selected: "#27272a",
  selection: "#1e3a5f",
  button: "#fafafa",
  buttonInk: "#09090b",
  accentInk: "#09090b",
  link: "#7dc0ff",
  focus: "#4099ff",
  success: "#34d399",
  warning: "#fbbf24",
  danger: "#f87171",
  inactive: "#8e8e96",
};

const legacyToneSandV1LightColors: Readonly<Record<string, string>> = {
  chrome: "#f9f9f8",
  chromeDark: "#f3f3f2",
  sidebar: "#f9f9f8",
  sidebarInk: "#1a1a17",
  toolbar: "#ffffff",
  toolbarInk: "#1a1a17",
  strong: "#111110",
  muted: "#5b5a55",
  line: "#e3e3e0",
  input: "#ffffff",
  hover: "#f3f3f2",
  selected: "#feebe7",
  selection: "#f9c6bc",
  button: "#1a1a17",
  buttonInk: "#fdfdfc",
  accentInk: "#ffffff",
  link: "#b92c11",
  focus: "#cc3a1d",
  success: "#156f57",
  warning: "#945400",
  danger: "#ce2d32",
  inactive: "#6e6d68",
};

const legacyToneSandV1DarkColors: Readonly<Record<string, string>> = {
  chrome: "#151514",
  chromeDark: "#1c1c1a",
  sidebar: "#181817",
  sidebarInk: "#f0f0ec",
  toolbar: "#151514",
  toolbarInk: "#f0f0ec",
  strong: "#ffffff",
  muted: "#adaba3",
  line: "#2e2d2a",
  input: "#161615",
  hover: "#222220",
  selected: "#2e2d2a",
  selection: "#4a231c",
  button: "#f0f0ec",
  buttonInk: "#111110",
  accentInk: "#ffffff",
  link: "#ff977d",
  focus: "#ff977d",
  success: "#1fd8a4",
  warning: "#ffca16",
  danger: "#ff9592",
  inactive: "#8d8b83",
};

const legacyToneSandV2LightColors: Readonly<Record<string, string>> = {
  chrome: "#f9f9f8",
  chromeDark: "#f3f3f2",
  sidebar: "#f9f9f8",
  sidebarInk: "#1a1a17",
  toolbar: "#ffffff",
  toolbarInk: "#1a1a17",
  strong: "#111110",
  muted: "#52514c",
  line: "#ecece9",
  input: "#ffffff",
  hover: "#f3f3f2",
  selected: "#feebe7",
  selection: "#f9c6bc",
  button: "#1a1a17",
  buttonInk: "#fdfdfc",
  accentInk: "#ffffff",
  link: "#b92c11",
  focus: "#cc3a1d",
  success: "#156f57",
  warning: "#8a4f00",
  danger: "#ce2d32",
  inactive: "#666560",
};

const legacyToneSandV2DarkColors: Readonly<Record<string, string>> = {
  chrome: "#141413",
  chromeDark: "#131312",
  sidebar: "#141413",
  sidebarInk: "#f0f0ec",
  toolbar: "#191918",
  toolbarInk: "#f0f0ec",
  strong: "#ffffff",
  muted: "#b3b1a9",
  line: "#252522",
  input: "#141413",
  hover: "#222220",
  selected: "#2e2d2a",
  selection: "#4a231c",
  button: "#f0f0ec",
  buttonInk: "#111110",
  accentInk: "#ffffff",
  link: "#ff977d",
  focus: "#ff977d",
  success: "#1fd8a4",
  warning: "#ffca16",
  danger: "#ff9592",
  inactive: "#929088",
};

const legacyToneSandV3LightColors: Readonly<Record<string, string>> = {
  chrome: "#f2f2ef",
  chromeDark: "#eeeeea",
  sidebar: "#f2f2ef",
  sidebarInk: "#1a1a17",
  toolbar: "#ffffff",
  toolbarInk: "#1a1a17",
  strong: "#111110",
  muted: "#504f4a",
  line: "#e6e6e1",
  input: "#ffffff",
  hover: "#eeeeea",
  selected: "#eeeeea",
  selection: "#d4d3cd",
  button: "#1a1a17",
  buttonInk: "#fdfdfc",
  accentInk: "#fdfdfc",
  link: "#1a1a17",
  focus: "#1a1a17",
  success: "#156f57",
  warning: "#8a4f00",
  danger: "#ce2d32",
  inactive: "#63625d",
};

const legacyToneSandV3DarkColors: Readonly<Record<string, string>> = {
  chrome: "#141413",
  chromeDark: "#131312",
  sidebar: "#141413",
  sidebarInk: "#f0f0ec",
  toolbar: "#191918",
  toolbarInk: "#f0f0ec",
  strong: "#ffffff",
  muted: "#b3b1a9",
  line: "#252522",
  input: "#141413",
  hover: "#222220",
  selected: "#2e2d2a",
  selection: "#3a3936",
  button: "#f0f0ec",
  buttonInk: "#111110",
  accentInk: "#111110",
  link: "#eeeeec",
  focus: "#eeeeec",
  success: "#1fd8a4",
  warning: "#ffca16",
  danger: "#ff9592",
  inactive: "#929088",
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

  // 3. Legacy Zinc / Dahuang UI default snapshots (users wanting cold Zinc can pick `zinc-studio`)
  if (
    accent === (isLight ? "#0b7fff" : "#4099ff") &&
    surface === (isLight ? "#ffffff" : "#09090b") &&
    ink === (isLight ? "#09090b" : "#fafafa") &&
    matchesLegacyMap(theme.colors, isLight ? legacyDahuangLightColors : legacyDahuangDarkColors)
  ) {
    return true;
  }

  // 4. Early Tone UI v12.0 Radix Sand snapshots (pre-alabaster canvas & pre-obsidian default accent)
  if (
    accent === (isLight ? "#cc3a1d" : "#c43519") &&
    surface === (isLight ? "#fdfdfc" : "#111110") &&
    ink === (isLight ? "#1a1a17" : "#f0f0ec") &&
    (matchesLegacyMap(
      theme.colors,
      isLight ? legacyToneSandV1LightColors : legacyToneSandV1DarkColors,
    ) ||
      matchesLegacyMap(
        theme.colors,
        isLight ? legacyToneSandV2LightColors : legacyToneSandV2DarkColors,
      ))
  ) {
    return true;
  }

  // 5. Previous Tone UI v12.0 obsidian-default Radix Sand snapshots (pre Claude Orange default)
  if (
    accent === (isLight ? "#1a1a17" : "#eeeeec") &&
    surface === (isLight ? "#f7f7f5" : "#111110") &&
    ink === (isLight ? "#1a1a17" : "#f0f0ec") &&
    matchesLegacyMap(
      theme.colors,
      isLight ? legacyToneSandV3LightColors : legacyToneSandV3DarkColors,
    )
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

/** Resolves a custom display font name while preserving the Instrument Sans + CJK fallback stack. */
export function resolveDisplayFontFamily(font?: string): string {
  return resolveFontFamily(font, systemDisplayFont);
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
  dhAccent: "terracotta",
  dhRadius: "balanced",
  dhDensity: "compact",
  dhSurface: "glass",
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
      ? Math.min(22, Math.max(12, Math.round(input.claudeFontSize)))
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
    dhAccent: normalizeToneAccent(input.dhAccent),
    dhRadius:
      typeof input.dhRadius === "string" && TONE_RADIUS_SET.has(input.dhRadius)
        ? (input.dhRadius as ToneRadiusPreset)
        : defaultAppearance.dhRadius,
    dhDensity: normalizeToneDensity(input.dhDensity),
    dhSurface: normalizeToneSurface(input.dhSurface),
    dhMotion:
      typeof input.dhMotion === "string" && TONE_MOTION_SET.has(input.dhMotion)
        ? (input.dhMotion as ToneMotionPreset)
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
  knobs?: ThemeVariableKnobsInput,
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
    "--success": variant === "dark" ? "#1fd8a4" : "#156f57",
    "--danger": variant === "dark" ? "#ff9592" : "#ce2d32",
    "--warning": variant === "dark" ? "#ffca16" : "#8a4f00",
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
  const resolvedSuccess = variables["--success"] || (variant === "dark" ? "#1fd8a4" : "#156f57");
  const resolvedWarning = variables["--warning"] || (variant === "dark" ? "#ffca16" : "#8a4f00");
  const resolvedDanger = variables["--danger"] || (variant === "dark" ? "#ff9592" : "#ce2d32");
  const resolvedButton = variables["--button"] || ink;
  const resolvedButtonInk = variables["--button-ink"] || surface;

  const isDarkSurface = luminance(resolvedPaper) < 0.25;
  const isToneSandLight =
    !isDarkSurface &&
    resolvedPaper.toLowerCase() === "#fdfdfc" &&
    resolvedInk.toLowerCase() === "#171615" &&
    resolvedLine.toLowerCase() === "#eceae6";
  const isToneSandDark =
    isDarkSurface &&
    resolvedPaper.toLowerCase() === "#101010" &&
    resolvedChrome.toLowerCase() === "#161515";
  const isZincLight =
    !isDarkSurface &&
    resolvedPaper.toLowerCase() === "#ffffff" &&
    resolvedInk.toLowerCase() === "#09090b" &&
    resolvedLine.toLowerCase() === "#e4e4e7";
  const isZincObsidian =
    isDarkSurface &&
    resolvedPaper.toLowerCase() === "#09090b" &&
    resolvedChrome.toLowerCase() === "#111113";
  const elevatedBase =
    luminance(resolvedChrome) >= luminance(resolvedPaper) ? resolvedChrome : resolvedPaper;
  const resolvedCard = isToneSandDark
    ? "#1b1a19"
    : isToneSandLight
      ? "#ffffff"
      : isDarkSurface
        ? resolvedChrome
        : resolvedPaper;
  const resolvedElevated = isToneSandDark
    ? "#232221"
    : isToneSandLight
      ? "#ffffff"
      : isZincObsidian
        ? "#18181b"
        : variant === "light" && !isDarkSurface
          ? mix(resolvedPaper, "#ffffff", 0.78)
          : mix(elevatedBase, "#ffffff", 0.043);
  const resolvedPopover = isToneSandDark ? "#201f1e" : resolvedElevated;
  const resolvedSecondary = isToneSandDark
    ? "#232221"
    : isToneSandLight
      ? "#f5f4f2"
      : isZincObsidian
        ? "#27272a"
        : isDarkSurface
          ? mix(resolvedChrome, resolvedInk, 0.1)
          : resolvedChromeDark;
  const resolvedMutedBg = isToneSandDark
    ? "rgba(245, 244, 242, 0.08)"
    : isToneSandLight
      ? "rgba(23, 22, 21, 0.05)"
      : resolvedSecondary;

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

  // Dynamic Tone UI v12.0 (--tone-*) semantic palette so default Radix Sand and
  // all alternate/custom presets stay cohesive without emitting legacy `--dh-*` vars.
  const resolvedDangerSolid = isAccessiblePreset
    ? resolvedDanger
    : isDarkSurface
      ? "#c6292e"
      : "#ce2d32";
  const resolvedDangerOnSolid = isAccessiblePreset ? bestContrastInk(resolvedDanger) : "#ffffff";
  const resolvedBorderStrong = isToneSandDark
    ? "#43403d"
    : isToneSandLight
      ? "#d8d5d0"
      : isZincObsidian
        ? "rgba(255, 255, 255, 0.18)"
        : isZincLight
          ? "#d4d4d8"
          : mix(resolvedLine, resolvedInk, 0.14);
  const resolvedBorderControl = isToneSandDark
    ? "#706d68"
    : isToneSandLight
      ? "#8c8984"
      : isZincObsidian
        ? "#71717a"
        : isZincLight
          ? "#8e8e96"
          : ensureContrast(
              mix(resolvedLine, resolvedInk, 0.38),
              resolvedInk,
              [resolvedPaper, resolvedCard],
              3.0,
            );
  const resolvedBorderHover = isToneSandDark
    ? "#88847e"
    : isToneSandLight
      ? "#716e69"
      : isZincObsidian
        ? "#8e8e96"
        : isZincLight
          ? "#71717a"
          : mix(resolvedBorderControl, resolvedInk, 0.22);
  const resolvedSpecularTop = isDarkSurface ? "inset 0 1px 0 rgba(255, 255, 255, 0.055)" : "none";
  const resolvedBevelSolid = isDarkSurface
    ? "0 1px 2px rgba(0, 0, 0, 0.34)"
    : "0 1px 2px rgba(26, 26, 23, 0.08)";
  const resolvedFontSans = variables["--ui-font-family"] ?? systemUIFont;
  const resolvedFontDisplay = resolveDisplayFontFamily(theme.fonts?.ui);
  const resolvedFontMono = variables["--code-font-family"] ?? systemCodeFont;

  const tonePalette: Record<string, string> = {
    "--tone-bg": resolvedPaper,
    "--tone-bg-surface": resolvedCard,
    "--tone-bg-card": resolvedCard,
    "--tone-bg-sidebar": variables["--sidebar"],
    "--tone-bg-recessed": isToneSandDark
      ? "#141413"
      : isToneSandLight
        ? "#f5f4f2"
        : isZincObsidian
          ? "#0c0c0e"
          : resolvedChrome,
    "--tone-bg-subtle": isToneSandDark
      ? "#161515"
      : isToneSandLight
        ? "#f9f9f8"
        : isZincObsidian
          ? "#141416"
          : resolvedChrome,
    "--tone-bg-muted": resolvedMutedBg,
    "--tone-bg-elevated": resolvedElevated,
    "--tone-bg-popover": resolvedPopover,
    "--tone-bg-input": resolvedInput,
    "--tone-bg-hover": isToneSandDark
      ? "rgba(245, 244, 242, 0.065)"
      : isToneSandLight
        ? "rgba(23, 22, 21, 0.04)"
        : isZincObsidian
          ? "rgba(255, 255, 255, 0.055)"
          : isZincLight
            ? "rgba(9, 9, 11, 0.04)"
            : resolvedHover,
    "--tone-bg-selected": isToneSandDark
      ? "rgba(210, 127, 101, 0.16)"
      : isToneSandLight
        ? "rgba(186, 91, 60, 0.09)"
        : isZincObsidian
          ? "rgba(255, 255, 255, 0.09)"
          : resolvedSelected,
    "--tone-bg-active": isToneSandDark
      ? "rgba(245, 244, 242, 0.11)"
      : isToneSandLight
        ? "rgba(23, 22, 21, 0.08)"
        : isZincObsidian
          ? "rgba(255, 255, 255, 0.12)"
          : isZincLight
            ? "rgba(9, 9, 11, 0.07)"
            : resolvedSelected,
    "--tone-bg-bubble": isToneSandDark
      ? "#201f1e"
      : isToneSandLight
        ? "#f5f4f2"
        : isZincObsidian
          ? "#18181b"
          : resolvedSecondary,

    "--tone-ink": resolvedInk,
    "--tone-ink-secondary": isToneSandDark
      ? "#d7d4cf"
      : isToneSandLight
        ? "#363432"
        : isZincObsidian
          ? "#d4d4d8"
          : isZincLight
            ? "#3f3f46"
            : mix(resolvedInk, resolvedPaper, 0.22),
    "--tone-ink-muted": resolvedMuted,
    "--tone-ink-faint": resolvedSubtle,

    "--tone-primary": resolvedButton,
    "--tone-primary-hover": isToneSandDark
      ? "#e2dfd9"
      : isToneSandLight
        ? "#2d2b29"
        : isZincObsidian
          ? "#e4e4e7"
          : isZincLight
            ? "#27272a"
            : mix(resolvedButton, resolvedButtonInk, 0.14),
    "--tone-primary-active": isToneSandDark
      ? "#ffffff"
      : isToneSandLight
        ? "#101010"
        : isZincObsidian
          ? "#ffffff"
          : isZincLight
            ? "#000000"
            : resolvedButton,
    "--tone-ink-on-primary": resolvedButtonInk,

    "--tone-secondary": resolvedSecondary,
    "--tone-secondary-hover": isToneSandDark
      ? "#43403d"
      : isToneSandLight
        ? "#eceae6"
        : isZincObsidian
          ? "#3f3f46"
          : isZincLight
            ? "#e4e4e7"
            : mix(resolvedSecondary, resolvedInk, 0.09),
    "--tone-ink-on-secondary": resolvedInk,

    "--tone-accent": resolvedAccent,
    "--tone-accent-hover": isToneSandDark
      ? "#e2947b"
      : isToneSandLight
        ? "#983d1d"
        : isDarkSurface
          ? mix(resolvedAccent, "#ffffff", 0.16)
          : mix(resolvedAccent, "#000000", 0.16),
    "--tone-accent-ink": resolvedLink,
    "--tone-accent-soft": isToneSandDark
      ? "rgba(210, 127, 101, 0.15)"
      : isToneSandLight
        ? "#ffefea"
        : isDarkSurface
          ? hexToRgba(resolvedAccent, 0.14)
          : mix(resolvedAccent, resolvedPaper, 0.91),
    "--tone-accent-border": isToneSandDark
      ? "rgba(210, 127, 101, 0.34)"
      : isToneSandLight
        ? "#f7cabc"
        : isDarkSurface
          ? hexToRgba(resolvedAccent, 0.3)
          : mix(resolvedAccent, resolvedPaper, 0.72),
    "--tone-ring": isToneSandDark
      ? "rgba(210, 127, 101, 0.36)"
      : isToneSandLight
        ? "rgba(186, 91, 60, 0.28)"
        : hexToRgba(resolvedAccent, isDarkSurface ? 0.35 : 0.28),
    "--tone-shadow-focus": `0 0 0 2px ${resolvedPaper}, 0 0 0 4px ${resolvedAccent}, 0 0 0 6px ${hexToRgba(resolvedAccent, isDarkSurface ? 0.22 : 0.18)}`,

    "--tone-chart-1": isDarkSurface ? "#f5f4f2" : "#171615",
    "--tone-chart-2": isDarkSurface ? "#b7b4ae" : "#504e4b",
    "--tone-chart-3": isDarkSurface ? "#706d68" : "#8c8984",
    "--tone-chart-4": isToneSandDark ? "#d27f65" : isToneSandLight ? "#ba5b3c" : resolvedAccent,
    "--tone-chart-5": "#29a383",

    "--tone-border": isZincObsidian ? "rgba(255, 255, 255, 0.1)" : resolvedLine,
    "--tone-border-subtle": isToneSandDark
      ? "rgba(245, 244, 242, 0.06)"
      : isToneSandLight
        ? "rgba(23, 22, 21, 0.055)"
        : isZincObsidian
          ? "rgba(255, 255, 255, 0.065)"
          : isZincLight
            ? "#f4f4f5"
            : mix(resolvedLine, resolvedPaper, 0.45),
    "--tone-border-control": resolvedBorderControl,
    "--tone-border-strong": resolvedBorderStrong,
    "--tone-border-hover": resolvedBorderHover,

    "--tone-scrim": isDarkSurface ? "rgba(0, 0, 0, 0.58)" : "rgba(17, 17, 16, 0.24)",
    "--tone-shadow-xs": isDarkSurface
      ? "0 1px 2px rgba(0, 0, 0, 0.28)"
      : "0 1px 2px rgba(26, 26, 23, 0.032)",
    "--tone-shadow-sm": isDarkSurface
      ? "0 2px 8px rgba(0, 0, 0, 0.36)"
      : "0 2px 8px -2px rgba(26, 26, 23, 0.06), 0 1px 2px -1px rgba(26, 26, 23, 0.035)",
    "--tone-bevel-primary": resolvedBevelSolid,
    "--tone-bevel-solid": resolvedBevelSolid,

    "--tone-success": isToneSandLight
      ? "#1a7e64"
      : isToneSandDark
        ? "#17785e"
        : isZincLight
          ? "#16a34a"
          : resolvedSuccess,
    "--tone-success-ink": isToneSandDark
      ? "#75c3a8"
      : isToneSandLight
        ? "#006e56"
        : isZincObsidian
          ? "#6ee7b7"
          : resolvedSuccess,
    "--tone-warning": isToneSandDark
      ? "#ffc53d"
      : isToneSandLight
        ? "#b87700"
        : isZincLight
          ? "#d97706"
          : resolvedWarning,
    "--tone-warning-ink": isToneSandDark
      ? "#fac757"
      : isToneSandLight
        ? "#815200"
        : isZincObsidian
          ? "#fcd34d"
          : resolvedWarning,
    "--tone-danger": isToneSandLight || isToneSandDark ? resolvedDangerSolid : resolvedDanger,
    "--tone-danger-solid": resolvedDangerSolid,
    "--tone-danger-ink": isToneSandDark
      ? "#fe8b83"
      : isToneSandLight
        ? "#a5292b"
        : isZincObsidian
          ? "#fca5a5"
          : isZincLight
            ? "#b91c1c"
            : resolvedDanger,
    "--tone-danger-soft": isToneSandDark
      ? "rgba(198, 41, 46, 0.16)"
      : isToneSandLight
        ? "#fff0ee"
        : isDarkSurface
          ? hexToRgba(resolvedDanger, 0.12)
          : mix(resolvedDanger, resolvedPaper, 0.93),
    "--tone-danger-border": isToneSandDark
      ? "rgba(198, 41, 46, 0.34)"
      : isToneSandLight
        ? "#fec6c1"
        : isDarkSurface
          ? hexToRgba(resolvedDanger, 0.24)
          : mix(resolvedDanger, resolvedPaper, 0.78),
    "--tone-ink-on-danger": resolvedDangerOnSolid,

    "--tone-font-sans": resolvedFontSans,
    "--tone-font-display": resolvedFontDisplay,
    "--tone-font-mono": resolvedFontMono,
    "--tone-specular-top": resolvedSpecularTop,
  };

  // Apply Tone UI v12 Flexoki accent knob cleanly without clobbering custom or accessible themes.
  const resolvedAccentPreset = parseToneAccent(knobs?.dhAccent);
  let activeAccentPalette: ToneAccentPalette | undefined;
  if (resolvedAccentPreset && theme.preset === "codex" && !isAccessiblePreset) {
    activeAccentPalette = TONE_ACCENT_PALETTES[resolvedAccentPreset][variant];
    tonePalette["--tone-accent"] = activeAccentPalette.accent;
    tonePalette["--tone-accent-hover"] = activeAccentPalette.hover;
    tonePalette["--tone-accent-ink"] = activeAccentPalette.ink;
    tonePalette["--tone-accent-soft"] = activeAccentPalette.soft;
    tonePalette["--tone-accent-border"] = activeAccentPalette.border;
    tonePalette["--tone-bg-selected"] = activeAccentPalette.selected;
    tonePalette["--tone-ring"] = activeAccentPalette.ring;
    tonePalette["--tone-shadow-focus"] =
      `0 0 0 2px ${resolvedPaper}, 0 0 0 4px ${activeAccentPalette.accent}, 0 0 0 6px ${hexToRgba(activeAccentPalette.accent, isDarkSurface ? 0.22 : 0.18)}`;
    tonePalette["--tone-chart-4"] = activeAccentPalette.chart4;
    variables["--accent"] = activeAccentPalette.accent;
    variables["--focus"] = activeAccentPalette.accent;
    variables["--link"] = activeAccentPalette.ink;
    variables["--accent-ink"] = activeAccentPalette.inkOnAccent;
  }

  // Tone UI v12 pure CSS overlay surface mode (`glass` | `solid`) only affects floating overlays
  // (controlled via `[data-tone-surface="solid"]`); layout panels always stay plain warm-neutral.
  const resolvedSurfaceMode = parseToneSurface(knobs?.dhSurface);
  if (resolvedSurfaceMode === "solid" && !isAccessiblePreset) {
    tonePalette["--tone-scrim"] = isDarkSurface ? "rgba(0, 0, 0, 0.64)" : "rgba(17, 17, 16, 0.28)";
  }

  variables["--ds-card-inset-highlight"] = "none";

  // Tone UI v12.0 (--tone-*) live semantic bindings.
  // For the untouched canonical default preset (`codex` + Radix Sand), let canonical
  // `tone-tokens.css` own neutral surfaces, borders, and a11y media queries directly.
  const hasCustomSurfaceOrInk =
    surface.toLowerCase() !== fallback.surface.toLowerCase() ||
    ink.toLowerCase() !== fallback.ink.toLowerCase();
  const hasCustomColorOverride = Object.entries(theme.colors ?? {}).some(([key, value]) => {
    if (!value) return false;
    const expected = fallback.colors[key as ThemeColorKey];
    return !expected || expected.toLowerCase() !== value.toLowerCase();
  });
  const hasCustomAccentOverride = accent.toLowerCase() !== fallback.accent.toLowerCase();
  const isCanonicalToneDefault =
    theme.preset === "codex" &&
    !isAccessiblePreset &&
    !hasCustomSurfaceOrInk &&
    !hasCustomColorOverride;
  const isCanonicalDefaultAccent =
    isCanonicalToneDefault &&
    (resolvedAccentPreset === undefined || resolvedAccentPreset === "terracotta") &&
    !hasCustomAccentOverride;

  const toneAlwaysSyncedKeys: readonly string[] = [
    "--tone-scrim",
    "--tone-primary",
    "--tone-primary-hover",
    "--tone-primary-active",
    "--tone-ink-on-primary",
  ];
  const toneAccentKeys: readonly string[] = [
    "--tone-accent",
    "--tone-accent-hover",
    "--tone-accent-ink",
    "--tone-accent-soft",
    "--tone-accent-border",
    "--tone-bg-selected",
    "--tone-ring",
    "--tone-shadow-focus",
    "--tone-chart-4",
  ];
  const toneSurfaceAndPaletteKeys: readonly string[] = [
    "--tone-bg",
    "--tone-bg-surface",
    "--tone-bg-card",
    "--tone-bg-sidebar",
    "--tone-bg-recessed",
    "--tone-bg-subtle",
    "--tone-bg-muted",
    "--tone-bg-elevated",
    "--tone-bg-popover",
    "--tone-bg-input",
    "--tone-bg-hover",
    "--tone-bg-selected",
    "--tone-bg-active",
    "--tone-bg-bubble",
    "--tone-ink",
    "--tone-ink-secondary",
    "--tone-ink-muted",
    "--tone-ink-faint",
    "--tone-secondary",
    "--tone-secondary-hover",
    "--tone-ink-on-secondary",
    "--tone-border",
    "--tone-border-subtle",
    "--tone-border-control",
    "--tone-border-strong",
    "--tone-border-hover",
    "--tone-specular-top",
    "--tone-success",
    "--tone-success-ink",
    "--tone-warning",
    "--tone-warning-ink",
    "--tone-danger",
    "--tone-danger-solid",
    "--tone-danger-ink",
    "--tone-danger-soft",
    "--tone-danger-border",
    "--tone-ink-on-danger",
    "--tone-chart-1",
    "--tone-chart-2",
    "--tone-chart-3",
    "--tone-chart-5",
    "--tone-shadow-xs",
    "--tone-shadow-sm",
    "--tone-bevel-primary",
    "--tone-bevel-solid",
  ];

  for (const toneKey of toneAlwaysSyncedKeys) {
    const val = tonePalette[toneKey];
    if (val !== undefined) variables[toneKey] = val;
  }
  if (theme.fonts?.ui?.trim()) {
    variables["--tone-font-sans"] = resolvedFontSans;
    variables["--tone-font-display"] = resolvedFontDisplay;
  }
  if (theme.fonts?.code?.trim()) {
    variables["--tone-font-mono"] = resolvedFontMono;
  }
  if (!isCanonicalDefaultAccent) {
    for (const toneKey of toneAccentKeys) {
      const val = tonePalette[toneKey];
      if (val !== undefined) variables[toneKey] = val;
    }
    if (activeAccentPalette) {
      variables["--tone-accent-solid"] = activeAccentPalette.solid;
      variables["--tone-accent-solid-hover"] = activeAccentPalette.solidHover;
      variables["--tone-accent-active"] = activeAccentPalette.active;
      variables["--tone-ink-on-accent"] = activeAccentPalette.inkOnAccent;
      variables["--tone-selection-bg"] = activeAccentPalette.selectionBg;
      variables["--tone-control-accent"] = activeAccentPalette.accent;
      variables["--tone-switch-thumb-checked"] = activeAccentPalette.switchThumbChecked;
      variables["--tone-switch-thumb-checked-shadow"] =
        activeAccentPalette.switchThumbCheckedShadow;
    } else {
      const effectiveAccent = variables["--tone-accent"] ?? resolvedAccent;
      const onAccent = bestContrastInk(effectiveAccent);
      variables["--tone-accent-solid"] = effectiveAccent;
      variables["--tone-ink-on-accent"] = onAccent;
      variables["--tone-control-accent"] = effectiveAccent;
      variables["--tone-switch-thumb-checked"] = onAccent;
    }
  }
  if (!isCanonicalToneDefault) {
    for (const toneKey of toneSurfaceAndPaletteKeys) {
      const val = tonePalette[toneKey];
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
