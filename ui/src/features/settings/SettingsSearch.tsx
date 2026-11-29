import { Search, X } from "lucide-react";
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import { shortcut } from "../../platform";

export interface SettingsSearchEntry {
  section: string;
  sectionLabel: string;
  setting?: string;
  label: string;
  keywords: string;
}

export interface SettingsSearchSelection {
  section: string;
  setting?: string;
}

const SETTINGS_SEARCH_ENTRIES: readonly SettingsSearchEntry[] = [
  {
    section: "general",
    sectionLabel: "偏好设置",
    label: "通用",
    keywords: "general claude ide mode terminal keyboard shortcuts",
  },
  {
    section: "general",
    sectionLabel: "通用",
    setting: "general.workspaceMode",
    label: "默认模式",
    keywords: "workspace mode claude classic 默认工作区",
  },
  {
    section: "general",
    sectionLabel: "通用",
    setting: "general.lruLimit",
    label: "项目保活",
    keywords: "lru limit project keepalive memory pool",
  },
  {
    section: "general",
    sectionLabel: "通用",
    setting: "general.claudeCommand",
    label: "启动命令",
    keywords: "claude command terminal startup",
  },
  {
    section: "general",
    sectionLabel: "通用",
    setting: "general.keyboard",
    label: "键盘映射",
    keywords: "keyboard mapping mac native keymap",
  },
  {
    section: "general",
    sectionLabel: "通用",
    setting: "general.clockFormat",
    label: "时间格式",
    keywords: "clock format 12 24 hour time",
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
    setting: "general.shortcuts",
    label: "快捷键",
    keywords: "shortcuts hotkeys keybindings",
  },
  {
    section: "appearance",
    sectionLabel: "偏好设置",
    label: "外观",
    keywords: "appearance theme dark light font translucent",
  },
  {
    section: "appearance",
    sectionLabel: "外观",
    setting: "appearance.mode",
    label: "外观模式",
    keywords: "appearance mode light dark system theme",
  },
  {
    section: "appearance",
    sectionLabel: "外观",
    setting: "appearance.lightTheme",
    label: "浅色主题",
    keywords: "light theme preset palette",
  },
  {
    section: "appearance",
    sectionLabel: "外观",
    setting: "appearance.darkTheme",
    label: "深色主题",
    keywords: "dark theme preset palette",
  },
  {
    section: "appearance",
    sectionLabel: "外观",
    setting: "appearance.translucent",
    label: "窗口半透明",
    keywords: "translucent window vibrancy blur opaque",
  },
  {
    section: "appearance",
    sectionLabel: "外观",
    setting: "appearance.uiFontSize",
    label: "界面字号",
    keywords: "ui font size px typography",
  },
  {
    section: "appearance",
    sectionLabel: "外观",
    setting: "appearance.codeFontSize",
    label: "代码字号",
    keywords: "code terminal font size monospace px",
  },
  {
    section: "appearance",
    sectionLabel: "外观",
    setting: "appearance.pointerCursors",
    label: "指针光标",
    keywords: "pointer cursor hover",
  },
  {
    section: "appearance",
    sectionLabel: "外观",
    setting: "appearance.fontSmoothing",
    label: "字体平滑",
    keywords: "font smoothing antialias",
  },
  {
    section: "appearance",
    sectionLabel: "外观",
    setting: "appearance.reducedMotion",
    label: "减少动效",
    keywords: "reduced motion animation",
  },
  {
    section: "appearance",
    sectionLabel: "外观",
    setting: "appearance.customThemes",
    label: "自定义配色",
    keywords: "custom theme color library import export",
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
    keywords: "auto timezone probe detect",
  },
  {
    section: "region",
    sectionLabel: "语言与时区",
    setting: "region.timezone",
    label: "系统时区",
    keywords: "timezone utc tz",
  },
  {
    section: "region",
    sectionLabel: "语言与时区",
    setting: "region.locale",
    label: "系统语言",
    keywords: "locale system language utf8",
  },
  {
    section: "region",
    sectionLabel: "语言与时区",
    setting: "region.browserLanguage",
    label: "网页语言",
    keywords: "browser language accept-language",
  },
  {
    section: "claude-accounts",
    sectionLabel: "隔离环境",
    label: "Claude 账号",
    keywords: "claude accounts quota login profile multi account 账号 配额 调度 登录",
  },
  {
    section: "network",
    sectionLabel: "隔离环境",
    label: "网络与代理",
    keywords: "network proxy dns exit ip vpn 安全",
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
    keywords: "dns doh encrypted url",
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
    label: "拦截机房 / VPN",
    keywords: "block hosting asn vpn safety",
  },
  {
    section: "resources",
    sectionLabel: "隔离环境",
    label: "资源与存储",
    keywords: "resources storage memory cpu lima disk",
  },
  {
    section: "resources",
    sectionLabel: "资源与存储",
    setting: "resources.memory",
    label: "内存上限",
    keywords: "memory ram gib vm limit",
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
    section: "maintenance",
    sectionLabel: "隔离环境",
    label: "维护与诊断",
    keywords: "maintenance versions cache diagnostics logs 组件 清理 工具链 维护",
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
    keywords: "diagnostics logs export zip 本机日志",
  },
  {
    section: "archived-sessions",
    sectionLabel: "隔离环境",
    label: "归档会话",
    keywords: "archived sessions restore delete history",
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
    keywords: "update check release version",
  },
];

