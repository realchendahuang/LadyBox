export type ThemeVariant = "light" | "dark";

export type ThemeColorKey =
  | "chrome"
  | "sidebar"
  | "sidebarInk"
  | "toolbar"
  | "toolbarInk"
  | "chromeDark"
  | "strong"
  | "muted"
  | "line"
  | "input"
  | "button"
  | "buttonInk"
  | "accentInk"
  | "link"
  | "focus"
  | "hover"
  | "selected"
  | "selection"
  | "success"
  | "warning"
  | "danger"
  | "inactive";

export type TerminalColorKey =
  | "background"
  | "foreground"
  | "cursor"
  | "cursorAccent"
  | "selectionBackground"
  | "black"
  | "red"
  | "green"
  | "yellow"
  | "blue"
  | "magenta"
  | "cyan"
  | "white"
  | "brightBlack"
  | "brightRed"
  | "brightGreen"
  | "brightYellow"
  | "brightBlue"
  | "brightMagenta"
  | "brightCyan"
  | "brightWhite";

export interface ThemeFonts {
  ui: string;
  code: string;
  claude?: string;
}

export interface ThemePresetDefinition {
  accent: string;
  surface: string;
  ink: string;
  contrast: number;
  opaqueWindows?: boolean;
  colors: Partial<Record<ThemeColorKey, string>>;
  terminal: Partial<Record<TerminalColorKey, string>>;
}

export interface ThemeConfig {
  preset: string;
  accent: string;
  surface: string;
  ink: string;
  contrast: number;
  opaqueWindows: boolean;
  fonts: ThemeFonts;
  colors: Partial<Record<ThemeColorKey, string>>;
  terminal: Partial<Record<TerminalColorKey, string>>;
}

export interface ThemeCatalogItem {
  id: string;
  name: string;
  darkName?: string;
  group: string;
  description: string;
  light?: ThemePresetDefinition;
  dark?: ThemePresetDefinition;
}

// LadyBox adaptations of these palettes; no third-party theme files are loaded at runtime.
// VS Code: https://github.com/microsoft/vscode/tree/main/extensions/theme-defaults/themes
// Typora: https://github.com/typora/typora-default-themes
// Nord: https://www.nordtheme.com/docs/colors-and-palettes/
// Dracula: https://draculatheme.com/contribute
// Color Universal Design: https://jfly.uni-koeln.de/color/
const light = (
  accent: string,
  surface: string,
  ink: string,
  colors: Partial<Record<ThemeColorKey, string>> = {},
  terminal: Partial<Record<TerminalColorKey, string>> = {},
): ThemePresetDefinition => ({
  accent,
  surface,
  ink,
  contrast: 45,
  opaqueWindows: false,
  colors,
  terminal,
});

const dark = (
  accent: string,
  surface: string,
  ink: string,
  colors: Partial<Record<ThemeColorKey, string>> = {},
  terminal: Partial<Record<TerminalColorKey, string>> = {},
): ThemePresetDefinition => ({
  accent,
  surface,
  ink,
  contrast: 60,
  opaqueWindows: false,
  colors,
  terminal,
});

const toneSandLightColors: Partial<Record<ThemeColorKey, string>> = {
  chrome: "#f9f9f8",
  chromeDark: "#f5f4f2",
  sidebar: "#f9f9f8",
  sidebarInk: "#171615",
  toolbar: "#ffffff",
  toolbarInk: "#171615",
  strong: "#101010",
  muted: "#504e4b",
  line: "#eceae6",
  input: "#ffffff",
  hover: "#f5f4f2",
  selected: "#ffefea",
  selection: "#f7cabc",
  button: "#171615",
  buttonInk: "#fdfdfc",
  accentInk: "#ffffff",
  link: "#ac4f30",
  focus: "#ba5b3c",
  success: "#006e56",
  warning: "#815200",
  danger: "#ce2d32",
  inactive: "#64625e",
};

