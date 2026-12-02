import { Search, X } from "lucide-react";
import { type AnimationPlaybackControlsWithThen, animate as animateElement } from "motion";
import {
  type KeyboardEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { isKeyboardModality } from "../../focus-modality";
import { isReducedMotionActive, MOTION_EASE } from "../../motion";
import { primaryModifier } from "../../platform";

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
    setting: "general.lruLimit",
    label: "项目保活",
    keywords: "lru limit project keepalive memory pool",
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
    setting: "general.lockStandardResolution",
    label: "锁定标准显示器分辨率（1920×1080）",
    keywords: "lock standard resolution 1920 1080 display screen 分辨率 锁定 桌面缩放",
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
    keywords: "resources storage memory cpu vz vm disk",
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

/** Command search trigger and dialog for jumping across settings sections and rows. */
export function SettingsSearch({ onSelect }: SettingsSearchProps) {
  const [open, setOpen] = useState(false);
  const [rendered, setRendered] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const scrimRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const skipFocusRestoreRef = useRef(false);
  const animControlsRef = useRef<AnimationPlaybackControlsWithThen[]>([]);
  const exitTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const results = useMemo(
    () => SETTINGS_SEARCH_ENTRIES.filter((entry) => matchesQuery(entry, query)),
    [query],
  );

  const shouldMount = open || rendered;

  const openDialog = useCallback(() => {
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : triggerRef.current;
    skipFocusRestoreRef.current = false;
    setActiveIndex(0);
    setOpen(true);
  }, []);

  const closeDialog = useCallback((restoreFocus = true) => {
    skipFocusRestoreRef.current = !restoreFocus;
    setOpen(false);
  }, []);

  useEffect(() => {
    const onGlobalKeyDown = (event: globalThis.KeyboardEvent) => {
      if (
        primaryModifier(event) &&
        !event.shiftKey &&
        !event.altKey &&
        event.key.toLowerCase() === "k"
      ) {
        event.preventDefault();
        event.stopPropagation();
        if (open) {
          closeDialog(true);
        } else {
          openDialog();
        }
      }
    };
    window.addEventListener("keydown", onGlobalKeyDown, true);
    return () => window.removeEventListener("keydown", onGlobalKeyDown, true);
  }, [open, openDialog, closeDialog]);

  useLayoutEffect(() => {
    clearTimeout(exitTimerRef.current);
    for (const control of animControlsRef.current) control.stop();
    animControlsRef.current = [];

    if (open) {
      setRendered(true);
      if (!isReducedMotionActive("user")) {
        const controls: AnimationPlaybackControlsWithThen[] = [];
        if (scrimRef.current) {
          controls.push(
            animateElement(
              scrimRef.current,
              { opacity: [0, 1] },
              { duration: 0.14, ease: MOTION_EASE },
            ),
          );
        }
        if (dialogRef.current) {
          controls.push(
            animateElement(
              dialogRef.current,
              { opacity: [0, 1], y: [-6, 0], scale: [0.98, 1] },
              { duration: 0.16, ease: MOTION_EASE },
            ),
          );
        }
        animControlsRef.current = controls;
      }
      return undefined;
    }

    if (!rendered) return undefined;
    if (isReducedMotionActive("user") || (!scrimRef.current && !dialogRef.current)) {
      setRendered(false);
      return undefined;
    }

    const controls: AnimationPlaybackControlsWithThen[] = [];
    if (scrimRef.current) {
      controls.push(
        animateElement(scrimRef.current, { opacity: 0 }, { duration: 0.11, ease: MOTION_EASE }),
      );
    }
    if (dialogRef.current) {
      controls.push(
        animateElement(
          dialogRef.current,
          { opacity: 0, y: -4, scale: 0.985 },
          { duration: 0.11, ease: MOTION_EASE },
        ),
      );
    }
    animControlsRef.current = controls;
    exitTimerRef.current = setTimeout(() => setRendered(false), 130);
    Promise.all(controls.map((control) => control.finished))
      .then(() => {
        if (animControlsRef.current === controls) {
          clearTimeout(exitTimerRef.current);
          setRendered(false);
        }
      })
      .catch(() => {});

    return () => {
      clearTimeout(exitTimerRef.current);
      for (const control of controls) control.stop();
    };
  }, [open, rendered]);

  useEffect(() => {
    if (!open) {
      setQuery("");
      setActiveIndex(0);
      if (!skipFocusRestoreRef.current && isKeyboardModality()) {
        const prev = previousFocusRef.current;
        if (prev?.isConnected) {
          prev.focus();
        }
      }
      previousFocusRef.current = null;
      skipFocusRestoreRef.current = false;
      return;
    }
    const id = requestAnimationFrame(() => inputRef.current?.focus());
    const onOutsideMouseDown = (event: MouseEvent) => {
      if (dialogRef.current && !dialogRef.current.contains(event.target as Node)) {
        closeDialog(false);
      }
    };
    const onOpenKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeDialog(true);
      }
    };
    const onCloseModal = () => {
      if ([...document.querySelectorAll('[role="dialog"]')].at(-1) === dialogRef.current) {
        closeDialog(true);
      }
    };
    document.addEventListener("mousedown", onOutsideMouseDown);
    document.addEventListener("cage-close-modal", onCloseModal);
    window.addEventListener("keydown", onOpenKeyDown, true);
    return () => {
      cancelAnimationFrame(id);
      document.removeEventListener("mousedown", onOutsideMouseDown);
      document.removeEventListener("cage-close-modal", onCloseModal);
      window.removeEventListener("keydown", onOpenKeyDown, true);
    };
  }, [open, closeDialog]);

  useEffect(() => {
    if (!open || results.length === 0) return;
    const activeItem = listRef.current?.querySelector<HTMLElement>(
      `[data-settings-search-index="${activeIndex}"]`,
    );
    activeItem?.scrollIntoView?.({ block: "nearest" });
  }, [open, activeIndex, results.length]);

  const pick = (entry: SettingsSearchEntry | undefined) => {
    if (!entry) return;
    closeDialog(false);
    onSelect({ section: entry.section, setting: entry.setting });
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeDialog(true);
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
        ref={triggerRef}
        type="button"
        data-no-press="true"
        data-testid="settings-search-open"
        aria-label="搜索设置"
        className="claude-spring-press flex h-9 w-full items-center justify-between gap-2 rounded-md border border-ds-card-border bg-[var(--claude-bg-elevated)] shadow-xs px-3 text-left text-[13px] text-muted hover:border-[var(--claude-border-strong)] hover:text-strong focus-visible:outline-none focus-visible:border-focus focus-visible:ring-2 focus-visible:ring-focus/30 cursor-[var(--control-cursor,pointer)]"
        onClick={openDialog}
      >
        <span className="flex min-w-0 items-center gap-2">
          <Search size={14} strokeWidth={1.6} className="shrink-0 text-subtle" aria-hidden="true" />
          <span className="truncate">搜索设置</span>
        </span>
        <kbd className="shrink-0 text-[11px] px-1.5 py-0.5 rounded-xs border border-ds-hairline bg-chrome/80 font-mono tabular-nums text-subtle">
          ⌘K
        </kbd>
      </button>

      {shouldMount && (
        <div
          ref={scrimRef}
          aria-hidden={!open || undefined}
          data-macos-no-drag="true"
          className={`macos-titlebar-no-drag overscroll-contain fixed inset-0 z-40 flex items-start justify-center bg-scrim backdrop-blur-[3px] pt-[14vh] px-4 ${
            open ? "" : "pointer-events-none"
          }`.trim()}
        >
          <section
            ref={dialogRef}
            role="dialog"
            aria-modal="true"
            aria-label="搜索设置"
            data-testid={open ? "settings-search-dialog" : undefined}
            className="w-full max-w-[540px] rounded-xl border border-[var(--claude-border-strong)] bg-[var(--claude-bg-elevated)] shadow-modal overflow-hidden"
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
                data-testid={open ? "settings-search-input" : undefined}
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
                  data-testid={open ? "settings-search-clear" : undefined}
                  className="inline-flex size-6 items-center justify-center rounded-xs border-0 bg-transparent text-muted hover:bg-hover hover:text-strong"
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
              ref={listRef}
              role="listbox"
              aria-label="搜索结果"
              className="max-h-[52vh] overflow-y-auto overflow-x-hidden p-2 flex flex-col gap-0.5"
            >
              {results.length === 0 ? (
                <p
                  role="status"
                  data-testid={open ? "settings-search-empty" : undefined}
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
                      key={key}
                      type="button"
                      data-no-press="true"
                      role="option"
                      aria-selected={active}
                      data-settings-search-index={index}
                      data-settings-search-result={entry.setting ?? entry.section}
                      className={`w-full flex items-center justify-between gap-3 rounded-md px-3 py-2.5 text-left border-0 cursor-[var(--control-cursor,pointer)] transition-colors duration-[60ms] ${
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
