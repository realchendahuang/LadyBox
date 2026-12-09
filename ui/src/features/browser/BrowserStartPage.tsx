import {
  ArrowRight,
  Code2,
  EyeOff,
  Globe2,
  Search,
  ShieldCheck,
  Terminal,
  WifiOff,
} from "lucide-react";
import { type FormEvent, useState } from "react";
import { TONE_ICON_STROKE } from "../../components/tone";
import { WarmRayMark } from "../../components/WarmRayMark";
import { isImeComposing } from "../../panel-helpers";
import { BTN_SM_BASE, BTN_SM_PRIMARY } from "../../panel-ui";

export interface BrowserStartPageProps {
  incognito?: boolean;
  isOffline?: boolean;
  setupProxy?: boolean;
  onNavigate: (address: string) => void;
  onConfigureProxy?: () => void;
  onOpenSafety?: () => void;
}

const QUICK_SITES = [
  {
    id: "claude",
    label: "Claude",
    host: "claude.ai",
    url: "https://claude.ai/",
    external: true,
    icon: "warmray" as const,
  },
  {
    id: "github",
    label: "GitHub",
    host: "github.com",
    url: "https://github.com/",
    external: true,
    icon: "code" as const,
  },
  {
    id: "google",
    label: "Google",
    host: "google.com",
    url: "https://www.google.com/",
    external: true,
    icon: "globe" as const,
  },
  {
    id: "localhost",
    label: "本地预览",
    host: "localhost:3000",
    url: "http://localhost:3000/",
    external: false,
    icon: "local" as const,
  },
] as const;

/**
 * Calm, single-focus start page shown for `about:blank` isolated browser tabs.
 */
export function BrowserStartPage({
  incognito = false,
  isOffline = false,
  setupProxy = false,
  onNavigate,
  onConfigureProxy,
  onOpenSafety,
}: BrowserStartPageProps) {
  const [query, setQuery] = useState("");

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = query.trim();
    if (!trimmed) return;
    onNavigate(trimmed);
  };

  return (
    <div className="browser-start-page absolute inset-0 z-10 flex flex-col items-center justify-center overflow-y-auto bg-[var(--tone-bg)] px-6 py-8">
      <div className="flex w-full max-w-[520px] flex-col items-center gap-6">
        {/* Identity header */}
        <div className="flex flex-col items-center gap-2 text-center">
          <div className="flex h-11 w-11 items-center justify-center rounded-2xl border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]">
            {incognito ? (
              <EyeOff
                size={20}
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
                className="text-[var(--tone-ink-muted)]"
                aria-hidden="true"
              />
            ) : (
              <WarmRayMark size={20} className="text-[var(--tone-accent)]" />
            )}
          </div>
          <h2 className="m-0 text-[18px] font-semibold tracking-[-0.02em] text-[var(--tone-ink)]">
            {incognito ? "无痕浏览会话" : "隔离浏览器"}
          </h2>
          <p className="m-0 text-xs text-[var(--tone-ink-muted)]">
            {incognito
              ? "关闭所有无痕标签后将自动清除 Cookie 与本地存储"
              : isOffline
                ? setupProxy
                  ? "离线模式 · 支持访问隔离环境内的本地开发服务"
                  : "外网未放行 · 当前仅支持访问隔离环境内的本地服务"
                : "独立账号分区 · 流量经安全代理隧道转发"}
          </p>
        </div>

        {/* Central search / URL capsule */}
        <form
          onSubmit={handleSubmit}
          className="flex h-11 w-full items-center gap-2.5 rounded-full border border-[var(--tone-border-control)] bg-[var(--tone-bg-input)] pr-1.5 pl-4 transition-[border-color,box-shadow] duration-[var(--tone-dur-micro)] focus-within:!border-[var(--tone-accent)] focus-within:shadow-[var(--tone-shadow-focus)] hover:!border-[var(--tone-border-hover)]"
        >
          <Search
            size={15}
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
            className="shrink-0 text-[var(--tone-ink-muted)]"
            aria-hidden="true"
          />
          <input
            type="text"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && isImeComposing(event)) {
                event.preventDefault();
              }
            }}
            aria-label="搜索或输入网址"
            placeholder={isOffline ? "输入本地服务地址，如 localhost:3000" : "输入网址或搜索内容…"}
            spellCheck={false}
            className="min-w-0 flex-1 border-0 bg-transparent text-sm text-[var(--tone-ink)] outline-none placeholder:text-[var(--tone-ink-faint)]"
          />
          <button
            type="submit"
            disabled={!query.trim()}
            aria-label="前往"
            className="dh-press inline-flex h-8 w-8 cursor-[var(--control-cursor,pointer)] items-center justify-center rounded-full border-0 bg-[var(--tone-primary)] text-[var(--tone-ink-on-primary)] shadow-[var(--tone-shadow-xs)] transition-[background-color,opacity] hover:enabled:bg-[var(--tone-primary-hover)] disabled:opacity-30"
          >
            <ArrowRight
              size={14}
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
              aria-hidden="true"
            />
          </button>
        </form>

        {/* Quick access tiles */}
        <div className="grid w-full grid-cols-4 gap-2.5 max-[460px]:grid-cols-2">
          {QUICK_SITES.map((site) => {
            const blockedByOffline = isOffline && site.external;
            return (
              <button
                key={site.id}
                type="button"
                disabled={blockedByOffline}
                onClick={() => onNavigate(site.url)}
                title={blockedByOffline ? "配置并开启代理后可访问" : site.url}
                className="dh-press tone-hover-card group flex cursor-[var(--control-cursor,pointer)] flex-col items-start gap-2 rounded-xl border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-3 text-left disabled:cursor-default disabled:opacity-45"
              >
                <span className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-[var(--tone-glass-nested-border)] bg-[var(--tone-glass-nested-bg)] text-[var(--tone-ink-muted)] group-hover:text-[var(--tone-ink)]">
                  {site.icon === "warmray" ? (
                    <WarmRayMark size={14} className="text-[var(--tone-accent)]" />
                  ) : site.icon === "code" ? (
                    <Code2 size={14} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                  ) : site.icon === "local" ? (
                    <Terminal size={14} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                  ) : (
                    <Globe2 size={14} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                  )}
                </span>
                <div className="w-full min-w-0">
                  <div className="truncate text-xs font-medium text-[var(--tone-ink)]">
                    {site.label}
                  </div>
                  <div className="truncate text-[11px] text-[var(--tone-ink-faint)]">
                    {site.host}
                  </div>
                </div>
              </button>
            );
          })}
        </div>

        {/* Offline / Proxy quick action if needed */}
        {isOffline ? (
          <div className="flex items-center gap-2">
            {setupProxy && onConfigureProxy ? (
              <button type="button" className={BTN_SM_PRIMARY} onClick={onConfigureProxy}>
                <WifiOff size={12.5} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                <span>配置代理以访问外网</span>
              </button>
            ) : onOpenSafety ? (
              <button type="button" className={BTN_SM_BASE} onClick={onOpenSafety}>
                <ShieldCheck size={12.5} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                <span>查看网络检查</span>
              </button>
            ) : null}
          </div>
        ) : (
          <div className="inline-flex items-center gap-1.5 text-[11px] text-[var(--tone-ink-faint)]">
            <ShieldCheck
              size={12}
              strokeWidth={TONE_ICON_STROKE}
              className="text-[var(--tone-success-ink)]"
              aria-hidden="true"
            />
            <span>防直连泄漏保护生效中</span>
          </div>
        )}
      </div>
    </div>
  );
}
