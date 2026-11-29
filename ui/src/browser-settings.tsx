import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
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
import { InlineSelect } from "./inline-select";
import { AnimatedPill, animatePopover, LayoutGroup } from "./motion";
import { INPUT_LG } from "./panel-ui";
import type { BrowserTabLayout, WorkspaceTab } from "./stores";

interface BrowserSettingsSection {
  id: string;
  title: string;
  icon: LucideIcon;
  search: string;
}

const sections: BrowserSettingsSection[] = [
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

const SETTING_ACTION_BTN =
  "inline-flex items-center justify-center gap-1.5 px-3.5 py-[5px] min-h-control-md text-sm font-[450] border border-ds-card-border rounded-pill bg-paper text-ink whitespace-nowrap cursor-[var(--control-cursor,default)] hover:enabled:bg-hover hover:enabled:border-line disabled:opacity-45 disabled:cursor-default focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-1";

const SETTING_PRIMARY_BTN =
  "primary inline-flex items-center justify-center gap-1.5 px-3.5 py-[5px] min-h-control-md text-sm font-medium border border-button rounded-pill bg-button text-button-ink whitespace-nowrap cursor-[var(--control-cursor,default)] hover:enabled:bg-[color-mix(in_srgb,var(--button)_86%,var(--button-ink))] hover:enabled:border-transparent disabled:opacity-100 disabled:bg-[color-mix(in_srgb,var(--button)_14%,var(--chrome))] disabled:border-[color-mix(in_srgb,var(--button)_22%,var(--line))] disabled:text-[color-mix(in_srgb,var(--ink)_70%,var(--paper))] disabled:cursor-default focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-1";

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
  const tabUrl = tab.url || "";
  const [section, setSection] = useState(tabUrl.split("#")[1] || "general");
  const [query, setQuery] = useState("");
  const [home, setHome] = useState(currentHome || "https://www.bing.com/");
  const [savedHome, setSavedHome] = useState(currentHome || "https://www.bing.com/");
  const [saved, setSaved] = useState(false);
  const [cookieSession, setCookieSession] = useState("normal");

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

  const privateTab = tabs.find((item) => item.incognito && !item.login);
  const cookieTab = cookieSession === "private" && privateTab ? privateTab : tab;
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
      className="browser-settings-page tn-prose-cjk @container/browser absolute inset-0 flex flex-col overflow-auto bg-paper text-strong text-base"
      aria-label="浏览器设置"
    >
      <header className="browser-settings-top flex flex-none items-center justify-between flex-wrap gap-2.5 px-5 py-2.5 min-h-12 border-b border-ds-hairline max-[1000px]:px-3.5 max-[1000px]:py-2 @max-[760px]/browser:px-3.5 @max-[760px]/browser:py-2 @max-[450px]/browser:gap-2">
        <h1 className="font-serif text-[18px] font-medium tracking-[-0.01em] m-0">浏览器设置</h1>
        <label className="browser-settings-search flex items-center gap-2 w-[min(260px,100%)] h-control-md border border-[var(--claude-border-strong)] rounded-pill px-3 text-muted bg-input focus-within:border-focus @max-[760px]/browser:min-w-0">
          <Search size={14} strokeWidth={1.65} />
          <input
            className="w-full min-w-0 border-0 bg-transparent p-0 text-strong text-sm outline-none focus-visible:outline-none"
            aria-label="搜索浏览器设置"
            placeholder="搜索设置"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
      </header>
      <div className="browser-settings-layout flex items-start min-h-0 flex-1 @max-[760px]/browser:block">
        <LayoutGroup id="browser-settings-nav">
          <nav
            className="browser-settings-nav w-[184px] flex-none grid gap-0.5 px-2.5 py-3 sticky top-0 max-[1000px]:w-[148px] max-[1000px]:px-1.5 max-[1000px]:py-2 @max-[760px]/browser:w-full @max-[760px]/browser:flex @max-[760px]/browser:flex-wrap @max-[760px]/browser:gap-1 @max-[760px]/browser:px-3.5 @max-[760px]/browser:py-2 @max-[760px]/browser:static @max-[760px]/browser:border-b @max-[760px]/browser:border-line @max-[450px]/browser:hidden"
            aria-label="浏览器设置分类"
          >
            {sections.map(({ id, title, icon: Icon }) => (
              <button
                type="button"
                key={id}
                className="relative isolate flex items-center justify-start gap-2 min-h-[30px] px-2.5 py-1.5 border-0 bg-transparent text-left text-muted rounded-[8px] text-[12.5px] whitespace-normal transition-[background-color,color] duration-[60ms] motion-reduce:transition-none cursor-[var(--control-cursor,pointer)] hover:not-[[aria-current=page]]:bg-hover hover:not-[[aria-current=page]]:text-strong aria-[current=page]:bg-selected aria-[current=page]:text-strong aria-[current=page]:font-medium aria-[current=page]:has-[.motion-pill]:bg-transparent max-[1000px]:px-2 max-[1000px]:py-[5px] max-[1000px]:gap-1.5 @max-[760px]/browser:px-2 @max-[760px]/browser:py-[5px] @max-[760px]/browser:max-w-full [&>svg]:flex-none [&>svg]:w-3.5 [&>svg]:h-3.5"
                aria-label={title}
                aria-description={
                  id === "general" && home !== savedHome ? "有未保存的更改" : undefined
                }
                aria-current={!query && section === id ? "page" : undefined}
                onClick={() => changeSection(id)}
              >
                {!query && section === id && (
                  <AnimatedPill
                    layoutId="browser-settings-pill"
                    className="motion-pill browser-settings-pill"
                  />
                )}
                <Icon size={15} />
                <span>{title}</span>
                {id === "general" && home !== savedHome && (
                  <span
                    className="settings-unsaved-dot w-1.5 h-1.5 rounded-full bg-focus ml-auto"
                    title="有未保存的更改"
                  />
                )}
              </button>
            ))}
          </nav>
        </LayoutGroup>
        <div className="browser-settings-compact-nav hidden @max-[450px]/browser:block px-3.5 py-2 border-b border-line [&_.inline-select]:w-full">
          <InlineSelect aria-label="浏览器设置分类" value={section} onValueChange={changeSection}>
            {sections.map((item) => (
              <option value={item.id} key={item.id}>
                {item.title}
              </option>
            ))}
          </InlineSelect>
        </div>
        <div
          className="browser-settings-content min-w-0 w-[min(100%,720px)] px-[22px] pt-4 pb-8 max-[1000px]:px-4 max-[1000px]:pt-3.5 max-[1000px]:pb-7 @max-[760px]/browser:w-full @max-[760px]/browser:px-4 @max-[760px]/browser:pt-3.5 @max-[760px]/browser:pb-7 @max-[450px]/browser:pt-3"
          ref={contentRef}
        >
          {visible.length === 0 && (
            <div className="browser-settings-no-results py-5">
              <Search size={18} strokeWidth={1.5} />
              <h2 className="font-serif text-lg font-medium m-0 mt-1">没有找到相关设置</h2>
            </div>
          )}
          {visible.map((item) => (
            <section
              key={item.id}
              className="browser-settings-section min-w-0 mb-[22px] [&_h2]:font-serif [&_h2]:text-lg [&_h2]:font-medium [&_h2]:mt-0 [&_h2]:mb-1.5 [&_h3]:text-base [&_h3]:m-0 [&_h3]:font-medium [&_p]:mt-1 [&_p]:mb-2.5 [&_p]:text-muted [&_p]:text-sm [&_p]:leading-[1.6] [&_p]:break-words"
              aria-label={item.title}
            >
              <h2>{item.title}</h2>
              {item.id === "general" && (
                <form className="browser-setting-form mt-3 grid gap-2.5" onSubmit={save}>
                  <label className="browser-setting-field grid gap-[5px] min-w-0 text-sm font-medium">
                    新标签页地址
                    <input
                      type="url"
                      className={`${INPUT_LG} font-normal bg-paper text-strong`}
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
                  </label>
                  <div className="browser-setting-actions flex items-center flex-wrap gap-2">
                    <button
                      type="submit"
                      className={SETTING_PRIMARY_BTN}
                      disabled={saving || loading || home === savedHome}
                    >
                      {saving ? "正在保存…" : "保存地址"}
                    </button>
                    {saved && (
                      <span role="status" className="text-muted text-[11.5px]">
                        已保存
                      </span>
                    )}
                  </div>
                  {error && (
                    <p className="browser-settings-error !text-danger" role="alert">
                      {error}
                    </p>
                  )}
                </form>
              )}
              {item.id === "appearance" && (
                <div className="browser-setting-row flex items-center justify-between flex-wrap gap-3 py-3 border-b border-ds-hairline mb-2.5">
                  <div className="flex-[1_1_170px]">
                    <h3>标签栏布局</h3>
                  </div>
                  <InlineSelect
                    className="flex-[0_1_160px] min-w-[132px]"
                    aria-label="标签栏布局"
                    value={layout}
                    onValueChange={(value) => onLayoutChange(value as BrowserTabLayout)}
                  >
                    <option value="horizontal">横排（顶部）</option>
                    <option value="vertical">竖排（左侧）</option>
                  </InlineSelect>
                </div>
              )}
              {item.id === "privacy" && (
                <>
                  <div className="browser-setting-row flex items-center justify-between flex-wrap gap-3 py-3 border-b border-ds-hairline mb-2.5">
                    <div className="flex-[1_1_170px]">
                      <h3>Cookie 与登录状态</h3>
                    </div>
                    <InlineSelect
                      className="flex-[0_1_160px] min-w-[132px]"
                      aria-label="Cookie 浏览会话"
                      value={cookieSession}
                      onValueChange={setCookieSession}
                    >
                      <option value="normal">普通会话</option>
                      <option value="private" disabled={!privateTab}>
                        无痕会话
                      </option>
                    </InlineSelect>
                  </div>
                  <div className="[&_.browser-cookies]:m-0 [&_.browser-cookies]:text-sm [&_.browser-cookies]:border-0 [&_.browser-cookies]:rounded-none [&_.browser-cookies]:p-0 [&_.cookie-list]:max-h-[280px] [&_.cookie-toolbar]:gap-1.5">
                    <BrowserCookies
                      key={cookieTab.id}
                      tab={cookieTab}
                      onClose={() => changeSection("general")}
                    />
                  </div>
                  <div className="browser-settings-links flex items-center flex-wrap gap-2 border-t border-ds-hairline pt-3 mt-3.5">
                    <button
                      type="button"
                      className={`${SETTING_ACTION_BTN} text-strong`}
                      onClick={() => void onInternal("permissions")}
                    >
                      <ExternalLink size={15} />
                      网站权限
                    </button>
                    <button
                      type="button"
                      className={`${SETTING_ACTION_BTN} text-strong`}
                      onClick={() => void onInternal("clear")}
                    >
                      <ExternalLink size={15} />
                      清除普通会话浏览数据
                    </button>
                  </div>
                </>
              )}
              {item.id === "extensions" && (
                <BrowserExtensions
                  onInternal={onInternal}
                  onOpenPage={onOpenPage}
                  onConfirm={onConfirm}
                />
              )}
              {item.id === "about" && (
                <div className="browser-setting-row flex items-center justify-between flex-wrap gap-3 py-3 border-b border-ds-hairline mb-2.5">
                  <div className="flex-[1_1_170px]">
                    <h3>浏览器引擎</h3>
                    <p className="mb-0">
                      {info?.product || (info?.error ? "版本信息暂时不可用" : "正在读取版本…")}
                    </p>
                  </div>
                </div>
              )}
            </section>
          ))}
        </div>
      </div>
    </section>
  );
}
