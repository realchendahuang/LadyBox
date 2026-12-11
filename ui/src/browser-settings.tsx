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
import {
  TONE_ICON_STROKE,
  ToneAlert,
  ToneBadge,
  ToneButton,
  ToneEmptyState,
  ToneInput,
  ToneProgressiveBlur,
} from "./components/tone";
import { SettingsGroup, SettingsRow } from "./features/settings/SettingsPrimitives";
import { InlineSelect } from "./inline-select";
import { AnimatedPill, animatePopover, LayoutGroup } from "./motion";
import { isImeComposing } from "./panel-helpers";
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
      className="browser-settings-page tn-prose-cjk @container/browser absolute inset-0 flex overflow-hidden bg-[var(--tone-bg)] text-base text-[var(--tone-ink)]"
      aria-label="浏览器设置"
    >
      <aside className="tone-scrollbar flex w-[228px] flex-none flex-col gap-3 overflow-y-auto px-3 py-4 select-none @max-[720px]/browser:hidden">
        <div className="px-2">
          <h1 className="m-0 text-[19px] leading-[1.3] font-semibold tracking-[-0.025em] text-[var(--tone-ink)]">
            浏览器设置
          </h1>
        </div>

        <ToneInput
          size="sm"
          leadingIcon={<Search size={13.5} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />}
          clearable
          onClear={() => setQuery("")}
          aria-label="搜索浏览器设置"
          placeholder="搜索设置"
          value={query}
          onKeyDown={(event) => {
            if (event.key === "Enter" && isImeComposing(event)) {
              event.preventDefault();
            }
          }}
          onChange={(event) => setQuery(event.target.value)}
          wrapperClassName="browser-settings-search"
          className="h-8 text-xs"
        />

        <LayoutGroup id="browser-settings-nav">
          <nav className="browser-settings-nav grid gap-0.5" aria-label="浏览器设置分类">
            {sections.map(({ id, title, icon: Icon }) => {
              const selected = !query && section === id;
              return (
                <button
                  type="button"
                  key={id}
                  className={`tone-focus relative z-0 flex h-8 cursor-[var(--control-cursor,pointer)] items-center justify-start gap-2.5 rounded-md border-0 px-2.5 text-left text-[13px] transition-colors duration-[var(--tone-dur-instant)] ${
                    selected
                      ? "font-medium text-[var(--tone-ink)]"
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
                      className="settings-unsaved-dot relative z-10 ml-auto h-1.5 w-1.5 rounded-full bg-[var(--tone-accent)]"
                      title="有未保存的更改"
                    />
                  )}
                </button>
              );
            })}
          </nav>
        </LayoutGroup>
      </aside>

      <div className="flex min-h-0 min-w-0 flex-1 flex-col border-l border-[var(--tone-border-subtle)] bg-[var(--tone-bg)] @max-[720px]/browser:border-l-0">
        <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="browser-settings-compact-nav hidden items-center gap-2 border-b border-[var(--tone-border-subtle)] px-4 py-2.5 @max-[720px]/browser:flex">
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
            className="browser-settings-content tone-scrollbar min-h-0 flex-1 overflow-y-auto px-8 py-6 max-[640px]:px-4"
            ref={contentRef}
          >
            <div className="mx-auto w-full max-w-[760px] space-y-6">
              {visible.length === 0 && (
                <ToneEmptyState
                  illustration="search"
                  title="没有找到相关设置"
                  className="browser-settings-no-results bg-transparent py-12"
                />
              )}

              {visible.map((item) => (
                <section
                  key={item.id}
                  className="browser-settings-section min-w-0 space-y-4"
                  aria-label={item.title}
                >
                  <h2 className="m-0 border-b border-[var(--tone-border-subtle)] pb-3 text-[20px] font-semibold tracking-[-0.02em] text-[var(--tone-ink)]">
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
                          className="browser-setting-form flex w-full flex-col items-start gap-2 @[640px]:w-[360px] @[640px]:items-end"
                          onKeyDown={(event) => {
                            if (event.key === "Enter" && isImeComposing(event)) {
                              event.preventDefault();
                            }
                          }}
                          onSubmit={save}
                        >
                          <div className="flex w-full items-center gap-2">
                            <ToneInput
                              id="standalone-home-url"
                              type="url"
                              size="sm"
                              wrapperClassName="min-w-0 flex-1"
                              className="h-8 font-mono text-xs"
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
                            <ToneButton
                              type="submit"
                              variant="primary"
                              size="sm"
                              className="h-8 shrink-0 px-3"
                              disabled={saving || loading || home === savedHome}
                            >
                              {saving ? "正在保存…" : "保存地址"}
                            </ToneButton>
                          </div>
                          {saved && (
                            <ToneBadge
                              tone="success"
                              variant="plain"
                              role="status"
                              className="gap-1 text-xs text-[var(--tone-success-ink)]"
                            >
                              <Check size={12} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                              <span>已保存</span>
                            </ToneBadge>
                          )}
                          {error && (
                            <ToneAlert tone="danger" className="w-full text-xs">
                              {error}
                            </ToneAlert>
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
                          <div className="browser-settings-links flex flex-wrap items-center gap-1">
                            <ToneButton
                              variant="ghost"
                              size="xs"
                              className="text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
                              onClick={() => void onInternal("permissions")}
                            >
                              <ExternalLink size={13} strokeWidth={TONE_ICON_STROKE} />
                              网站权限
                            </ToneButton>
                            <ToneButton
                              variant="ghost"
                              size="xs"
                              className="text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
                              onClick={() => void onInternal("clear")}
                            >
                              <ExternalLink size={13} strokeWidth={TONE_ICON_STROKE} />
                              清除普通会话浏览数据
                            </ToneButton>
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
                        <span className="tone-tabular font-mono text-xs text-[var(--tone-ink-muted)] tabular-nums">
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
