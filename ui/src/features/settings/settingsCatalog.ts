export interface SettingsSearchEntry {
  section: string;
  sectionLabel: string;
  setting?: string;
  label: string;
  keywords: string;
}

export type SettingsCatalogItem = SettingsSearchEntry;

export interface SettingsSearchSelection {
  section: string;
  setting?: string;
}

export const SETTINGS_SEARCH_ITEMS: readonly SettingsSearchEntry[] = [
  {
    section: "general",
    sectionLabel: "偏好设置",
    label: "通用",
    keywords: "general claude ide mode terminal keyboard shortcuts notifications quit 通用",
  },
  {
    section: "general",
    sectionLabel: "通用",
    setting: "general.defaultIdeMode",
    label: "默认工作区视图",
    keywords: "default ide mode pure chat vscode 工作区 视图 纯净对话 完整 IDE",
  },
  {
    section: "general",
    sectionLabel: "通用",
    setting: "general.lruLimit",
    label: "同时驻留项目",
    keywords: "lru limit project keepalive memory pool 项目保活 驻留 常驻 内存 切换 缓存 不限",
  },
  {
    section: "general",
    sectionLabel: "通用",
    setting: "general.idleSuspend",
    label: "闲置自动休眠",
    keywords: "idle auto suspend sleep hibernate 空闲 闲置 自动休眠 省电 内存休眠",
  },
  {
    section: "general",
    sectionLabel: "通用",
    setting: "general.quitBehavior",
    label: "退出应用默认行为",
    keywords: "quit exit close behavior stop keep ask 退出 行为 保留运行 停止环境 询问",
  },
  {
    section: "general",
    sectionLabel: "通用",
    setting: "general.autoStart",
    label: "启动时自动拉起环境",
    keywords: "auto start launch boot environment vm 自动启动 开机拉起 虚拟机",
  },
  {
    section: "general",
    sectionLabel: "通用",
    setting: "general.notifyWaiting",
    label: "Claude 等待确认通知",
    keywords: "notification alert permission waiting claude 系统通知 权限 确认 提醒",
  },
  {
    section: "general",
    sectionLabel: "通用",
    setting: "general.notifyCompleted",
    label: "Claude 回复完成通知",
    keywords: "notification alert completed done claude 系统通知 完成 提醒",
  },
  {
    section: "general",
    sectionLabel: "通用",
    setting: "general.keyboard",
    label: "键盘映射",
    keywords: "keyboard mapping mac native keymap vnc",
  },
  {
    section: "general",
    sectionLabel: "通用",
    setting: "general.clockFormat",
    label: "时间格式",
    keywords: "clock format 12 24 hour time 时钟",
  },
  {
    section: "general",
    sectionLabel: "通用",
    setting: "general.balancedDisplay",
    label: "优先流畅",
    keywords: "balanced display vnc frame smoothness",
  },
  {
    section: "general",
    sectionLabel: "通用",
    setting: "general.lockStandardResolution",
    label: "锁定标准显示器分辨率（1920×1080）",
    keywords:
      "lock standard resolution 1920 1080 display screen 分辨率 锁定 桌面缩放 显示设置 窗口分辨率",
  },
  {
    section: "general",
    sectionLabel: "通用",
    setting: "general.shortcuts",
    label: "快捷键",
    keywords: "shortcuts hotkeys keybindings",
  },
  {
    section: "appearance",
    sectionLabel: "偏好设置",
    label: "外观与字体",
    keywords: "appearance theme dark light font typography claude code-server 字体 主题 外观",
  },
  {
    section: "appearance",
    sectionLabel: "外观与字体",
    setting: "appearance.mode",
    label: "外观模式",
    keywords: "appearance mode light dark system theme 浅色 深色 跟随系统",
  },
  {
    section: "appearance",
    sectionLabel: "外观与字体",
    setting: "appearance.lightTheme",
    label: "浅色主题",
    keywords: "light theme preset palette",
  },
  {
    section: "appearance",
    sectionLabel: "外观与字体",
    setting: "appearance.darkTheme",
    label: "深色主题",
    keywords: "dark theme preset palette",
  },
  {
    section: "appearance",
    sectionLabel: "外观与字体",
    setting: "appearance.dhSurface",
    label: "浮层材质",
    keywords:
      "surface material glass solid translucent opaque 浮层材质 窗口材质 窗口半透明 材质 浮层玻璃 液态玻璃 纯色",
  },
  {
    section: "appearance",
    sectionLabel: "外观与字体",
    setting: "appearance.glassClarity",
    label: "玻璃通透度",
    keywords: "glass clarity clear regular frosted tinted 玻璃通透度 通透 均衡 磨砂 浓雾",
  },
  {
    section: "appearance",
    sectionLabel: "外观与字体",
    setting: "appearance.dhAccent",
    label: "强调色",
    keywords:
      "accent color terracotta cobalt forest indigo crimson obsidian blue emerald violet amber rose mono 强调色 赤陶 钴蓝 松绿 靛蓝 绯红 曜石 功能蓝 翠绿 靛紫 琥珀 玫瑰 纯墨",
  },
  {
    section: "appearance",
    sectionLabel: "外观与字体",
    setting: "appearance.dhDensity",
    label: "界面密度",
    keywords: "density compact default spacious 界面密度 紧凑 默认 舒展 间距",
  },
  {
    section: "appearance",
    sectionLabel: "外观与字体",
    setting: "appearance.uiFontSize",
    label: "界面字号",
    keywords: "ui font size px typography 界面 字号",
  },
  {
    section: "appearance",
    sectionLabel: "外观与字体",
    setting: "appearance.uiFontFamily",
    label: "界面字体",
    keywords: "ui font family inter pingfang typography 界面 字体",
  },
  {
    section: "appearance",
    sectionLabel: "外观与字体",
    setting: "appearance.claudeFontSize",
    label: "Claude 对话字号",
    keywords:
      "claude code plugin chat font size webview code-server vscode 插件 对话 聊天 字号 大小",
  },
  {
    section: "appearance",
    sectionLabel: "外观与字体",
    setting: "appearance.claudeFontFamily",
    label: "Claude 对话字体",
    keywords: "claude code plugin chat font family webview code-server vscode 插件 对话 字体",
  },
  {
    section: "appearance",
    sectionLabel: "外观与字体",
    setting: "appearance.codeFontSize",
    label: "代码与终端字号",
    keywords:
      "code editor terminal font size monospace px code-server vscode 代码 终端 编辑器 字号",
  },
  {
    section: "appearance",
    sectionLabel: "外观与字体",
    setting: "appearance.codeFontFamily",
    label: "代码与终端字体",
    keywords:
      "code editor terminal font family jetbrains mono menlo sf mono code-server 代码 终端 字体",
  },
  {
    section: "appearance",
    sectionLabel: "外观与字体",
    setting: "appearance.reducedMotion",
    label: "减少动效",
    keywords: "reduced motion animation 省电 护眼 动画",
  },
  {
    section: "appearance",
    sectionLabel: "外观与字体",
    setting: "appearance.soundEffects",
    label: "交互轻音效",
    keywords: "sound audio acoustic tap glass 音效 声音 敲玻璃",
  },
  {
    section: "appearance",
    sectionLabel: "外观与字体",
    setting: "appearance.customThemes",
    label: "自定义配色与主题库",
    keywords: "custom theme color library import export 自定义主题 导出 导入",
  },
  {
    section: "region",
    sectionLabel: "偏好设置",
    label: "语言与时区",
    keywords: "region timezone locale browser language 时区与语言",
  },
  {
    section: "region",
    sectionLabel: "语言与时区",
    setting: "region.autoTimezone",
    label: "自动时区",
    keywords: "auto timezone probe detect 自动同步 代理出口 跟随出口 跟随出口时区 地区与语言",
  },
  {
    section: "region",
    sectionLabel: "语言与时区",
    setting: "region.timezone",
    label: "系统时区",
    keywords: "timezone utc tz 安全东八区 新加坡 台北",
  },
  {
    section: "region",
    sectionLabel: "语言与时区",
    setting: "region.locale",
    label: "系统语言",
    keywords: "locale system language utf8 linux 隔离环境",
  },
  {
    section: "region",
    sectionLabel: "语言与时区",
    setting: "region.browserLanguage",
    label: "网页语言",
    keywords: "browser language accept-language 网页首选语言 浏览器语言 同步出口语言",
  },
  {
    section: "region",
    sectionLabel: "语言与时区",
    setting: "region.autoBrowserLanguage",
    label: "自动同步网页语言",
    keywords: "auto browser language sync exit region 网页语言 浏览器语言 自动跟随 出口",
  },
  {
    section: "claude-accounts",
    sectionLabel: "隔离环境",
    label: "Claude 账号",
    keywords: "claude accounts quota login profile multi account 账号 配额 调度 登录",
  },
  {
    section: "claude-accounts",
    sectionLabel: "Claude 账号",
    setting: "accounts.scheduling",
    label: "账号调度策略",
    keywords: "scheduling balanced sequential order priority 调度 均衡分配 顺序优先 优先级",
  },
  {
    section: "providers",
    sectionLabel: "隔离环境",
    label: "模型供应商",
    keywords:
      "providers provider model api key token base url bridge 供应商 模型供应商 自定义供应商 桥接 Magpie DeepSeek GLM 智谱 MiniMax Kimi Moonshot 百炼 火山方舟 OpenRouter Anthropic 模型映射",
  },
  {
    section: "providers",
    sectionLabel: "模型供应商",
    setting: "providers.custom",
    label: "添加与切换自定义供应商",
    keywords:
      "add switch custom provider magpie deepseek glm minimax kimi openrouter 预设 模板 本机路由",
  },
  {
    section: "providers",
    sectionLabel: "模型供应商",
    setting: "providers.models",
    label: "API Key 与模型映射",
    keywords: "api key auth token bearer anthropic_model opus sonnet haiku 密钥 默认模型 模型列表",
  },
  {
    section: "browser",
    sectionLabel: "隔离环境",
    label: "浏览器",
    keywords: "browser chromium tabs cookie extensions homepage 浏览器 标签页 主页 隐私 扩展",
  },
  {
    section: "browser",
    sectionLabel: "浏览器",
    setting: "browser.displayMode",
    label: "浏览器默认展示方式",
    keywords: "browser display mode full split docked 全幅 分屏 抽屉 视图 打开方式",
  },
  {
    section: "browser",
    sectionLabel: "浏览器",
    setting: "browser.tabLayout",
    label: "浏览器标签栏布局",
    keywords: "browser tab layout horizontal vertical 顶部 统一栏 侧边 竖排 标签栏",
  },
  {
    section: "browser",
    sectionLabel: "浏览器",
    setting: "browser.homeUrl",
    label: "新标签页地址",
    keywords: "browser home url new tab bing google claude 新标签页 主页 默认网址",
  },
  {
    section: "browser",
    sectionLabel: "浏览器",
    setting: "browser.privacy",
    label: "隐私与网站数据",
    keywords:
      "browser privacy cookies cache clear storage incognito cookie 隐私 网站数据 清空 无痕",
  },
  {
    section: "browser",
    sectionLabel: "浏览器",
    setting: "browser.extensions",
    label: "浏览器扩展程序",
    keywords: "browser extensions zip chrome plugin 扩展 插件 安装 管理",
  },
  {
    section: "browser",
    sectionLabel: "浏览器",
    setting: "browser.about",
    label: "浏览器引擎与隔离",
    keywords: "browser engine chromium version about 引擎 版本 隔离",
  },
  {
    section: "network",
    sectionLabel: "隔离环境",
    label: "网络与代理",
    keywords: "network proxy dns exit ip vpn git 安全",
  },
  {
    section: "network",
    sectionLabel: "网络与代理",
    setting: "network.proxy",
    label: "代理节点",
    keywords: "proxy nodes sources route chain speed delay",
  },
  {
    section: "network",
    sectionLabel: "网络与代理",
    setting: "network.dnsUrl",
    label: "加密 DNS",
    keywords: "dns doh encrypted url cloudflare google quad9",
  },
  {
    section: "network",
    sectionLabel: "网络与代理",
    setting: "network.exitProbe",
    label: "出口探测",
    keywords: "exit probe ip location check",
  },
  {
    section: "network",
    sectionLabel: "网络与代理",
    setting: "network.staticIp",
    label: "静态 IP",
    keywords: "static dynamic ip exit policy",
  },
  {
    section: "network",
    sectionLabel: "网络与代理",
    setting: "network.blockHostingAsn",
    label: "拦截机房 / VPN 出口",
    keywords: "block hosting asn vpn safety 住宅 机房 严选出口 拦截机房",
  },
  {
    section: "network",
    sectionLabel: "网络与代理",
    setting: "network.gitIdentity",
    label: "隔离环境虚拟 Git 身份",
    keywords:
      "git identity author email name override privacy 虚拟身份 独立 Git 身份 项目隐私 隐私 隔离 邮箱 姓名",
  },
  {
    section: "resources",
    sectionLabel: "隔离环境",
    label: "资源与存储",
    keywords: "resources storage memory cpu vz vm disk snapshot",
  },
  {
    section: "resources",
    sectionLabel: "资源与存储",
    setting: "resources.memory",
    label: "内存上限",
    keywords: "memory ram gib gb vm limit",
  },
  {
    section: "resources",
    sectionLabel: "资源与存储",
    setting: "resources.cpus",
    label: "CPU 核心",
    keywords: "cpu cores count quota",
  },
  {
    section: "resources",
    sectionLabel: "资源与存储",
    setting: "resources.storage",
    label: "环境存储",
    keywords: "storage directory migrate backup disk",
  },
  {
    section: "resources",
    sectionLabel: "资源与存储",
    setting: "resources.snapshots",
    label: "环境快照",
    keywords: "snapshots backup rollback restore cow apfs 快照 回滚 恢复",
  },
  {
    section: "maintenance",
    sectionLabel: "隔离环境",
    label: "维护与诊断",
    keywords: "maintenance versions cache diagnostics logs restore 组件 清理 工具链 维护 配置回退",
  },
  {
    section: "maintenance",
    sectionLabel: "维护与诊断",
    setting: "maintenance.versions",
    label: "运行时与工具链",
    keywords: "versions chromium claude code-server git update tools 环境组件",
  },
  {
    section: "maintenance",
    sectionLabel: "维护与诊断",
    setting: "maintenance.cache",
    label: "缓存清理",
    keywords: "cache clean scan restore batch 环境缓存",
  },
  {
    section: "maintenance",
    sectionLabel: "维护与诊断",
    setting: "maintenance.diagnostics",
    label: "日志与诊断",
    keywords: "diagnostics logs export zip 本机日志 脱敏",
  },
  {
    section: "maintenance",
    sectionLabel: "维护与诊断",
    setting: "maintenance.restore",
    label: "恢复上一配置",
    keywords: "restore previous profile config rollback 回退 配置备份",
  },
  {
    section: "about",
    sectionLabel: "关于",
    label: "关于",
    keywords: "about ladybox version commit release",
  },
  {
    section: "about",
    sectionLabel: "关于",
    setting: "about.updates",
    label: "检查更新",
    keywords: "update check release version install 安装 升级",
  },
  {
    section: "about",
    sectionLabel: "关于",
    setting: "about.channel",
    label: "更新通道",
    keywords: "update channel stable prerelease beta rc 正式版 测试版 通道",
  },
];

