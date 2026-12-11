import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Cookie,
  EyeOff,
  Globe2,
  KeyRound,
  Lock,
  ShieldCheck,
  SlidersHorizontal,
  Terminal,
  Trash2,
  Unlock,
} from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { api } from "../../api";
import { queryKeys } from "../../api/query-client";
import { TONE_ICON_STROKE, ToneGlassSurface, TonePortal } from "../../components/tone";
import { BTN_QUIET, BTN_QUIET_DANGER, GLASS_ELEVATED } from "../../panel-ui";
import { isGuestLocalURL } from "../../safety-state";
import { useNativeOverlayMask } from "../../stores/native-overlay";
import type { WorkspaceTab } from "../../stores/workspace";

interface SiteCookieSummaryResponse {
  total: number;
  hostname?: string;
}

export interface BrowserSitePopoverProps {
  tab?: WorkspaceTab;
  ready: boolean;
  isOffline?: boolean;
  onOpenPrivacySettings?: () => void;
  onNotify?: (message: string) => void;
}

function parseSiteMeta(rawUrl?: string) {
  const url = (rawUrl || "").trim();
  if (!url || url === "about:blank") {
    return { kind: "blank" as const, hostname: "", protocol: "", secure: false };
  }
  try {
    const parsed = new URL(url);
    const local = isGuestLocalURL(url);
    if (local) {
      return {
        kind: "local" as const,
        hostname: parsed.host,
        protocol: parsed.protocol.replace(":", ""),
        secure: false,
      };
    }
    if (parsed.protocol === "https:") {
      return {
        kind: "https" as const,
        hostname: parsed.hostname,
        protocol: "https",
        secure: true,
      };
    }
    if (parsed.protocol === "http:") {
      return {
        kind: "http" as const,
        hostname: parsed.hostname,
        protocol: "http",
        secure: false,
      };
    }
  } catch {
    // Fall through to generic display.
  }
  return { kind: "other" as const, hostname: url, protocol: "", secure: false };
}

/**
 * Compact site-security & quick-cookie popover anchored to the address bar's leading icon.
 */
