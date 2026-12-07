import {
  ArrowLeft,
  ArrowRight,
  Camera,
  Check,
  Columns2,
  Cookie,
  Copy,
  EyeOff,
  LoaderCircle,
  Maximize2,
  Minus,
  MoreHorizontal,
  Plus,
  Puzzle,
  RefreshCw,
  Search,
  SlidersHorizontal,
  SquareCode,
  X,
} from "lucide-react";
import { type FormEvent, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { writeClipboard } from "../../api";
import { BrowserDownloads, type DownloadItem } from "../../browser-downloads";
import {
  TONE_ICON_STROKE,
  ToneGlassBar,
  ToneGlassSurface,
  ToneKbd,
  TonePortal,
} from "../../components/tone";
import { isImeComposing } from "../../panel-helpers";
import { BTN_ICON, GLASS_ELEVATED } from "../../panel-ui";
import type { BrowserDisplayMode } from "../../stores/ide";
import { useNativeOverlayMask } from "../../stores/native-overlay";
import type { WorkspaceTab } from "../../stores/workspace";
import { BrowserSitePopover } from "./BrowserSitePopover";

export interface BrowserToolbarProps {
  tab?: WorkspaceTab;
  address: string;
  onAddressChange: (value: string) => void;
  onSubmitAddress: (address: string) => void;
  ready: boolean;
  busy: boolean;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  isOffline: boolean;
  nativeBrowser: boolean;
  displayMode: BrowserDisplayMode;
  zoom: number;
  downloads?: DownloadItem[];
  canCaptureFeedback: boolean;
  capturingFeedback: boolean;
  onBack: () => void;
  onForward: () => void;
  onReload: () => void;
  onStopLoading: () => void;
  onCaptureFeedback: () => void;
  onAdjustZoom: (delta: number) => void;
  onResetZoom: () => void;
  onOpenFind: () => void;
  onOpenDevTools: () => void;
  onToggleDisplayMode: () => void;
  onNewTab: () => void;
  onNewIncognitoTab: () => void;
  onOpenBrowserSettings: (section?: string) => void;
  onCloseDrawer: () => void;
  onNotify: (message: string) => void;
}

function splitFormattedUrl(raw: string): { host: string; rest: string } | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "about:blank") return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    const host = parsed.host;
    const pathPart = `${parsed.pathname === "/" && !parsed.search && !parsed.hash ? "" : parsed.pathname}${parsed.search}${parsed.hash}`;
    return { host, rest: pathPart };
  } catch {
    return null;
  }
}

/**
 * Refined macOS-grade browser toolbar with navigation controls, capsule omnibox,
 * site security/cookie popover, display-mode switcher, and organized overflow menu.
 */