export const SETTINGS_SEARCH_ENTRIES: readonly SettingsSearchEntry[] = SETTINGS_SEARCH_ITEMS;

export const VNC_ONLY_SETTINGS: ReadonlySet<string> = new Set([
  "general.keyboard",
  "general.balancedDisplay",
  "general.lockStandardResolution",
]);

/** Matches a settings catalog item against whitespace-separated CJK/English query tokens. */
export function matchesSettingsSearchQuery(entry: SettingsSearchEntry, rawQuery: string): boolean {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return true;
  const hay = `${entry.label} ${entry.sectionLabel} ${entry.keywords}`.toLowerCase();
  return q.split(/\s+/).every((part) => hay.includes(part));
}

/** Filters settings search items while optionally hiding VNC-only display preferences. */
export function filterSettingsSearchItems(
  rawQuery: string,
  options?: { hostNativeBrowser?: boolean },
): SettingsSearchEntry[] {
  const hostNativeBrowser = Boolean(options?.hostNativeBrowser);
  return SETTINGS_SEARCH_ITEMS.filter(
    (entry) =>
      (!hostNativeBrowser || !entry.setting || !VNC_ONLY_SETTINGS.has(entry.setting)) &&
      matchesSettingsSearchQuery(entry, rawQuery),
  );
}