function matchesQuery(entry: SettingsSearchEntry, rawQuery: string): boolean {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return true;
  const hay = `${entry.label} ${entry.sectionLabel} ${entry.keywords}`.toLowerCase();
  return q.split(/\s+/).every((part) => hay.includes(part));
}

export interface SettingsSearchProps {
  onSelect: (result: SettingsSearchSelection) => void;
}

/** ZCode-style command search trigger and dialog for jumping across settings sections and rows. */
export function SettingsSearch({ onSelect }: SettingsSearchProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLElement>(null);

  const results = useMemo(
    () => SETTINGS_SEARCH_ENTRIES.filter((entry) => matchesQuery(entry, query)),
    [query],
  );

  useEffect(() => {
    const onGlobalKeyDown = (event: globalThis.KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "k") {
        event.preventDefault();
        event.stopPropagation();
        setActiveIndex(0);
        setOpen((prev) => !prev);
      }
    };
    window.addEventListener("keydown", onGlobalKeyDown, true);
    return () => window.removeEventListener("keydown", onGlobalKeyDown, true);
  }, []);

  useEffect(() => {
    if (!open) {
      setQuery("");
      setActiveIndex(0);
      return;
    }
    const id = requestAnimationFrame(() => inputRef.current?.focus());
    const onOutsideMouseDown = (event: MouseEvent) => {
      if (dialogRef.current && !dialogRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onOpenKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onOutsideMouseDown);
    window.addEventListener("keydown", onOpenKeyDown, true);
    return () => {
      cancelAnimationFrame(id);
      document.removeEventListener("mousedown", onOutsideMouseDown);
      window.removeEventListener("keydown", onOpenKeyDown, true);
    };
  }, [open]);

  const pick = (entry: SettingsSearchEntry | undefined) => {
    if (!entry) return;
    setOpen(false);
    onSelect({ section: entry.section, setting: entry.setting });
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((prev) => (results.length ? (prev + 1) % results.length : 0));
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((prev) => (results.length ? (prev - 1 + results.length) % results.length : 0));
      return;
    }
    if (event.key === "Home" && results.length) {
      event.preventDefault();
      setActiveIndex(0);
      return;
    }
    if (event.key === "End" && results.length) {
      event.preventDefault();
      setActiveIndex(results.length - 1);
      return;
    }
    if (event.key === "Enter" && results[activeIndex]) {
      event.preventDefault();
      pick(results[activeIndex]);
    }
  };

  return (
    <>
      <button
        type="button"
        data-testid="settings-search-open"
        aria-label="搜索设置"
        className="claude-spring-press flex h-9 w-full items-center justify-between gap-2 rounded-[10px] border border-ds-card-border bg-[var(--claude-bg-elevated)] shadow-xs px-3 text-left text-[13px] text-muted hover:border-[var(--claude-border-strong)] hover:text-strong focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-1 cursor-[var(--control-cursor,pointer)]"
        onClick={() => setOpen(true)}
      >
        <span className="flex min-w-0 items-center gap-2">
          <Search size={14} strokeWidth={1.6} className="shrink-0 text-subtle" aria-hidden="true" />
          <span className="truncate">搜索设置</span>
        </span>
        <kbd className="shrink-0 text-[11px] px-1.5 py-0.5 rounded-[5px] border border-ds-hairline bg-chrome/80 font-mono tabular-nums text-subtle">
          {shortcut("⌘K")}
        </kbd>
      </button>

      {open && (
        <div className="fixed inset-0 z-40 flex items-start justify-center bg-scrim backdrop-blur-[3px] pt-[14vh] px-4">
          <section
            ref={dialogRef}
            role="dialog"
            aria-modal="true"
            aria-label="搜索设置"
            data-testid="settings-search-dialog"
            className="w-full max-w-[540px] rounded-[16px] border border-[var(--claude-border-strong)] bg-[var(--claude-bg-elevated)] shadow-modal overflow-hidden"
          >
            <div className="relative flex items-center border-b border-ds-hairline px-4 h-12">
              <Search
                size={15}
                strokeWidth={1.5}
                className="shrink-0 text-muted mr-3"
                aria-hidden="true"
              />
              <input
                ref={inputRef}
                type="search"
                value={query}
                aria-label="搜索设置"
                placeholder="搜索任意设置项或分类…"
                data-testid="settings-search-input"
                className="flex-1 min-w-0 h-full border-0 bg-transparent text-sm text-strong outline-none placeholder:text-subtle [&::-webkit-search-cancel-button]:appearance-none"
                onChange={(event) => {
                  setQuery(event.target.value);
                  setActiveIndex(0);
                }}
                onKeyDown={handleKeyDown}
              />
              {query && (
                <button
                  type="button"
                  aria-label="清空搜索"
                  data-testid="settings-search-clear"
                  className="inline-flex size-6 items-center justify-center rounded-sm border-0 bg-transparent text-muted hover:bg-hover hover:text-strong"
                  onClick={() => {
                    setQuery("");
                    setActiveIndex(0);
                    inputRef.current?.focus();
                  }}
                >
                  <X size={13} strokeWidth={1.65} aria-hidden="true" />
                </button>
              )}
            </div>

            <div
              role="listbox"
              aria-label="搜索结果"
              className="max-h-[52vh] overflow-y-auto overflow-x-hidden p-2 flex flex-col gap-0.5"
            >
              {results.length === 0 ? (
                <p
                  role="status"
                  data-testid="settings-search-empty"
                  className="py-10 text-center text-xs text-muted m-0"
                >
                  未找到相关设置
                </p>
              ) : (
                results.map((entry, index) => {
                  const active = index === activeIndex;
                  const key = entry.setting ?? `section:${entry.section}`;
                  return (
                    <button
                      key={`${results.length}:${key}`}
                      type="button"
                      role="option"
                      aria-selected={active}
                      data-settings-search-result={entry.setting ?? entry.section}
                      className={`w-full flex items-center justify-between gap-3 rounded-[9px] px-3 py-2.5 text-left border-0 cursor-[var(--control-cursor,pointer)] transition-colors duration-[60ms] ${
                        active
                          ? "bg-selected/85 text-strong"
                          : "bg-transparent text-ink hover:bg-hover/70"
                      }`}
                      onMouseEnter={() => setActiveIndex(index)}
                      onClick={() => pick(entry)}
                    >
                      <span className="min-w-0 truncate text-[13.5px] font-medium">
                        {entry.label}
                      </span>
                      <span className="shrink-0 text-xs text-muted">
                        {entry.setting ? entry.sectionLabel : "设置分类"}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          </section>
        </div>
      )}
    </>
  );
}