const toneSandDarkColors: Partial<Record<ThemeColorKey, string>> = {
  chrome: "#161515",
  chromeDark: "#141413",
  sidebar: "#161515",
  sidebarInk: "#f5f4f2",
  toolbar: "#1b1a19",
  toolbarInk: "#f5f4f2",
  strong: "#ffffff",
  muted: "#b7b4ae",
  line: "#292725",
  input: "#161515",
  hover: "#201f1e",
  selected: "#232221",
  selection: "#4a2d24",
  button: "#f5f4f2",
  buttonInk: "#101010",
  accentInk: "#101010",
  link: "#e19982",
  focus: "#d27f65",
  success: "#75c3a8",
  warning: "#fac757",
  danger: "#fe8b83",
  inactive: "#97948e",
};

const toneSandLightTerminal: Partial<Record<TerminalColorKey, string>> = {
  black: "#171615",
  red: "#ce2d32",
  green: "#006e56",
  yellow: "#815200",
  blue: "#205ea3",
  magenta: "#4d4db5",
  cyan: "#1a7e64",
  white: "#504e4b",
  brightBlack: "#64625e",
  brightWhite: "#101010",
};

const toneSandDarkTerminal: Partial<Record<TerminalColorKey, string>> = {
  black: "#232221",
  red: "#fe8b83",
  green: "#75c3a8",
  yellow: "#fac757",
  blue: "#75b5ff",
  magenta: "#9fa9ff",
  cyan: "#75c3a8",
  white: "#d7d4cf",
  brightBlack: "#97948e",
  brightWhite: "#f5f4f2",
};

const zincStudioLightColors: Partial<Record<ThemeColorKey, string>> = {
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
  accentInk: "#ffffff",
  link: "#0066dd",
  focus: "#0b7fff",
  success: "#15803d",
  warning: "#a16207",
  danger: "#dc2626",
  inactive: "#63636b",
};

