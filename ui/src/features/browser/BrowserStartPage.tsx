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
import { TONE_ICON_STROKE, ToneButton, ToneInput } from "../../components/tone";
import { WarmRayMark } from "../../components/WarmRayMark";
import { isImeComposing } from "../../panel-helpers";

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
    <div className="browser-start-page tone-scrollbar absolute inset-0 z-10 flex flex-col items-center justify-center overflow-y-auto bg-[var(--tone-bg)] px-6 py-8">
      <div className="flex w-full max-w-[520px] flex-col items-center gap-6">
        {/* Identity header */}
        <div className="flex flex-col items-center gap-2 text-center">
          <div className="flex h-11 w-11 items-center justify-center rounded-[var(--tone-radius-xl)] bg-[var(--tone-bg-subtle)]">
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
          <h2 className="m-0 text-[18px] font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)]">
            {incognito ? "无痕浏览会话" : "隔离浏览器"}
          </h2>
          {(incognito || isOffline) && (
            <p className="m-0 text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
              {incognito
                ? "关闭所有无痕标签后自动清除数据"
                : setupProxy
                  ? "离线模式 · 仅支持访问本地开发服务"
                  : "外网未放行 · 仅支持访问本地服务"}
            </p>
          )}
        </div>

        {/* Central search / URL capsule */}
        <form
          onSubmit={handleSubmit}
          className="flex h-11 w-full items-center gap-2.5 rounded-full border border-[var(--tone-border-control-soft)] bg-[var(--tone-bg-input)] pr-1.5 pl-4 shadow-[var(--tone-input-trough)] transition-[border-color,box-shadow] duration-[var(--tone-dur-micro)] focus-within:!border-[var(--tone-control-accent)] focus-within:shadow-[var(--tone-shadow-input-focus)] hover:!border-[var(--tone-border-control)]"
        >
          <Search
            size={15}
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
            className="shrink-0 text-[var(--tone-ink-muted)]"
            aria-hidden="true"
          />
          <ToneInput
            type="text"
            size="md"
            surface="ghost"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && isImeComposing(event)) {
                event.preventDefault();
              }
            }}
            aria-label="搜索或输入网址"
            placeholder={isOffline ? "输入本地服务地址…" : "输入网址或搜索内容…"}
            spellCheck={false}
            wrapperClassName="min-w-0 flex-1"
            className="h-full min-w-0 flex-1 border-0 bg-transparent px-0 text-sm text-[var(--tone-ink)] shadow-none placeholder:text-[var(--tone-ink-faint)] focus-visible:shadow-none focus-visible:ring-0"
          />
          <ToneButton
            type="submit"
            variant="primary"
            size="icon-sm"
            disabled={!query.trim()}
            aria-label="前往"
            className="h-8 w-8 rounded-full"
          >
            <ArrowRight
              size={14}
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
              aria-hidden="true"
            />
          </ToneButton>
        </form>

        {/* Quick access tiles */}
        <div className="grid w-full grid-cols-4 gap-2.5 max-[460px]:grid-cols-2">
          {QUICK_SITES.map((site) => {
            const blockedByOffline = isOffline && site.external;
            return (
              <ToneButton
                key={site.id}
                variant="ghost"
                size="sm"
                disabled={blockedByOffline}
                onClick={() => onNavigate(site.url)}
                title={blockedByOffline ? "需开启代理" : site.url}
                className="group h-auto flex-col items-start justify-start gap-2 rounded-[var(--tone-radius-lg)] bg-[var(--tone-bg-subtle)]/75 p-3 text-left font-normal hover:enabled:bg-[var(--tone-bg-hover)]"
              >
                <span className="inline-flex h-7 w-7 items-center justify-center rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink-muted)] group-hover:text-[var(--tone-ink)]">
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
                  <div className="truncate text-xs text-[var(--tone-ink-faint)]">{site.host}</div>
                </div>
              </ToneButton>
            );
          })}
        </div>

        {/* Offline / Proxy quick action if needed */}
        {isOffline && (
          <div className="flex items-center gap-2">
            {setupProxy && onConfigureProxy ? (
              <ToneButton variant="primary" size="sm" onClick={onConfigureProxy}>
                <WifiOff size={12.5} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                <span>配置代理以访问外网</span>
              </ToneButton>
            ) : onOpenSafety ? (
              <ToneButton variant="ghost" size="sm" onClick={onOpenSafety}>
                <ShieldCheck size={12.5} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                <span>查看网络检查</span>
              </ToneButton>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}
