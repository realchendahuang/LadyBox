import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Check,
  ExternalLink,
  Globe2,
  Info,
  LayoutPanelLeft,
  type LucideIcon,
  Puzzle,
  Search,
  ShieldCheck,
} from "lucide-react";
import { type FormEvent, useEffect, useLayoutEffect, useRef, useState } from "react";
import { api } from "./api";
import { queryKeys } from "./api/query-client";
import { BrowserCookies } from "./browser-cookies";
import { BrowserExtensions } from "./browser-extensions";
import { TONE_ICON_STROKE, ToneProgressiveBlur } from "./components/tone";
import { SettingsGroup, SettingsRow } from "./features/settings/SettingsPrimitives";
import { InlineSelect } from "./inline-select";
import { AnimatedPill, animatePopover, LayoutGroup } from "./motion";
import { INPUT_BASE, isImeComposing } from "./panel-helpers";
import { BTN_QUIET, BTN_SM_PRIMARY, ERROR_BANNER } from "./panel-ui";
import { type BrowserTabLayout, useWorkspaceStore, type WorkspaceTab } from "./stores";

interface BrowserSettingsSectionMeta {
  id: string;
  title: string;
  icon: LucideIcon;
  search: string;
}

const sections: BrowserSettingsSectionMeta[] = [
  { id: "general", title: "新标签页", icon: Globe2, search: "启动 新标签页 主页 默认 地址 网址" },
  {
    id: "appearance",
    title: "外观",
    icon: LayoutPanelLeft,
    search: "外观 标签栏 布局 横排 竖排",
  },
  {
    id: "privacy",
    title: "隐私与网站数据",
    icon: ShieldCheck,
    search: "隐私 cookie 网站数据 权限 清除 浏览记录",
  },
  { id: "extensions", title: "扩展", icon: Puzzle, search: "扩展 插件 管理 安装 导入 edge chrome" },
  { id: "about", title: "关于浏览器", icon: Info, search: "关于 浏览器 chromium 版本" },
];

interface BrowserPreferencesResponse {
  browser_home_url: string;
  [key: string]: unknown;
}

interface BrowserInfoResponse {
  product?: string;
  error?: boolean;
}

export interface BrowserSettingsPageProps {
  tab: WorkspaceTab;
  tabs: WorkspaceTab[];
  currentHome?: string;
  layout: BrowserTabLayout;
  onLayoutChange: (value: BrowserTabLayout) => void;
  onSaved: (next: BrowserPreferencesResponse) => void;
  onInternal: (mode: string, id?: string) => Promise<unknown> | unknown;
  onOpenPage: (page: { url?: string; kind?: string; id?: string }) => Promise<unknown> | unknown;
  onConfirm: (options: { title: string; body: string; confirm: string }) => Promise<boolean>;
  onSectionChange?: (id: string) => void;
}

/**
 * Standalone browser settings view aligned with LadyBox Tone UI SettingsPrimitives.
 * Primary desktop entry now lives inside the unified SettingsPanel ("browser" section).
 */