const zincStudioDarkColors: Partial<Record<ThemeColorKey, string>> = {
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

const zincStudioLightTerminal: Partial<Record<TerminalColorKey, string>> = {
  black: "#09090b",
  red: "#dc2626",
  green: "#15803d",
  yellow: "#a16207",
  blue: "#0066dd",
  magenta: "#6d28d9",
  cyan: "#0e7490",
  white: "#52525b",
  brightBlack: "#63636b",
  brightWhite: "#18181b",
};

const zincStudioDarkTerminal: Partial<Record<TerminalColorKey, string>> = {
  black: "#18181b",
  red: "#f87171",
  green: "#34d399",
  yellow: "#fbbf24",
  blue: "#60a5fa",
  magenta: "#c4b5fd",
  cyan: "#67e8f9",
  white: "#d4d4d8",
  brightBlack: "#8e8e96",
  brightWhite: "#fafafa",
};

const claudeLightColors: Partial<Record<ThemeColorKey, string>> = {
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

const claudeDarkColors: Partial<Record<ThemeColorKey, string>> = {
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

const claudeLightTerminal: Partial<Record<TerminalColorKey, string>> = {
  red: "#bf4d43",
  green: "#457a68",
  yellow: "#b86523",
  blue: "#184f95",
  magenta: "#827dbd",
  cyan: "#457a68",
  white: "#5e5d59",
  brightBlack: "#87867f",
};

const claudeDarkTerminal: Partial<Record<TerminalColorKey, string>> = {
  red: "#d96b62",
  green: "#79b8a2",
  yellow: "#d98d52",
  blue: "#90c3f6",
  magenta: "#cbcadb",
  cyan: "#bcd1ca",
  white: "#e8e6dc",
  brightBlack: "#9c9a92",
  brightWhite: "#faf9f5",
};

const deepseekLightColors: Partial<Record<ThemeColorKey, string>> = {
  chrome: "#f5f6f7",
  chromeDark: "#ebeef2",
  sidebar: "#f9fafb",
  sidebarInk: "#0f1115",
  toolbar: "#ffffff",
  toolbarInk: "#0f1115",
  strong: "#0f1115",
  muted: "#61666b",
  line: "#e1e5ee",
  input: "#ffffff",
  hover: "#f1f3f5",
  selected: "#ebeef2",
  selection: "#d3e2ff",
  button: "#3964fe",
  buttonInk: "#ffffff",
  link: "#3964fe",
  focus: "#3964fe",
  success: "#168a44",
  warning: "#d97706",
  danger: "#dc2626",
  inactive: "#81858c",
};

const deepseekDarkColors: Partial<Record<ThemeColorKey, string>> = {
  chrome: "#232427",
  chromeDark: "#2c2c2e",
  sidebar: "#1b1b1c",
  sidebarInk: "#f9fafb",
  toolbar: "#151517",
  toolbarInk: "#f9fafb",
  strong: "#ffffff",
  muted: "#92979f",
  line: "#2e3035",
  input: "#1b1b1c",
  hover: "#2c2c2e",
  selected: "#353638",
  selection: "#283142",
  button: "#4d6bfe",
  buttonInk: "#ffffff",
  link: "#679efe",
  focus: "#5686fe",
  success: "#4ed17e",
  warning: "#f7ad31",
  danger: "#f25a5a",
  inactive: "#81858c",
};

export const themeCatalog: ThemeCatalogItem[] = [
  {
    id: "codex",
    name: "默认 · 暖沙纸",
    darkName: "默认 · 暖炭石",
    group: "经典",
    description:
      "Tone UI Radix Sand 暖沙画布与暖炭石工作区，90/9/1 克制层级与 Claude Orange（#D97757 OKLCH）功能焦点。",
    light: light("#ba5b3c", "#fdfdfc", "#171615", toneSandLightColors, toneSandLightTerminal),
    dark: dark("#d27f65", "#101010", "#f5f4f2", toneSandDarkColors, toneSandDarkTerminal),
  },
  {
    id: "zinc-studio",
    name: "冷白画室 · Zinc",
    darkName: "曜石画室 · Zinc",
    group: "经典",
    description: "经典冷白画布与深曜石暗色工作区，搭配高对比黑白层级与功能蓝焦点。",
    light: light("#0b7fff", "#ffffff", "#09090b", zincStudioLightColors, zincStudioLightTerminal),
    dark: dark("#4099ff", "#09090b", "#fafafa", zincStudioDarkColors, zincStudioDarkTerminal),
  },
  {
    id: "claude-warm",
    name: "Claude 暖纸",
    darkName: "Claude 炭灰",
    group: "经典",
    description: "暖纸与炭灰工作区配色，搭配温润石阶灰与赤陶焦点。",
    light: light("#c6613f", "#faf9f5", "#141413", claudeLightColors, claudeLightTerminal),
    dark: dark("#d97757", "#232220", "#faf9f5", claudeDarkColors, claudeDarkTerminal),
  },
  {
    id: "deepseek",
    name: "DeepSeek",
    group: "经典",
    description: "DeepSeek 开放平台与 Chat 同源配色，标志性品牌蓝与蓝灰层级。",
    light: light("#3964fe", "#ffffff", "#0f1115", deepseekLightColors),
    dark: dark("#5686fe", "#151517", "#f9fafb", deepseekDarkColors),
  },
  {
    id: "solarized",
    name: "Solarized",
    group: "经典",
    description: "暖米白与深青底色，使用低饱和度的阅读配色。",
    light: light("#856200", "#fdf6e3", "#52686f", {
      chrome: "#f4edd9",
      sidebar: "#f4edd9",
      toolbar: "#f7f1df",
      input: "#fffdf6",
      strong: "#073642",
      muted: "#5b7077",
      inactive: "#6b7f86",
    }),
    dark: dark("#b58900", "#002b36", "#9eabaa", {
      chrome: "#06323d",
      sidebar: "#06323d",
      toolbar: "#06323d",
      strong: "#eee8d5",
      muted: "#90a1a3",
      inactive: "#7b9094",
    }),
  },
  {
    id: "ayu",
    name: "Ayu",
    group: "经典",
    description: "深蓝灰背景，搭配温暖的金色强调。",
    dark: dark("#e6b450", "#10141c", "#bfbdb6", {
      muted: "#959799",
      inactive: "#82858a",
    }),
  },
  {
    id: "vscode-modern",
    name: "VS Code Modern",
    group: "编辑器",
    description: "参考 VS Code Modern，区分工作区、侧栏和输入框的层级。",
    light: light(
      "#005fb8",
      "#ffffff",
      "#3b3b3b",
      {
        chrome: "#f8f8f8",
        sidebar: "#f8f8f8",
        toolbar: "#f8f8f8",
        line: "#cecece",
        strong: "#1f1f1f",
        muted: "#616161",
        hover: "#f2f2f2",
        selected: "#e8e8e8",
        selection: "#add6ff",
        button: "#005fb8",
        buttonInk: "#ffffff",
      },
      {
        red: "#a31515",
        green: "#176b23",
        yellow: "#795e26",
        blue: "#005fb8",
        magenta: "#813f9c",
        cyan: "#006b70",
        brightBlack: "#616161",
      },
    ),
    dark: dark(
      "#0078d4",
      "#1f1f1f",
      "#cccccc",
      {
        chrome: "#181818",
        sidebar: "#181818",
        toolbar: "#181818",
        input: "#313131",
        line: "#3c3c3c",
        strong: "#ffffff",
        muted: "#9d9d9d",
        hover: "#2b2b2b",
        selected: "#353535",
        selection: "#264f78",
        button: "#0078d4",
        buttonInk: "#ffffff",
        link: "#4daafc",
      },
      {
        red: "#f48771",
        green: "#89d185",
        yellow: "#dcdcaa",
        blue: "#4daafc",
        magenta: "#c586c0",
        cyan: "#4ec9b0",
        white: "#cccccc",
        brightBlack: "#9d9d9d",
      },
    ),
  },
  {
    id: "vscode-classic",
    name: "VS Code Classic",
    group: "编辑器",
    description: "参考经典 Light+ / Dark+，蓝色强调与清楚的面板分区。",
    light: light(
      "#0066b8",
      "#ffffff",
      "#202020",
      {
        chrome: "#f3f3f3",
        sidebar: "#f3f3f3",
        toolbar: "#f3f3f3",
        line: "#b8b8b8",
        muted: "#5a5a5a",
        selected: "#d6ebff",
        selection: "#add6ff",
        button: "#0066b8",
        buttonInk: "#ffffff",
      },
      {
        red: "#a31515",
        green: "#176b23",
        yellow: "#795e26",
        blue: "#0451a5",
        magenta: "#813f9c",
        cyan: "#006b70",
      },
    ),
    dark: dark(
      "#569cd6",
      "#1e1e1e",
      "#d4d4d4",
      {
        chrome: "#252526",
        sidebar: "#252526",
        toolbar: "#252526",
        line: "#333337",
        muted: "#a0a0a0",
        selected: "#37373d",
        selection: "#264f78",
        button: "#0e639c",
        buttonInk: "#ffffff",
      },
      {
        red: "#f48771",
        green: "#b5cea8",
        yellow: "#dcdcaa",
        blue: "#569cd6",
        magenta: "#c586c0",
        cyan: "#4ec9b0",
        white: "#d4d4d4",
      },
    ),
  },
  {
    id: "github",
    name: "GitHub",
    group: "编辑器",
    description: "清爽的蓝灰配色，提供白底与深色两套搭配。",
    light: light(
      "#0969da",
      "#ffffff",
      "#24292f",
      {
        chrome: "#f6f8fa",
        sidebar: "#f6f8fa",
        toolbar: "#f6f8fa",
        line: "#d0d7de",
        muted: "#57606a",
        selected: "#ddf4ff",
        button: "#1a7f37",
        buttonInk: "#ffffff",
        success: "#1a7f37",
        danger: "#cf222e",
        warning: "#9a6700",
      },
      {
        red: "#cf222e",
        green: "#1a7f37",
        yellow: "#9a6700",
        blue: "#0969da",
        magenta: "#8250df",
        cyan: "#1b7c83",
        white: "#57606a",
      },
    ),
    dark: dark(
      "#58a6ff",
      "#0d1117",
      "#e6edf3",
      {
        chrome: "#161b22",
        sidebar: "#161b22",
        toolbar: "#161b22",
        line: "#30363d",
        muted: "#9da7b3",
        selected: "#253a52",
        button: "#238636",
        buttonInk: "#ffffff",
        success: "#7ee787",
        danger: "#ff7b72",
        warning: "#e3b341",
      },
      {
        red: "#ff7b72",
        green: "#7ee787",
        yellow: "#e3b341",
        blue: "#79c0ff",
        magenta: "#d2a8ff",
        cyan: "#a5d6ff",
        white: "#e6edf3",
        brightBlack: "#9da7b3",
      },
    ),
  },
  {
    id: "nord",
    name: "Nord",
    group: "编辑器",
    description: "冷调蓝灰与冰蓝强调，参考 Nord 的极地色板。",
    light: light(
      "#375f88",
      "#eceff4",
      "#2e3440",
      {
        chrome: "#e5e9f0",
        sidebar: "#e5e9f0",
        toolbar: "#e5e9f0",
        line: "#9aa7b8",
        muted: "#4c566a",
        selected: "#cbd9e8",
        button: "#375f88",
        buttonInk: "#ffffff",
      },
      {
        red: "#963f4c",
        green: "#466637",
        yellow: "#795d22",
        blue: "#375f88",
        magenta: "#80567b",
        cyan: "#346b70",
      },
    ),
    dark: dark(
      "#88c0d0",
      "#2e3440",
      "#eceff4",
      {
        chrome: "#3b4252",
        sidebar: "#3b4252",
        toolbar: "#3b4252",
        line: "#69778f",
        muted: "#bac5d6",
        selected: "#4c566a",
        button: "#88c0d0",
        buttonInk: "#2e3440",
        success: "#a3be8c",
        danger: "#e39aa3",
        warning: "#ebcb8b",
      },
      {
        black: "#4c566a",
        red: "#e39aa3",
        green: "#a3be8c",
        yellow: "#ebcb8b",
        blue: "#81a1c1",
        magenta: "#b48ead",
        cyan: "#8fbcbb",
        white: "#e5e9f0",
        brightBlack: "#9aa7b8",
        brightWhite: "#eceff4",
      },
    ),
  },
  {
    id: "dracula",
    name: "Dracula",
    group: "编辑器",
    description: "紫灰底色，搭配粉、紫与青绿的鲜明终端色板。",
    dark: dark(
      "#bd93f9",
      "#282a36",
      "#f8f8f2",
      {
        chrome: "#21222c",
        sidebar: "#21222c",
        toolbar: "#21222c",
        line: "#383c4e",
        muted: "#b5bfdc",
        selected: "#44475a",
        button: "#bd93f9",
        buttonInk: "#282a36",
        success: "#50fa7b",
        danger: "#ff8080",
        warning: "#f1fa8c",
      },
      {
        black: "#44475a",
        red: "#ff8080",
        green: "#50fa7b",
        yellow: "#f1fa8c",
        blue: "#bd93f9",
        magenta: "#ff79c6",
        cyan: "#8be9fd",
        white: "#f8f8f2",
        brightBlack: "#b5bfdc",
        brightRed: "#ff9f9f",
        brightGreen: "#8affaa",
        brightYellow: "#ffffa5",
        brightBlue: "#d6b7ff",
        brightMagenta: "#ffa4da",
        brightCyan: "#b2f2ff",
        brightWhite: "#ffffff",
      },
    ),
  },
  {
    id: "monokai",
    name: "Monokai",
    group: "编辑器",
    description: "参考 VS Code Monokai，橄榄黑背景与鲜明的暖色强调。",
    dark: dark(
      "#f8c555",
      "#272822",
      "#f8f8f2",
      {
        chrome: "#1e1f1c",
        sidebar: "#1e1f1c",
        toolbar: "#1e1f1c",
        line: "#3b3c35",
        muted: "#c0bea8",
        selected: "#414339",
        button: "#f8c555",
        buttonInk: "#272822",
        success: "#a6e22e",
        danger: "#ff719c",
        warning: "#e6db74",
      },
      {
        red: "#ff719c",
        green: "#a6e22e",
        yellow: "#e6db74",
        blue: "#66d9ef",
        magenta: "#ae81ff",
        cyan: "#a1efe4",
        white: "#f8f8f2",
        brightBlack: "#c0bea8",
      },
    ),
  },
  {
    id: "paper",
    name: "纸白 · Typora 风格",
    group: "阅读",
    description: "参考 Typora 的 GitHub 阅读主题，白纸、深灰文字和克制的蓝色链接。",
    light: light(
      "#336da0",
      "#ffffff",
      "#333333",
      {
        chrome: "#f7f7f7",
        sidebar: "#f7f7f7",
        toolbar: "#fafafa",
        line: "#c8c8c8",
        muted: "#666666",
        strong: "#202020",
        button: "#333333",
        buttonInk: "#ffffff",
      },
      {
        red: "#a33a3a",
        green: "#426e37",
        yellow: "#775b25",
        blue: "#336da0",
        magenta: "#865b8e",
        cyan: "#226b70",
        white: "#666666",
      },
    ),
  },
  {
    id: "sepia",
    name: "暖纸 · Sepia",
    group: "阅读",
    description: "参考 Typora 的暖纸阅读风格，米色背景、棕色强调与柔和分区。",
    light: light(
      "#80552f",
      "#f8f0e3",
      "#514437",
      {
        chrome: "#eee3d1",
        sidebar: "#eee3d1",
        toolbar: "#f3e9da",
        line: "#b1a18b",
        muted: "#6d5a48",
        selected: "#e1d2bb",
        button: "#80552f",
        buttonInk: "#fffaf1",
        link: "#76502e",
      },
      {
        red: "#993c2c",
        green: "#4f652c",
        yellow: "#775314",
        blue: "#355e85",
        magenta: "#79517e",
        cyan: "#28665f",
        white: "#6d5a48",
      },
    ),
  },
  {
    id: "night",
    name: "夜间 · Typora 风格",
    group: "阅读",
    description: "参考 Typora Night，使用柔和蓝灰底色与较低饱和度的强调色。",
    dark: dark(
      "#a6c9ea",
      "#363b40",
      "#e0e4e8",
      {
        chrome: "#2b3035",
        sidebar: "#2b3035",
        toolbar: "#2b3035",
        line: "#434a52",
        muted: "#b8bfc6",
        selected: "#505b65",
        button: "#a6c9ea",
        buttonInk: "#263440",
        success: "#b1d0a7",
        danger: "#f0a5a5",
        warning: "#e7c78c",
      },
      {
        red: "#f0a5a5",
        green: "#b1d0a7",
        yellow: "#e7c78c",
        blue: "#a6c9ea",
        magenta: "#cfb0db",
        cyan: "#a1d4cf",
        white: "#e0e4e8",
        brightBlack: "#b8bfc6",
      },
    ),
  },
  {
    id: "color-vision",
    name: "色觉友好 · 蓝橙",
    group: "无障碍",
    description: "用蓝色和橙色区分成功与错误，减少红绿依赖；状态仍有图标和文字。",
    light: {
      ...light(
        "#005a9c",
        "#ffffff",
        "#17212b",
        {
          chrome: "#f2f5f8",
          sidebar: "#f2f5f8",
          toolbar: "#f2f5f8",
          chromeDark: "#e8edf2",
          strong: "#0c1722",
          muted: "#46596b",
          line: "#6b7785",
          input: "#ffffff",
          hover: "#e5edf5",
          selected: "#c9dff2",
          selection: "#c9dff2",
          button: "#005a9c",
          buttonInk: "#ffffff",
          accentInk: "#ffffff",
          link: "#005a9c",
          focus: "#005a9c",
          success: "#005a9c",
          danger: "#a63b00",
          warning: "#735700",
          inactive: "#546477",
        },
        {
          black: "#17212b",
          red: "#a63b00",
          green: "#005a9c",
          yellow: "#735700",
          blue: "#5a3cbd",
          magenta: "#a13d75",
          cyan: "#006b63",
          white: "#5c6673",
          brightBlack: "#46596b",
          brightRed: "#9c3500",
          brightGreen: "#004c86",
          brightYellow: "#654b00",
          brightBlue: "#4d329f",
          brightMagenta: "#8c3265",
          brightCyan: "#005c55",
          brightWhite: "#384552",
        },
      ),
      opaqueWindows: true,
    },
    dark: {
      ...dark(
        "#56b4e9",
        "#121b24",
        "#f1f5f9",
        {
          chrome: "#1b2835",
          sidebar: "#1b2835",
          toolbar: "#1b2835",
          chromeDark: "#233447",
          strong: "#ffffff",
          muted: "#b3c4d6",
          line: "#8197ab",
          input: "#121b24",
          hover: "#2b4056",
          selected: "#334c66",
          selection: "#334c66",
          button: "#56b4e9",
          buttonInk: "#0a1822",
          accentInk: "#0a1822",
          link: "#87cefa",
          focus: "#ffcc80",
          success: "#56b4e9",
          danger: "#ffad66",
          warning: "#e6d55a",
          inactive: "#a6b3c3",
        },
        {
          black: "#a7b6c2",
          red: "#ffad66",
          green: "#56b4e9",
          yellow: "#e6d55a",
          blue: "#a89dff",
          magenta: "#f19ccb",
          cyan: "#74d6c5",
          white: "#eceff4",
          brightBlack: "#cad5df",
          brightRed: "#ffc18f",
          brightGreen: "#87cefa",
          brightYellow: "#f2e68b",
          brightBlue: "#c6beff",
          brightMagenta: "#f7bfdf",
          brightCyan: "#a1e9dc",
          brightWhite: "#ffffff",
        },
      ),
      opaqueWindows: true,
    },
  },
  {
    id: "high-contrast",
    name: "高对比",
    group: "无障碍",
    description: "提高文字、边框和焦点的对比度，关闭窗口半透明；浅色为白底，深色为黑底。",
    light: {
      ...light(
        "#002b66",
        "#ffffff",
        "#000000",
        {
          chrome: "#ffffff",
          sidebar: "#ffffff",
          toolbar: "#ffffff",
          chromeDark: "#f0f0f0",
          strong: "#000000",
          muted: "#333333",
          line: "#595959",
          input: "#ffffff",
          hover: "#ededed",
          selected: "#e0e0e0",
          selection: "#d4d4d4",
          button: "#000000",
          buttonInk: "#ffffff",
          accentInk: "#ffffff",
          link: "#002b66",
          focus: "#000000",
          success: "#003b73",
          danger: "#8a2800",
          warning: "#554000",
          inactive: "#3f3f3f",
        },
        {
          black: "#000000",
          red: "#8a2800",
          green: "#003b73",
          yellow: "#554000",
          blue: "#003587",
          magenta: "#651153",
          cyan: "#005248",
          white: "#3f3f3f",
          brightBlack: "#333333",
          brightRed: "#792200",
          brightGreen: "#00315f",
          brightYellow: "#483600",
          brightBlue: "#002d72",
          brightMagenta: "#580d47",
          brightCyan: "#00453c",
          brightWhite: "#202020",
        },
      ),
      opaqueWindows: true,
    },
    dark: {
      ...dark(
        "#00e5ff",
        "#000000",
        "#ffffff",
        {
          chrome: "#000000",
          sidebar: "#000000",
          toolbar: "#000000",
          chromeDark: "#151515",
          strong: "#ffffff",
          muted: "#dedede",
          line: "#a6a6a6",
          input: "#000000",
          hover: "#1c1c1c",
          selected: "#252525",
          selection: "#424242",
          button: "#ffffff",
          buttonInk: "#000000",
          accentInk: "#000000",
          link: "#64d8ff",
          focus: "#ffff00",
          success: "#75d8ff",
          danger: "#ffb86b",
          warning: "#ffea00",
          inactive: "#d0d0d0",
        },
        {
          black: "#bdbdbd",
          red: "#ffb86b",
          green: "#75d8ff",
          yellow: "#ffea00",
          blue: "#8fbfff",
          magenta: "#f4aaff",
          cyan: "#79f4dc",
          white: "#eeeeee",
          brightBlack: "#dedede",
          brightRed: "#ffd2a6",
          brightGreen: "#b7edff",
          brightYellow: "#fff59d",
          brightBlue: "#c4dcff",
          brightMagenta: "#f9d3ff",
          brightCyan: "#b9ffef",
          brightWhite: "#ffffff",
        },
      ),
      opaqueWindows: true,
    },
  },
];

export const presets: Record<ThemeVariant, Record<string, ThemePresetDefinition>> = {
  light: Object.fromEntries(
    themeCatalog
      .filter((item): item is ThemeCatalogItem & { light: ThemePresetDefinition } =>
        Boolean(item.light),
      )
      .map((item) => [item.id, item.light]),
  ),
  dark: Object.fromEntries(
    themeCatalog
      .filter((item): item is ThemeCatalogItem & { dark: ThemePresetDefinition } =>
        Boolean(item.dark),
      )
      .map((item) => [item.id, item.dark]),
  ),
};

export const presetNames: Record<string, string> = Object.fromEntries(
  themeCatalog.map((item) => [item.id, item.name]),
);

export const presetGroups: string[] = ["经典", "编辑器", "阅读", "无障碍"];

export const presetInfo: Record<string, ThemeCatalogItem> = Object.fromEntries(
  themeCatalog.map((item) => [item.id, item]),
);

/** Returns the variant-appropriate display name for a preset catalog item. */
export function presetDisplayName(item: ThemeCatalogItem, variant: ThemeVariant): string {
  return variant === "dark" && item.darkName ? item.darkName : item.name;
}

/** Resolves a preset ID into its variant-appropriate display label. */
export function getPresetDisplayName(id: string, variant: ThemeVariant): string {
  const item = presetInfo[id];
  if (!item) return presetNames[id] || "自定义";
  return presetDisplayName(item, variant);
}

export function applyThemePreset(
  current: ThemeConfig,
  variant: ThemeVariant,
  id: string,
): ThemeConfig {
  const preset = presets[variant]?.[id];
  if (!preset) throw new Error("所选主题不支持当前明暗模式");
  return {
    ...current,
    ...structuredClone(preset),
    opaqueWindows: preset.opaqueWindows ?? false,
    preset: id,
    colors: structuredClone(preset.colors),
    terminal: structuredClone(preset.terminal),
  };
}
