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
import { useEffect, useRef, useState } from "react";
import { api } from "../../api";
import { queryKeys } from "../../api/query-client";
import { TONE_ICON_STROKE, ToneBadge, ToneButton, TonePopover } from "../../components/tone";
import { isGuestLocalURL } from "../../safety-state";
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
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverBodyRef = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);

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

  useEffect(() => {
    if (!open) {
      setConfirmClear(false);
      return undefined;
    }
    const onCloseModal = () => {
      const topmost = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"]')].at(
        -1,
      );
      if (topmost && popoverBodyRef.current && topmost.contains(popoverBodyRef.current)) {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("cage-close-modal", onCloseModal);
    return () => {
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

  const triggerButton = (
    <button
      ref={triggerRef}
      type="button"
      disabled={!canOpenPopover}
      aria-label="查看网站信息与隔离状态"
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
      }}
      className="tone-focus inline-flex h-[22px] w-[22px] shrink-0 cursor-[var(--control-cursor,pointer)] items-center justify-center rounded-full border-0 bg-transparent transition-colors duration-[var(--tone-dur-instant)] hover:enabled:bg-[var(--tone-bg-hover)] disabled:opacity-50"
    >
      {iconNode}
    </button>
  );

  return (
    <TonePopover
      open={open}
      onOpenChange={(next) => {
        if (next && !canOpenPopover) return;
        setOpen(next);
      }}
      title="网站信息"
      side="bottom"
      align="start"
      sideOffset={8}
      trigger={triggerButton}
      className="w-[300px] max-w-[calc(100vw-24px)] p-3"
    >
      <div ref={popoverBodyRef} className="space-y-2.5">
        {/* Header */}
        <div className="flex items-start gap-2.5">
          <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)]">
            {iconNode}
          </span>
          <div className="min-w-0 flex-1">
            <div className="truncate text-[13px] font-semibold text-[var(--tone-ink)]">
              {meta.hostname || (tab?.incognito ? "无痕新标签页" : "起始页")}
            </div>
            <div className="mt-0.5 text-xs leading-snug text-[var(--tone-ink-muted)]">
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
        <div className="flex items-center gap-1.5 rounded-lg border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-2.5 py-1.5 text-xs text-[var(--tone-ink-muted)]">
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
          <div className="space-y-2 rounded-lg border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] p-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--tone-ink)]">
                <Cookie size={13} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                <span>当前站点 Cookie</span>
              </span>
              <ToneBadge tone="neutral" variant="soft">
                {summaryQuery.isPending
                  ? "读取中…"
                  : summaryQuery.error
                    ? "不可用"
                    : `${summaryQuery.data?.total ?? 0} 条`}
              </ToneBadge>
            </div>

            {confirmClear ? (
              <div className="flex items-center gap-1.5 pt-0.5">
                <ToneButton
                  variant="soft-danger"
                  size="xs"
                  className="h-7 flex-1 text-xs"
                  disabled={clearSiteMutation.isPending}
                  onClick={() => clearSiteMutation.mutate()}
                >
                  {clearSiteMutation.isPending ? "正在清空…" : "确认清空此站"}
                </ToneButton>
                <ToneButton
                  variant="outline"
                  size="xs"
                  className="h-7 text-xs"
                  disabled={clearSiteMutation.isPending}
                  onClick={() => setConfirmClear(false)}
                >
                  取消
                </ToneButton>
              </div>
            ) : (
              <div className="flex items-center gap-1.5">
                <ToneButton
                  variant="outline"
                  size="xs"
                  className="h-7 flex-1 text-xs"
                  disabled={
                    clearSiteMutation.isPending ||
                    summaryQuery.isPending ||
                    (summaryQuery.data?.total ?? 0) === 0
                  }
                  onClick={() => setConfirmClear(true)}
                >
                  <Trash2 size={12} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                  <span>清空此站数据</span>
                </ToneButton>
              </div>
            )}
          </div>
        )}

        {/* Footer Link */}
        {onOpenPrivacySettings && (
          <div className="border-t border-[var(--tone-border-subtle)] pt-1">
            <ToneButton
              variant="ghost"
              size="xs"
              className="h-7 w-full justify-start px-2 text-xs text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
              onClick={() => {
                setOpen(false);
                onOpenPrivacySettings();
              }}
            >
              <SlidersHorizontal size={12.5} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
              <span>管理全部 Cookie 与浏览器设置</span>
            </ToneButton>
          </div>
        )}
      </div>
    </TonePopover>
  );
}