export function BrowserSettingsPage({
  tab,
  tabs,
  currentHome,
  layout,
  onLayoutChange,
  onSaved,
  onInternal,
  onOpenPage,
  onConfirm,
  onSectionChange,
}: BrowserSettingsPageProps) {
  const queryClient = useQueryClient();
  const browserCapabilities = useWorkspaceStore((state) => state.browser.capabilities);
  const supportsInternalPages = browserCapabilities?.internalPages !== false;
  const tabUrl = tab.url || "";
  const [section, setSection] = useState(tabUrl.split("#")[1] || "general");
  const [query, setQuery] = useState("");
  const [home, setHome] = useState(currentHome || "https://www.bing.com/");
  const [savedHome, setSavedHome] = useState(currentHome || "https://www.bing.com/");
  const [saved, setSaved] = useState(false);
  const [cookieSession, setCookieSession] = useState<"normal" | "private">("normal");

  const { data: info } = useQuery<BrowserInfoResponse>({
    queryKey: [...queryKeys.browser.all(), "info"],
    queryFn: async () => {
      try {
        return await api<BrowserInfoResponse>("/browser/info", {});
      } catch {
        return { error: true };
      }
    },
    retry: false,
  });

  const prefsKey = [...queryKeys.browser.all(), "preferences"] as const;
  const {
    data: preferences,
    isPending: loading,
    error: prefsError,
  } = useQuery({
    queryKey: prefsKey,
    queryFn: () => api<BrowserPreferencesResponse>("/browser/preferences"),
    retry: false,
  });

  useEffect(() => {
    if (preferences?.browser_home_url) {
      setHome(preferences.browser_home_url);
      setSavedHome(preferences.browser_home_url);
    }
  }, [preferences]);

  useEffect(() => {
    const next = tabUrl.split("#")[1];
    if (next && sections.some((item) => item.id === next)) {
      setSection(next);
      setQuery("");
    }
  }, [tabUrl]);

  const changeSection = (id: string) => {
    setSection(id);
    setQuery("");
    onSectionChange?.(id);
  };

  const saveMutation = useMutation({
    mutationFn: (browser_home_url: string) =>
      api<BrowserPreferencesResponse>("/browser/preferences", { browser_home_url }),
    onMutate: () => {
      setSaved(false);
    },
    onSuccess: (result) => {
      queryClient.setQueryData(prefsKey, result);
      setHome(result.browser_home_url);
      setSavedHome(result.browser_home_url);
      setSaved(true);
      onSaved(result);
    },
  });

  const save = (event: FormEvent) => {
    event.preventDefault();
    saveMutation.mutate(home);
  };

  const saving = saveMutation.isPending;
  const error =
    (saveMutation.error instanceof Error ? saveMutation.error.message : "") ||
    (prefsError instanceof Error ? prefsError.message : "");

  const hasPrivateSession = tabs.some((item) => item.incognito && !item.login);
  const visible = query.trim()
    ? sections.filter((item) =>
        `${item.title} ${item.search}`.toLowerCase().includes(query.trim().toLowerCase()),
      )
    : sections.filter((item) => item.id === section);
  const contentRef = useRef<HTMLDivElement>(null);
  const viewKey = query.trim() ? `__search__:${query.trim().toLowerCase()}` : section;

  useLayoutEffect(() => {
    void viewKey;
    const node = contentRef.current?.querySelector<HTMLElement>(
      ".browser-settings-section, .browser-settings-no-results",
    );
    if (node) animatePopover(node, { y: 4, scale: 1, duration: 0.16 });
  }, [viewKey]);

  return (
    <section
      className="browser-settings-page bg-[var(--tone-bg)] tn-prose-cjk @container/browser absolute inset-0 flex text-[var(--tone-ink)] text-base overflow-hidden"
      aria-label="浏览器设置"
    >
      <aside className="w-[228px] flex-none flex flex-col px-3 py-4 gap-3 select-none overflow-y-auto tone-scrollbar @max-[720px]/browser:hidden">
        <div className="px-2">
          <h1 className="m-0 text-[19px] leading-[1.3] font-semibold tracking-[-0.025em] text-[var(--tone-ink)]">
            浏览器设置
          </h1>
        </div>

        <label className="browser-settings-search border border-[var(--tone-border-control)] bg-[var(--tone-bg-input)] flex items-center gap-2 h-8 rounded-md px-2.5 text-[var(--tone-ink-muted)] transition-[border-color,box-shadow] duration-[var(--tone-dur-micro)] hover:!border-[var(--tone-border-hover)] focus-within:!border-[var(--tone-accent)] focus-within:shadow-[var(--tone-shadow-focus)]">
          <Search size={13.5} strokeWidth={TONE_ICON_STROKE} />
          <input
            className="w-full min-w-0 border-0 bg-transparent p-0 text-[var(--tone-ink)] text-xs outline-none placeholder:text-[var(--tone-ink-faint)]"
            aria-label="搜索浏览器设置"
            placeholder="搜索设置"
            value={query}
            onKeyDown={(event) => {
              if (event.key === "Enter" && isImeComposing(event)) {
                event.preventDefault();
              }
            }}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>

        <LayoutGroup id="browser-settings-nav">
          <nav className="browser-settings-nav grid gap-0.5" aria-label="浏览器设置分类">
            {sections.map(({ id, title, icon: Icon }) => {
              const selected = !query && section === id;
              return (
                <button
                  type="button"
                  key={id}
                  className={`relative z-0 flex items-center justify-start gap-2.5 h-8 px-2.5 border-0 rounded-md text-left text-[13px] transition-colors duration-[var(--tone-dur-instant)] cursor-[var(--control-cursor,pointer)] ${
                    selected
                      ? "text-[var(--tone-ink)] font-medium"
                      : "bg-transparent text-[var(--tone-ink-muted)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                  }`}
                  aria-label={title}
                  aria-description={
                    id === "general" && home !== savedHome ? "有未保存的更改" : undefined
                  }
                  aria-current={selected ? "page" : undefined}
                  onClick={() => changeSection(id)}
                >
                  {selected && (
                    <AnimatedPill
                      layoutId="browser-settings-pill"
                      className="motion-pill--elevated browser-settings-pill"
                    />
                  )}
                  <Icon
                    size={14.5}
                    strokeWidth={TONE_ICON_STROKE}
                    className="relative z-10 shrink-0"
                  />
                  <span className="relative z-10 truncate">{title}</span>
                  {id === "general" && home !== savedHome && (
                    <span
                      className="settings-unsaved-dot relative z-10 w-1.5 h-1.5 rounded-full bg-[var(--tone-accent)] ml-auto"
                      title="有未保存的更改"
                    />
                  )}
                </button>
              );
            })}
          </nav>
        </LayoutGroup>
      </aside>

      <div className="flex-1 min-w-0 min-h-0 flex flex-col p-2 pl-0 @max-[720px]/browser:p-2">
        <div className="tone-card dh-card border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] rounded-[var(--tone-radius-2xl,16px)] relative flex-1 min-h-0 flex flex-col overflow-hidden">
          <div className="browser-settings-compact-nav hidden @max-[720px]/browser:flex items-center gap-2 px-4 py-2.5 border-b border-[var(--tone-border)]">
            <InlineSelect
              aria-label="浏览器设置分类"
              value={section}
              onValueChange={changeSection}
              className="flex-1"
            >
              {sections.map((item) => (
                <option value={item.id} key={item.id}>
                  {item.title}
                </option>
              ))}
            </InlineSelect>
          </div>

          <div
            className="browser-settings-content flex-1 min-h-0 overflow-y-auto tone-scrollbar px-8 py-6 max-[640px]:px-4"
            ref={contentRef}
          >
            <div className="mx-auto w-full max-w-[760px] space-y-6">
              {visible.length === 0 && (
                <div className="browser-settings-no-results flex flex-col items-center justify-center py-12 text-center text-[var(--tone-ink-muted)] gap-2">
                  <Search size={18} strokeWidth={TONE_ICON_STROKE} />
                  <h2 className="text-base font-semibold tracking-[-0.015em] text-[var(--tone-ink)] m-0">
                    没有找到相关设置
                  </h2>
                </div>
              )}

              {visible.map((item) => (
                <section
                  key={item.id}
                  className="browser-settings-section min-w-0 space-y-4"
                  aria-label={item.title}
                >
                  <h2 className="m-0 text-[20px] font-semibold tracking-[-0.02em] text-[var(--tone-ink)] pb-3 border-b border-[var(--tone-border)]">
                    {item.title}
                  </h2>

                  {item.id === "general" && (
                    <SettingsGroup>
                      <SettingsRow
                        label="新标签页地址"
                        htmlFor="standalone-home-url"
                        responsiveStack
                      >
                        <form
                          className="browser-setting-form flex flex-col items-start @[640px]:items-end gap-2 w-full @[640px]:w-[360px]"
                          onKeyDown={(event) => {
                            if (event.key === "Enter" && isImeComposing(event)) {
                              event.preventDefault();
                            }
                          }}
                          onSubmit={save}
                        >
                          <div className="flex items-center gap-2 w-full">
                            <input
                              id="standalone-home-url"
                              type="url"
                              className={`${INPUT_BASE} flex-1 min-w-0 h-8 px-3 text-xs font-mono`}
                              aria-label="新标签页地址"
                              required
                              maxLength={8192}
                              value={home}
                              disabled={saving || loading}
                              spellCheck={false}
                              autoComplete="off"
                              onChange={(event) => {
                                setHome(event.target.value);
                                setSaved(false);
                              }}
                            />
                            <button
                              type="submit"
                              className={`${BTN_SM_PRIMARY} h-8 px-3 shrink-0`}
                              disabled={saving || loading || home === savedHome}
                            >
                              {saving ? "正在保存…" : "保存地址"}
                            </button>
                          </div>
                          {saved && (
                            <span
                              role="status"
                              className="inline-flex items-center gap-1 text-xs text-[var(--tone-success-ink)]"
                            >
                              <Check size={12} strokeWidth={TONE_ICON_STROKE} />
                              <span>已保存</span>
                            </span>
                          )}
                          {error && (
                            <div className={`${ERROR_BANNER} mt-0 w-full`} role="alert">
                              {error}
                            </div>
                          )}
                        </form>
                      </SettingsRow>
                    </SettingsGroup>
                  )}

                  {item.id === "appearance" && (
                    <SettingsGroup>
                      <SettingsRow label="标签栏布局">
                        <InlineSelect
                          className="min-w-[152px]"
                          aria-label="标签栏布局"
                          value={layout}
                          onValueChange={(value) => onLayoutChange(value as BrowserTabLayout)}
                        >
                          <option value="horizontal">横排（顶部）</option>
                          <option value="vertical">竖排（左侧）</option>
                        </InlineSelect>
                      </SettingsRow>
                    </SettingsGroup>
                  )}

                  {item.id === "privacy" && (
                    <SettingsGroup>
                      <BrowserCookies
                        embedded
                        sessionMode={cookieSession}
                        hasPrivateSession={hasPrivateSession}
                        onSessionModeChange={setCookieSession}
                      />
                      {supportsInternalPages && (
                        <SettingsRow label="高级隐私管理">
                          <div className="browser-settings-links flex items-center flex-wrap gap-2">
                            <button
                              type="button"
                              className={BTN_QUIET}
                              onClick={() => void onInternal("permissions")}
                            >
                              <ExternalLink size={13} strokeWidth={TONE_ICON_STROKE} />
                              网站权限
                            </button>
                            <button
                              type="button"
                              className={BTN_QUIET}
                              onClick={() => void onInternal("clear")}
                            >
                              <ExternalLink size={13} strokeWidth={TONE_ICON_STROKE} />
                              清除普通会话浏览数据
                            </button>
                          </div>
                        </SettingsRow>
                      )}
                    </SettingsGroup>
                  )}

                  {item.id === "extensions" && (
                    <SettingsGroup>
                      <BrowserExtensions
                        embedded
                        onInternal={onInternal}
                        onOpenPage={onOpenPage}
                        onConfirm={onConfirm}
                      />
                    </SettingsGroup>
                  )}

                  {item.id === "about" && (
                    <SettingsGroup>
                      <SettingsRow label="浏览器引擎">
                        <span className="text-xs font-mono tone-tabular tabular-nums text-[var(--tone-ink-muted)]">
                          {info?.product || (info?.error ? "版本信息不可用" : "正在读取版本…")}
                        </span>
                      </SettingsRow>
                    </SettingsGroup>
                  )}
                </section>
              ))}
            </div>
            <ToneProgressiveBlur edge="bottom" height={20} intensity="subtle" sticky />
          </div>
        </div>
      </div>
    </section>
  );
}
