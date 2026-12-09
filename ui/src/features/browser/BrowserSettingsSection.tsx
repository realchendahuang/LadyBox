import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ExternalLink, ShieldCheck } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import { api } from "../../api";
import { queryKeys } from "../../api/query-client";
import { BrowserCookies } from "../../browser-cookies";
import { BrowserExtensions, type ConfirmExtensionOptions } from "../../browser-extensions";
import { TONE_ICON_STROKE } from "../../components/tone";
import { INPUT_BASE, isImeComposing } from "../../panel-helpers";
import { BTN_QUIET, BTN_SM_PRIMARY, ERROR_BANNER } from "../../panel-ui";
import {
  type BrowserDisplayMode,
  type BrowserTabLayout,
  useIdeStore,
  useWorkbenchStore,
  useWorkspaceStore,
  type WorkspaceTab,
} from "../../stores";
import {
  SettingsGroup,
  SettingsPageHeader,
  SettingsRow,
  SettingsSegmented,
} from "../settings/SettingsPrimitives";

interface BrowserPreferencesResponse {
  browser_home_url: string;
  [key: string]: unknown;
}

interface BrowserInfoResponse {
  product?: string;
  mode?: string;
  hostEmbedded?: boolean;
  error?: boolean;
}

const HOME_PRESETS = [
  { label: "Bing", url: "https://www.bing.com/" },
  { label: "Google", url: "https://www.google.com/" },
  { label: "DuckDuckGo", url: "https://duckduckgo.com/" },
  { label: "Claude", url: "https://claude.ai/" },
] as const;

export interface BrowserSettingsSectionProps {
  currentHome?: string;
  tabs?: readonly WorkspaceTab[];
  ready?: boolean;
  onSaved?: (next: BrowserPreferencesResponse) => void;
  onInternal?: (mode: string, id?: string) => Promise<unknown> | unknown;
  onOpenPage?: (page: { url?: string; kind?: string; id?: string }) => Promise<unknown> | unknown;
  onConfirm: (options: ConfirmExtensionOptions) => Promise<boolean>;
}

/**
 * First-class Browser settings section unified with LadyBox Tone UI SettingsPrimitives.
 */