export function BrowserToolbar({
  tab,
  address,
  onAddressChange,
  onSubmitAddress,
  ready,
  busy,
  loading,
  canGoBack,
  canGoForward,
  isOffline,
  nativeBrowser,
  displayMode,
  zoom,
  downloads,
  canCaptureFeedback,
  capturingFeedback,
  onBack,
  onForward,
  onReload,
  onStopLoading,
  onCaptureFeedback,
  onAdjustZoom,
  onResetZoom,
  onOpenFind,
  onOpenDevTools,
  onToggleDisplayMode,
  onNewTab,
  onNewIncognitoTab,
  onOpenBrowserSettings,
  onCloseDrawer,
  onNotify,
}: BrowserToolbarProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const menuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const menuId = useId();

  const [addressFocused, setAddressFocused] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuPos, setMenuPos] = useState<{ top: number; right: number }>({ top: 76, right: 12 });

  useNativeOverlayMask(menuOpen);

  useEffect(() => {
    if (!copiedUrl) return undefined;
    const timer = window.setTimeout(() => setCopiedUrl(false), 1600);
    return () => window.clearTimeout(timer);
  }, [copiedUrl]);

  useLayoutEffect(() => {
    if (!menuOpen) return undefined;
    const update = () => {
      const rect = menuTriggerRef.current?.getBoundingClientRect();
      if (!rect) return;
      setMenuPos({
        top: Math.round(rect.bottom + 6),
        right: Math.max(10, Math.round(window.innerWidth - rect.right)),
      });
    };
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [menuOpen]);

  useEffect(() => {
    if (!menuOpen) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setMenuOpen(false);
        menuTriggerRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [menuOpen]);

  const isBlank = !address.trim() || address.trim() === "about:blank";
  const formattedUrl = !addressFocused && !isBlank ? splitFormattedUrl(address) : null;
  const copyableUrl = !isBlank && /^https?:\/\//i.test(address.trim()) ? address.trim() : "";
  const isFullMode = displayMode === "full";
  const zoomPercent = Math.round(zoom * 100);

  const handleCopyCurrentUrl = () => {
    if (!copyableUrl) return;
    void writeClipboard(copyableUrl)
      .then(() => {
        setCopiedUrl(true);
        onNotify("已复制当前网址");
      })
      .catch(() => {
        onNotify("未能复制网址");
      });
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = address.trim();
    if (!trimmed) return;
    onSubmitAddress(trimmed);
    inputRef.current?.blur();
  };

  return (
    <ToneGlassBar
      as="div"
      edge="bottom"
      className="navigation-row relative min-h-[40px] h-[40px] flex items-center justify-between gap-2 px-2.5 min-w-0 overflow-hidden flex-none"
    >
      {/* Left: Back / Forward / Reload-or-Stop */}
      <div className="flex items-center gap-0.5 flex-none">
        <button
          type="button"
          className={`${BTN_ICON} w-[26px] h-[26px] min-h-[26px] rounded-[7px] text-[var(--tone-ink-muted)]`}
          disabled={!ready || !canGoBack || !tab?.id}
          onClick={onBack}
          aria-label="后退"
          title="后退"
        >
          <ArrowLeft
            size={14}
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
            aria-hidden="true"
          />
        </button>
        <button
          type="button"
          className={`${BTN_ICON} w-[26px] h-[26px] min-h-[26px] rounded-[7px] text-[var(--tone-ink-muted)]`}
          disabled={!ready || !canGoForward || !tab?.id}
          onClick={onForward}
          aria-label="前进"
          title="前进"
        >
          <ArrowRight
            size={14}
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
            aria-hidden="true"
          />
        </button>
        {loading ? (
          <button
            type="button"
            className={`${BTN_ICON} w-[26px] h-[26px] min-h-[26px] rounded-[7px] text-[var(--tone-ink-muted)]`}
            disabled={!ready || !tab?.id}
            onClick={onStopLoading}
            aria-label="停止加载"
            title="停止加载"
          >
            <X size={13.5} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" />
          </button>
        ) : (
          <button
            type="button"
            className={`${BTN_ICON} w-[26px] h-[26px] min-h-[26px] rounded-[7px] text-[var(--tone-ink-muted)]`}
            disabled={!ready || !tab?.id}
            onClick={onReload}
            aria-label="重新加载网页"
            title="重新加载 ⌘R"
          >
            <RefreshCw
              size={13}
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
              aria-hidden="true"
            />
          </button>
        )}
      </div>

      {/* Center: Capsule Omnibox */}
      <form
        onSubmit={handleSubmit}
        className={`group/omnibox relative flex items-center gap-1.5 h-[28px] pl-1 pr-1.5 rounded-full border border-[var(--tone-border-control)] bg-[var(--tone-bg-input)] transition-[border-color,background-color,box-shadow] duration-[var(--tone-dur-micro)] ${
          isFullMode ? "flex-1 max-w-[680px] mx-auto" : "flex-1 min-w-[96px]"
        } ${
          addressFocused
            ? "!border-[var(--tone-accent)] shadow-[var(--tone-shadow-focus)]"
            : "hover:!border-[var(--tone-border-hover)]"
        }`}
      >
        <BrowserSitePopover
          tab={tab}
          ready={ready}
          isOffline={isOffline}
          onOpenPrivacySettings={() => onOpenBrowserSettings("privacy")}
          onNotify={onNotify}
        />

        <div className="relative flex-1 min-w-0 h-full flex items-center">
          {formattedUrl && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 flex items-center min-w-0 text-xs overflow-hidden"
            >
              <span className="font-medium text-[var(--tone-ink)] shrink-0 truncate max-w-[65%]">
                {formattedUrl.host}
              </span>
              {formattedUrl.rest && (
                <span className="text-[var(--tone-ink-faint)] truncate">{formattedUrl.rest}</span>
              )}
            </div>
          )}
          <input
            ref={inputRef}
            type="text"
            data-browser-address-input="true"
            aria-label="抽屉浏览器地址栏"
            value={isBlank && !addressFocused ? "" : address}
            onChange={(event) => onAddressChange(event.target.value)}
            onFocus={(event) => {
              setAddressFocused(true);
              if (address.trim() === "about:blank") {
                onAddressChange("");
              } else {
                event.target.select();
              }
            }}
            onBlur={() => {
              setAddressFocused(false);
              if (!address.trim() && tab?.url) {
                onAddressChange(tab.url);
              }
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" && isImeComposing(event)) {
                event.preventDefault();
              } else if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                onAddressChange(tab?.url || "");
                inputRef.current?.blur();
              }
            }}
            placeholder={isOffline ? "输入本地服务地址…" : "搜索或输入网址…"}
            disabled={!ready}
            spellCheck={false}
            autoComplete="off"
            className={`w-full min-w-0 bg-transparent border-0 outline-none text-xs placeholder:text-[var(--tone-ink-faint)] ${
              formattedUrl ? "text-transparent caret-transparent" : "text-[var(--tone-ink)]"
            }`}
          />
        </div>

        {/* Inline subtle controls inside right side of Omnibox */}
        <div className="flex items-center gap-0.5 shrink-0">
          {zoomPercent !== 100 && (
            <button
              type="button"
              onClick={onResetZoom}
              aria-label={`当前缩放 ${zoomPercent}%，点击重置至 100%`}
              title="点击重置缩放至 100%"
              className="tone-glass-lens tone-glass-interactive h-[20px] px-1.5 rounded-full text-[10.5px] font-medium font-sans tone-tabular tabular-nums text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)] cursor-[var(--control-cursor,pointer)]"
            >
              {zoomPercent}%
            </button>
          )}
          {copyableUrl && (
            <button
              type="button"
              onClick={handleCopyCurrentUrl}
              aria-label="复制当前网址"
              title={copiedUrl ? "已复制" : "复制网址"}
              className={`inline-flex items-center justify-center w-[20px] h-[20px] rounded-full border-0 bg-transparent text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)] hover:bg-[var(--tone-bg-hover)] cursor-[var(--control-cursor,pointer)] transition-opacity duration-[var(--tone-dur-instant)] ${
                copiedUrl || addressFocused
                  ? "opacity-100"
                  : "opacity-0 group-hover/omnibox:opacity-100 focus-visible:opacity-100"
              }`}
            >
              {copiedUrl ? (
                <Check
                  size={11.5}
                  strokeWidth={TONE_ICON_STROKE}
                  className="text-[var(--tone-success-ink)]"
                  aria-hidden="true"
                />
              ) : (
                <Copy size={11.5} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
              )}
            </button>
          )}
        </div>
      </form>

      {/* Right: High-signal actions + Overflow Menu */}
      <div className="flex items-center gap-1 flex-none">
        <button
          type="button"
          className="dh-press tone-glass-lens tone-glass-interactive inline-flex items-center gap-1.5 h-[26px] px-2.5 rounded-full text-xs font-medium text-[var(--tone-ink)] disabled:opacity-45 cursor-[var(--control-cursor,pointer)] shrink-0"
          disabled={!canCaptureFeedback || capturingFeedback}
          onClick={onCaptureFeedback}
          aria-label="发给 Claude"
          title="截取当前页面与控制台报错发给 Claude"
        >
          {capturingFeedback ? (
            <LoaderCircle
              size={12}
              strokeWidth={TONE_ICON_STROKE}
              className="spin"
              aria-hidden="true"
            />
          ) : (
            <Camera size={12.5} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
          )}
          <span className="@max-[520px]/drawer:hidden">发给 Claude</span>
        </button>

        {/* Full-Width <-> Split-View Mode Switcher */}
        <button
          type="button"
          className="dh-press inline-flex items-center gap-1 h-[26px] px-2 rounded-[7px] border border-transparent hover:bg-[var(--tone-bg-hover)] text-xs font-medium text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)] transition-colors duration-[var(--tone-dur-instant)] cursor-[var(--control-cursor,pointer)] shrink-0"
          onClick={onToggleDisplayMode}
          aria-label={isFullMode ? "与工作区分屏对照" : "全幅展开浏览器"}
          title={isFullMode ? "切回右侧分屏对照" : "独立全幅展示浏览器"}
        >
          {isFullMode ? (
            <>
              <Columns2 size={13.5} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
              <span className="max-[680px]:hidden">分屏</span>
            </>
          ) : (
            <>
              <Maximize2 size={13} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
              <span className="@max-[560px]/drawer:hidden">全幅</span>
            </>
          )}
        </button>

        {/* Downloads */}
        <div className="flex-none flex items-center [&_.browser-download-button]:w-[26px] [&_.browser-download-button]:h-[26px] [&_.browser-download-button]:min-h-[26px] [&_.browser-download-button]:rounded-[7px] [&_.browser-download-button]:text-[var(--tone-ink-muted)] [&_.browser-download-button_svg]:w-[13.5px] [&_.browser-download-button_svg]:h-[13.5px]">
          <BrowserDownloads downloads={downloads} ready={ready && !busy} onStatus={onNotify} />
        </div>

        {/* Overflow Menu (⋯) */}
        <button
          ref={menuTriggerRef}
          type="button"
          className={`${BTN_ICON} w-[26px] h-[26px] min-h-[26px] rounded-[7px] text-[var(--tone-ink-muted)] ${
            menuOpen ? "bg-[var(--tone-bg-selected)] text-[var(--tone-ink)]" : ""
          }`}
          disabled={!ready}
          onClick={() => setMenuOpen((prev) => !prev)}
          aria-label="更多浏览器操作"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-controls={menuOpen ? menuId : undefined}
          title="更多操作与设置"
        >
          <MoreHorizontal
            size={14}
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
            aria-hidden="true"
          />
        </button>

        {/* Docked-mode Close Drawer button */}
        {!isFullMode && (
          <button
            type="button"
            className={`${BTN_ICON} w-[26px] h-[26px] min-h-[26px] rounded-[7px] text-[var(--tone-ink-muted)]`}
            onClick={onCloseDrawer}
            aria-label="关闭浏览器抽屉"
            title="收起右侧分屏（标签保留在顶栏）"
          >
            <X size={13.5} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" />
          </button>
        )}
      </div>

      {/* Smooth Progress Indicator */}
      {loading && (
        <span
          aria-hidden="true"
          className="browser-loading-bar pointer-events-none absolute inset-x-0 bottom-0 h-[2px] overflow-hidden bg-[var(--tone-accent)]/15"
        >
          <span className="block h-full w-1/3 rounded-full bg-[var(--tone-accent)] animate-[browser-progress_1.15s_ease-in-out_infinite]" />
        </span>
      )}

      {/* Overflow Menu Popover */}
      {menuOpen && (
        <TonePortal>
          <div
            className="fixed inset-0 z-[49] bg-transparent"
            aria-hidden="true"
            onPointerDown={(event) => {
              event.stopPropagation();
              setMenuOpen(false);
            }}
          />
          <ToneGlassSurface
            id={menuId}
            variant="elevated"
            rounded="xl"
            role="menu"
            aria-label="更多浏览器操作"
            style={{ top: menuPos.top, right: menuPos.right }}
            className={`${GLASS_ELEVATED} fixed z-50 w-[232px] p-1.5 border-[var(--tone-border-strong)] space-y-0.5 focus:outline-none`}
          >
            <button
              type="button"
              role="menuitem"
              className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-md text-xs text-[var(--tone-ink)] hover:bg-[var(--tone-bg-hover)] bg-transparent border-0 cursor-[var(--control-cursor,pointer)]"
              onClick={() => {
                setMenuOpen(false);
                onNewTab();
              }}
            >
              <span className="inline-flex items-center gap-2">
                <Plus size={13} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                <span>新建标签页</span>
              </span>
              <ToneKbd>⌘T</ToneKbd>
            </button>

            <button
              type="button"
              role="menuitem"
              className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-md text-xs text-[var(--tone-ink)] hover:bg-[var(--tone-bg-hover)] bg-transparent border-0 cursor-[var(--control-cursor,pointer)]"
              onClick={() => {
                setMenuOpen(false);
                onNewIncognitoTab();
              }}
            >
              <span className="inline-flex items-center gap-2">
                <EyeOff size={13} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                <span>新建无痕标签页</span>
              </span>
              <ToneKbd>⌘⇧N</ToneKbd>
            </button>

            <div className="my-1 border-t border-[var(--tone-border-subtle)]" />

            {/* Compact Zoom Control Row */}
            <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-xs text-[var(--tone-ink)]">
              <span>缩放</span>
              <div className="inline-flex items-center gap-0.5 p-0.5 rounded-md border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)]">
                <button
                  type="button"
                  onClick={() => onAdjustZoom(-0.1)}
                  disabled={zoom <= 0.75}
                  aria-label="缩小页面"
                  className="inline-flex items-center justify-center w-6 h-5 rounded-xs border-0 bg-transparent text-[var(--tone-ink-muted)] hover:enabled:bg-[var(--tone-bg-hover)] hover:enabled:text-[var(--tone-ink)] disabled:opacity-40 cursor-[var(--control-cursor,pointer)]"
                >
                  <Minus size={11.5} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  onClick={onResetZoom}
                  aria-label="重置缩放至 100%"
                  className="min-w-[40px] h-5 px-1 rounded-xs border-0 bg-transparent text-[11px] font-sans tone-tabular tabular-nums text-[var(--tone-ink)] hover:bg-[var(--tone-bg-hover)] cursor-[var(--control-cursor,pointer)]"
                >
                  {zoomPercent}%
                </button>
                <button
                  type="button"
                  onClick={() => onAdjustZoom(0.1)}
                  disabled={zoom >= 1.5}
                  aria-label="放大页面"
                  className="inline-flex items-center justify-center w-6 h-5 rounded-xs border-0 bg-transparent text-[var(--tone-ink-muted)] hover:enabled:bg-[var(--tone-bg-hover)] hover:enabled:text-[var(--tone-ink)] disabled:opacity-40 cursor-[var(--control-cursor,pointer)]"
                >
                  <Plus size={11.5} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                </button>
              </div>
            </div>

            {nativeBrowser && (
              <button
                type="button"
                role="menuitem"
                className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-md text-xs text-[var(--tone-ink)] hover:bg-[var(--tone-bg-hover)] bg-transparent border-0 cursor-[var(--control-cursor,pointer)]"
                onClick={() => {
                  setMenuOpen(false);
                  onOpenFind();
                }}
              >
                <span className="inline-flex items-center gap-2">
                  <Search size={13} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                  <span>在网页中查找</span>
                </span>
                <ToneKbd>⌘F</ToneKbd>
              </button>
            )}

            {copyableUrl && (
              <button
                type="button"
                role="menuitem"
                className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-md text-xs text-[var(--tone-ink)] hover:bg-[var(--tone-bg-hover)] bg-transparent border-0 cursor-[var(--control-cursor,pointer)]"
                onClick={() => {
                  setMenuOpen(false);
                  handleCopyCurrentUrl();
                }}
              >
                <span className="inline-flex items-center gap-2">
                  <Copy size={13} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                  <span>复制当前网址</span>
                </span>
              </button>
            )}

            {nativeBrowser && (
              <button
                type="button"
                role="menuitem"
                className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-md text-xs text-[var(--tone-ink)] hover:bg-[var(--tone-bg-hover)] bg-transparent border-0 cursor-[var(--control-cursor,pointer)]"
                onClick={() => {
                  setMenuOpen(false);
                  onOpenDevTools();
                }}
              >
                <span className="inline-flex items-center gap-2">
                  <SquareCode size={13} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                  <span>开发者工具</span>
                </span>
                <ToneKbd>⌥⌘I</ToneKbd>
              </button>
            )}

            <div className="my-1 border-t border-[var(--tone-border-subtle)]" />

            <button
              type="button"
              role="menuitem"
              className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-xs text-[var(--tone-ink)] hover:bg-[var(--tone-bg-hover)] bg-transparent border-0 cursor-[var(--control-cursor,pointer)]"
              onClick={() => {
                setMenuOpen(false);
                onOpenBrowserSettings("privacy");
              }}
            >
              <Cookie size={13} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
              <span>Cookie 与网站数据</span>
            </button>

            <button
              type="button"
              role="menuitem"
              className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-xs text-[var(--tone-ink)] hover:bg-[var(--tone-bg-hover)] bg-transparent border-0 cursor-[var(--control-cursor,pointer)]"
              onClick={() => {
                setMenuOpen(false);
                onOpenBrowserSettings("extensions");
              }}
            >
              <Puzzle size={13} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
              <span>扩展程序管理</span>
            </button>

            <button
              type="button"
              role="menuitem"
              className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-xs text-[var(--tone-ink)] hover:bg-[var(--tone-bg-hover)] bg-transparent border-0 cursor-[var(--control-cursor,pointer)]"
              onClick={() => {
                setMenuOpen(false);
                onOpenBrowserSettings("general");
              }}
            >
              <SlidersHorizontal size={13} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
              <span>浏览器设置</span>
            </button>
          </ToneGlassSurface>
        </TonePortal>
      )}
    </ToneGlassBar>
  );
}