export function BrowserSitePopover({
  tab,
  ready,
  isOffline = false,
  onOpenPrivacySettings,
  onNotify,
}: BrowserSitePopoverProps) {
  const queryClient = useQueryClient();
  const popoverId = useId();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number }>({ top: 76, left: 16 });

  useNativeOverlayMask(open);

  const meta = parseSiteMeta(tab?.url);
  const canInspectSiteCookies = Boolean(
    open &&
    ready &&
    tab?.id &&
    !tab.login &&
    (meta.kind === "https" || meta.kind === "http" || meta.kind === "local"),
  );

  const cookieSummaryKey = [
    ...queryKeys.browser.all(),
    "site-cookie-summary",
    tab?.id || "",
    tab?.url || "",
  ] as const;

  const summaryQuery = useQuery<SiteCookieSummaryResponse>({
    queryKey: cookieSummaryKey,
    enabled: canInspectSiteCookies,
    queryFn: () =>
      api<SiteCookieSummaryResponse>("/browser/cookies", {
        id: tab?.id || "",
        url: tab?.url || "",
        mode: "list",
        scope: "site",
        query: "",
        page: 0,
      }),
    staleTime: 0,
    retry: false,
  });

  const clearSiteMutation = useMutation({
    mutationFn: () =>
      api<SiteCookieSummaryResponse>("/browser/cookies", {
        id: tab?.id || "",
        url: tab?.url || "",
        mode: "clear",
        scope: "site",
        query: "",
        page: 0,
      }),
    onSuccess: (res) => {
      queryClient.setQueryData(cookieSummaryKey, res);
      setConfirmClear(false);
      onNotify?.(`已清空 ${meta.hostname || "当前网站"} 的 Cookie 与网站数据`);
    },
    onError: (err) => {
      onNotify?.(err instanceof Error ? err.message : String(err));
    },
  });

  useLayoutEffect(() => {
    if (!open) return undefined;
    const update = () => {
      const rect = triggerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const maxLeft = Math.max(12, window.innerWidth - 312);
      setPos({
        top: Math.round(rect.bottom + 8),
        left: Math.max(12, Math.min(Math.round(rect.left - 4), maxLeft)),
      });
    };
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) {
      setConfirmClear(false);
      return undefined;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    const onCloseModal = () => {
      if ([...document.querySelectorAll('[role="dialog"]')].at(-1) === popoverRef.current) {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("cage-close-modal", onCloseModal);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("cage-close-modal", onCloseModal);
    };
  }, [open]);

  const iconNode = tab?.login ? (
    <KeyRound
      size={12.5}
      strokeWidth={TONE_ICON_STROKE}
      absoluteStrokeWidth
      className="text-[var(--tone-accent)]"
      aria-hidden="true"
    />
  ) : tab?.incognito ? (
    <EyeOff
      size={12.5}
      strokeWidth={TONE_ICON_STROKE}
      absoluteStrokeWidth
      className="text-[var(--tone-ink-muted)]"
      aria-hidden="true"
    />
  ) : meta.kind === "local" ? (
    <Terminal
      size={12.5}
      strokeWidth={TONE_ICON_STROKE}
      absoluteStrokeWidth
      className="text-[var(--tone-accent-ink)]"
      aria-hidden="true"
    />
  ) : meta.kind === "https" ? (
    <Lock
      size={12}
      strokeWidth={TONE_ICON_STROKE}
      absoluteStrokeWidth
      className="text-[var(--tone-success-ink)]"
      aria-hidden="true"
    />
  ) : meta.kind === "http" ? (
    <Unlock
      size={12}
      strokeWidth={TONE_ICON_STROKE}
      absoluteStrokeWidth
      className="text-[var(--tone-warning-ink)]"
      aria-hidden="true"
    />
  ) : (
    <Globe2
      size={12.5}
      strokeWidth={TONE_ICON_STROKE}
      absoluteStrokeWidth
      className="text-[var(--tone-ink-muted)]"
      aria-hidden="true"
    />
  );

  const canOpenPopover = Boolean(ready && tab?.id);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        disabled={!canOpenPopover}
        aria-label="查看网站信息与隔离状态"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        title={
          tab?.login
            ? "账号授权隔离会话"
            : tab?.incognito
              ? "无痕隔离会话"
              : meta.kind === "https"
                ? `${meta.hostname} · 加密连接与隔离保护`
                : meta.kind === "local"
                  ? `${meta.hostname} · 本地隔离预览`
                  : "网站信息与隔离状态"
        }
        onClick={(event) => {
          event.stopPropagation();
          setOpen((prev) => !prev);
        }}
        className="inline-flex h-[22px] w-[22px] shrink-0 cursor-[var(--control-cursor,pointer)] items-center justify-center rounded-full border-0 bg-transparent transition-colors duration-[var(--tone-dur-instant)] focus-visible:shadow-[var(--tone-shadow-focus)] focus-visible:outline-none hover:enabled:bg-[var(--tone-bg-hover)] disabled:opacity-50"
      >
        {iconNode}
      </button>

      {open && (
        <TonePortal>
          <div
            className="fixed inset-0 z-[49] bg-transparent"
            aria-hidden="true"
            onPointerDown={(event) => {
              event.stopPropagation();
              setOpen(false);
            }}
          />
          <ToneGlassSurface
            ref={popoverRef}
            id={popoverId}
            variant="elevated"
            rounded="xl"
            role="dialog"
            aria-label="网站信息"
            style={{ top: pos.top, left: pos.left }}
            className={`${GLASS_ELEVATED} fixed z-50 w-[300px] max-w-[calc(100vw-24px)] space-y-2.5 border-[var(--tone-border-strong)] p-3 focus:outline-none`}
          >
            {/* Header */}
            <div className="flex items-start gap-2.5">
              <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-[var(--tone-glass-nested-border)] bg-[var(--tone-glass-nested-bg)]">
                {iconNode}
              </span>
              <div className="min-w-0 flex-1">
                <div className="truncate text-[13px] font-semibold text-[var(--tone-ink)]">
                  {meta.hostname || (tab?.incognito ? "无痕新标签页" : "起始页")}
                </div>
                <div className="mt-0.5 text-[11.5px] leading-snug text-[var(--tone-ink-muted)]">
                  {tab?.login
                    ? "账号独立授权分区 · 完成授权后自动关闭"
                    : tab?.incognito
                      ? "无痕临时会话 · 关闭所有无痕标签后自动清空"
                      : meta.kind === "local"
                        ? "隔离环境本地端口映射 · 不直连宿主机服务"
                        : meta.kind === "https"
                          ? isOffline
                            ? "HTTPS · 当前处于离线模式"
                            : "HTTPS 加密 · 经隔离代理隧道访问"
                          : meta.kind === "http"
                            ? "HTTP 明文连接 · 仍受隔离代理隧道保护"
                            : "LadyBox 独立沙盒浏览分区"}
                </div>
              </div>
            </div>

            {/* Isolation Guarantee Pill */}
            <div className="flex items-center gap-1.5 rounded-lg border border-[var(--tone-glass-nested-border)] bg-[var(--tone-glass-nested-bg)] px-2.5 py-1.5 text-[11.5px] text-[var(--tone-ink-muted)]">
              <ShieldCheck
                size={13}
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
                className="shrink-0 text-[var(--tone-success-ink)]"
                aria-hidden="true"
              />
              <span className="truncate">Cookie、缓存与指纹已按当前账号独立隔离</span>
            </div>

            {/* Quick Site Cookie Action */}
            {canInspectSiteCookies && (
              <div className="space-y-2 rounded-lg border border-[var(--tone-glass-nested-border)] bg-[var(--tone-glass-nested-bg)] p-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--tone-ink)]">
                    <Cookie size={13} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                    <span>当前站点 Cookie</span>
                  </span>
                  <span className="tone-tabular font-sans text-xs text-[var(--tone-ink-muted)] tabular-nums">
                    {summaryQuery.isPending
                      ? "读取中…"
                      : summaryQuery.error
                        ? "不可用"
                        : `${summaryQuery.data?.total ?? 0} 条`}
                  </span>
                </div>

                {confirmClear ? (
                  <div className="flex items-center gap-1.5 pt-0.5">
                    <button
                      type="button"
                      className={`${BTN_QUIET_DANGER} h-7 flex-1 text-xs`}
                      disabled={clearSiteMutation.isPending}
                      onClick={() => clearSiteMutation.mutate()}
                    >
                      {clearSiteMutation.isPending ? "正在清空…" : "确认清空此站"}
                    </button>
                    <button
                      type="button"
                      className={`${BTN_QUIET} h-7 text-xs`}
                      disabled={clearSiteMutation.isPending}
                      onClick={() => setConfirmClear(false)}
                    >
                      取消
                    </button>
                  </div>
                ) : (
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      className={`${BTN_QUIET} h-7 flex-1 text-xs`}
                      disabled={
                        clearSiteMutation.isPending ||
                        summaryQuery.isPending ||
                        (summaryQuery.data?.total ?? 0) === 0
                      }
                      onClick={() => setConfirmClear(true)}
                    >
                      <Trash2 size={12} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                      <span>清空此站数据</span>
                    </button>
                  </div>
                )}
              </div>
            )}

            {/* Footer Link */}
            {onOpenPrivacySettings && (
              <div className="border-t border-[var(--tone-border-subtle)] pt-0.5">
                <button
                  type="button"
                  className="flex w-full cursor-[var(--control-cursor,pointer)] items-center justify-between gap-2 rounded-md border-0 bg-transparent px-2 py-1.5 text-xs text-[var(--tone-ink-muted)] transition-colors hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                  onClick={() => {
                    setOpen(false);
                    onOpenPrivacySettings();
                  }}
                >
                  <span className="inline-flex items-center gap-1.5">
                    <SlidersHorizontal
                      size={12.5}
                      strokeWidth={TONE_ICON_STROKE}
                      aria-hidden="true"
                    />
                    <span>管理全部 Cookie 与浏览器设置</span>
                  </span>
                </button>
              </div>
            )}
          </ToneGlassSurface>
        </TonePortal>
      )}
    </>
  );
}