export function BrowserSettingsSection({
  currentHome,
  tabs = [],
  ready = true,
  onSaved,
  onInternal,
  onOpenPage,
  onConfirm,
}: BrowserSettingsSectionProps) {
  const queryClient = useQueryClient();
  const browserCapabilities = useWorkspaceStore((state) => state.browser.capabilities);
  const supportsInternalPages = browserCapabilities?.internalPages !== false;
  const hostNative = browserCapabilities?.mode === "host-native";

  const browserTabLayout = useWorkbenchStore((state) => state.browserTabLayout);
  const setBrowserTabLayout = useWorkbenchStore((state) => state.setBrowserTabLayout);
  const browserPreferredMode = useIdeStore((state) => state.browserPreferredMode);
  const setBrowserPreferredMode = useIdeStore((state) => state.setBrowserPreferredMode);
  const browserDrawerOpen = useIdeStore((state) => state.browserDrawerOpen);
  const setBrowserDisplayMode = useIdeStore((state) => state.setBrowserDisplayMode);

  const [home, setHome] = useState(currentHome || "https://www.bing.com/");
  const [savedHome, setSavedHome] = useState(currentHome || "https://www.bing.com/");
  const [saved, setSaved] = useState(false);
  const [cookieSession, setCookieSession] = useState<"normal" | "private">("normal");

  const { data: info } = useQuery<BrowserInfoResponse>({
    queryKey: [...queryKeys.browser.all(), "info"],
    enabled: ready,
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
    isPending: loadingPrefs,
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
      onSaved?.(result);
    },
  });

  const handleSaveHome = (event: FormEvent) => {
    event.preventDefault();
    saveMutation.mutate(home);
  };

  const hasPrivateSession = tabs.some((item) => item.incognito && !item.login);
  const saving = saveMutation.isPending;
  const homeError =
    (saveMutation.error instanceof Error ? saveMutation.error.message : "") ||
    (prefsError instanceof Error ? prefsError.message : "");

  const handleDisplayModeChange = (next: BrowserDisplayMode) => {
    setBrowserPreferredMode(next, true);
    if (browserDrawerOpen) {
      setBrowserDisplayMode(next);
    }
  };

  return (
    <>
      <SettingsPageHeader
        title="浏览器"
        actions={
          info?.product ? (
            <span className="tone-tabular inline-flex h-6 items-center gap-1.5 rounded-full border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-2.5 font-mono text-[11px] text-[var(--tone-ink-muted)] tabular-nums">
              {info.product}
            </span>
          ) : undefined
        }
      />

      {/* 1. Startup & Layout */}
      <SettingsGroup title="启动与视图">
        <SettingsRow
          label="默认展示方式"
          meta="点击顶栏浏览器标签页时的默认视图"
          searchId="browser.displayMode"
          responsiveStack
        >
          <SettingsSegmented
            ariaLabel="浏览器默认展示方式"
            value={browserPreferredMode}
            options={[
              { value: "full", label: "独立全幅" },
              { value: "docked", label: "分屏并排" },
            ]}
            onChange={handleDisplayModeChange}
          />
        </SettingsRow>

        <SettingsRow label="标签栏布局" searchId="browser.tabLayout" responsiveStack>
          <SettingsSegmented
            ariaLabel="标签栏布局"
            value={browserTabLayout}
            options={[
              { value: "horizontal", label: "顶部统一栏" },
              { value: "vertical", label: "侧边竖排" },
            ]}
            onChange={(next) => setBrowserTabLayout(next as BrowserTabLayout, true)}
          />
        </SettingsRow>

        <SettingsRow
          label="新标签页地址"
          htmlFor="browser-home-url-input"
          searchId="browser.homeUrl"
          responsiveStack
        >
          <form
            className="flex w-full max-w-full flex-col items-start gap-2 @[640px]:w-[380px] @[640px]:items-end"
            onKeyDown={(event) => {
              if (event.key === "Enter" && isImeComposing(event)) {
                event.preventDefault();
              }
            }}
            onSubmit={handleSaveHome}
          >
            <div className="flex w-full items-center gap-2">
              <input
                id="browser-home-url-input"
                type="url"
                aria-label="新标签页地址"
                required
                maxLength={8192}
                value={home}
                disabled={saving || loadingPrefs}
                spellCheck={false}
                autoComplete="off"
                onChange={(event) => {
                  setHome(event.target.value);
                  setSaved(false);
                }}
                className={`${INPUT_BASE} h-8 min-w-0 flex-1 px-3 font-mono text-xs`}
              />
              <button
                type="submit"
                className={`${BTN_SM_PRIMARY} h-8 shrink-0 px-3`}
                disabled={saving || loadingPrefs || home === savedHome}
              >
                {saving ? "保存中…" : "保存地址"}
              </button>
            </div>
            <div className="flex w-full flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1">
                {HOME_PRESETS.map((preset) => (
                  <button
                    key={preset.url}
                    type="button"
                    disabled={saving || loadingPrefs}
                    onClick={() => {
                      setHome(preset.url);
                      setSaved(false);
                    }}
                    className={`h-6 cursor-[var(--control-cursor,pointer)] rounded-full px-2.5 text-[11px] transition-colors ${
                      home === preset.url
                        ? "border border-[var(--tone-primary)] bg-[var(--tone-bg-surface)] font-medium text-[var(--tone-ink)]"
                        : "border border-[var(--tone-border-control)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink-muted)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                    }`}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
              {saved && (
                <span
                  role="status"
                  className="inline-flex items-center gap-1 text-xs text-[var(--tone-success-ink)]"
                >
                  <Check size={12} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                  <span>已保存</span>
                </span>
              )}
            </div>
            {homeError && (
              <div className={`${ERROR_BANNER} mt-0 w-full`} role="alert">
                {homeError}
              </div>
            )}
          </form>
        </SettingsRow>
      </SettingsGroup>

      {/* 2. Privacy & Site Data */}
      <SettingsGroup title="隐私与网站数据" searchId="browser.privacy">
        {ready ? (
          <BrowserCookies
            embedded
            sessionMode={cookieSession}
            hasPrivateSession={hasPrivateSession}
            onSessionModeChange={setCookieSession}
          />
        ) : (
          <div className="px-5 py-4 text-xs text-[var(--tone-ink-muted)]">
            启动隔离环境后可查看和清理各会话的 Cookie 与网站存储数据。
          </div>
        )}
        {ready && supportsInternalPages && onInternal && (
          <SettingsRow label="高级浏览器隐私选项" meta="管理网站权限或清除浏览数据">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                className={BTN_QUIET}
                onClick={() => void onInternal("permissions")}
              >
                <ExternalLink size={12.5} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                <span>网站权限</span>
              </button>
              <button type="button" className={BTN_QUIET} onClick={() => void onInternal("clear")}>
                <ExternalLink size={12.5} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                <span>清除普通会话浏览数据</span>
              </button>
            </div>
          </SettingsRow>
        )}
      </SettingsGroup>

      {/* 3. Extensions */}
      <SettingsGroup title="扩展程序" searchId="browser.extensions">
        {ready ? (
          <BrowserExtensions
            embedded
            onInternal={(mode, id) => onInternal?.(mode, id)}
            onOpenPage={(page) => onOpenPage?.(page)}
            onConfirm={onConfirm}
          />
        ) : (
          <div className="px-5 py-4 text-xs text-[var(--tone-ink-muted)]">
            启动隔离环境后可管理与导入隔离浏览器 ZIP 扩展。
          </div>
        )}
      </SettingsGroup>

      {/* 4. Engine & Isolation */}
      <SettingsGroup title="引擎与安全隔离" searchId="browser.about">
        <SettingsRow label="浏览器引擎">
          <span className="tone-tabular font-mono text-xs text-[var(--tone-ink-muted)] tabular-nums">
            {!ready
              ? "环境未启动"
              : info?.product || (info?.error ? "版本信息不可用" : "正在读取版本…")}
          </span>
        </SettingsRow>
        <SettingsRow label="渲染与隔离模式">
          <span className="inline-flex items-center gap-1.5 text-xs text-[var(--tone-ink-muted)]">
            <ShieldCheck
              size={13.5}
              strokeWidth={TONE_ICON_STROKE}
              className="shrink-0 text-[var(--tone-success-ink)]"
              aria-hidden="true"
            />
            <span>
              {hostNative || info?.hostEmbedded
                ? "宿主机原生隔离渲染 · 按账号分区"
                : "隔离虚拟机渲染 · 代理隧道隔离"}
            </span>
          </span>
        </SettingsRow>
      </SettingsGroup>
    </>
  );
}
