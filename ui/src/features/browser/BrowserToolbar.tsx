import {
  AlertCircle,
  ArrowDownToLine,
  ArrowLeft,
  ArrowRight,
  Camera,
  Columns2,
  Cookie,
  Copy,
  EyeOff,
  Maximize2,
  Minus,
  MoreHorizontal,
  Plus,
  Puzzle,
  RefreshCw,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  SquareCode,
  X,
} from "lucide-react";
import {
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  useEffect,
  useRef,
  useState,
} from "react";
import { writeClipboard } from "../../api";
import { BrowserDownloads, type DownloadItem } from "../../browser-downloads";
import {
  TONE_ICON_STROKE,
  ToneButton,
  ToneGlassBar,
  ToneInput,
  ToneKbd,
  TonePopover,
} from "../../components/tone";
import { isImeComposing } from "../../panel-helpers";
import type { BrowserDisplayMode } from "../../stores/ide";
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
  secureLoginActive?: boolean;
  secureLoginBusy?: boolean;
  onOpenSecureLogin?: () => void;
  onCloseSecureLogin?: () => void;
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
  secureLoginActive = false,
  secureLoginBusy = false,
  onOpenSecureLogin,
  onCloseSecureLogin,
  onToggleDisplayMode,
  onNewTab,
  onNewIncognitoTab,
  onOpenBrowserSettings,
  onCloseDrawer,
  onNotify,
}: BrowserToolbarProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const menuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const menuBodyRef = useRef<HTMLDivElement | null>(null);

  const [addressFocused, setAddressFocused] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [downloadsOpen, setDownloadsOpen] = useState(false);

  const handleMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setMenuOpen(false);
      menuTriggerRef.current?.focus();
      return;
    }
    const items = Array.from(
      menuBodyRef.current?.querySelectorAll<HTMLElement>(
        '[role="menuitem"]:not(:disabled):not([aria-disabled="true"])',
      ) ?? [],
    );
    if (!items.length) return;
    const currentIndex = items.indexOf(document.activeElement as HTMLElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      items[(currentIndex + 1 + items.length) % items.length]?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      items[(currentIndex - 1 + items.length) % items.length]?.focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      items[0]?.focus();
    } else if (event.key === "End") {
      event.preventDefault();
      items.at(-1)?.focus();
    }
  };

  useEffect(() => {
    if (!menuOpen) return undefined;
    const onCloseModal = () => {
      const topmost = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"]')].at(
        -1,
      );
      if (topmost && menuBodyRef.current && topmost.contains(menuBodyRef.current)) {
        setMenuOpen(false);
        menuTriggerRef.current?.focus();
      }
    };
    document.addEventListener("cage-close-modal", onCloseModal);
    return () => document.removeEventListener("cage-close-modal", onCloseModal);
  }, [menuOpen]);

  const isBlank = !address.trim() || address.trim() === "about:blank";
  const formattedUrl = !addressFocused && !isBlank ? splitFormattedUrl(address) : null;
  const copyableUrl = !isBlank && /^https?:\/\//i.test(address.trim()) ? address.trim() : "";
  const isFullMode = displayMode === "full";
  const zoomPercent = Math.round(zoom * 100);
  const hasFailedDownload = Boolean(
    downloads?.some((item) => item.state === "failed" || Boolean(item.openError)),
  );

  const handleCopyCurrentUrl = () => {
    if (!copyableUrl) return;
    void writeClipboard(copyableUrl)
      .then(() => {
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

  const menuItemClass =
    "tone-menu-item h-auto w-full justify-between gap-2 rounded-[var(--tone-radius-sm)] px-2.5 py-1.5 text-left text-xs font-normal text-[var(--tone-ink)] hover:enabled:bg-[var(--tone-bg-hover)] focus-visible:bg-[var(--tone-bg-hover)]";

  return (
    <ToneGlassBar
      as="div"
      edge="bottom"
      className="navigation-row relative flex h-[40px] min-h-[40px] min-w-0 flex-none items-center justify-between gap-2 overflow-hidden px-2.5"
    >
      {/* Left: Back / Forward / Reload-or-Stop */}
      <div className="flex flex-none items-center gap-0.5">
        <ToneButton
          variant="ghost"
          size="icon-sm"
          className="h-[26px] w-[26px] rounded-[var(--tone-radius-sm)] enabled:text-[var(--tone-ink-muted)] enabled:hover:text-[var(--tone-ink)]"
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
        </ToneButton>
        <ToneButton
          variant="ghost"
          size="icon-sm"
          className="h-[26px] w-[26px] rounded-[var(--tone-radius-sm)] enabled:text-[var(--tone-ink-muted)] enabled:hover:text-[var(--tone-ink)]"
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
        </ToneButton>
        {loading ? (
          <ToneButton
            variant="ghost"
            size="icon-sm"
            className="h-[26px] w-[26px] rounded-[var(--tone-radius-sm)] enabled:text-[var(--tone-ink-muted)] enabled:hover:text-[var(--tone-ink)]"
            disabled={!ready || !tab?.id}
            onClick={onStopLoading}
            aria-label="停止加载"
            title="停止加载"
          >
            <X size={13.5} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" />
          </ToneButton>
        ) : (
          <ToneButton
            variant="ghost"
            size="icon-sm"
            className="h-[26px] w-[26px] rounded-[var(--tone-radius-sm)] enabled:text-[var(--tone-ink-muted)] enabled:hover:text-[var(--tone-ink)]"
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
          </ToneButton>
        )}
      </div>

      {/* Center: Capsule Omnibox */}
      <form
        onSubmit={handleSubmit}
        className={`group/omnibox relative flex h-[28px] items-center gap-1.5 rounded-full border border-[var(--tone-border-control-soft)] bg-[var(--tone-bg-input)] pr-1.5 pl-1 shadow-[var(--tone-input-trough)] transition-[border-color,background-color,box-shadow] duration-[var(--tone-dur-micro)] ${
          isFullMode ? "mx-auto max-w-[680px] flex-1" : "min-w-[96px] flex-1"
        } ${
          addressFocused
            ? "!border-[var(--tone-control-accent)] shadow-[var(--tone-shadow-input-focus)]"
            : "hover:!border-[var(--tone-border-control)]"
        }`}
      >
        <BrowserSitePopover
          tab={tab}
          ready={ready}
          isOffline={isOffline}
          onOpenPrivacySettings={() => onOpenBrowserSettings("privacy")}
          onNotify={onNotify}
        />

        <div className="relative flex h-full min-w-0 flex-1 items-center">
          {formattedUrl && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 flex min-w-0 items-center overflow-hidden text-xs"
            >
              <span className="max-w-[65%] shrink-0 truncate font-medium text-[var(--tone-ink)]">
                {formattedUrl.host}
              </span>
              {formattedUrl.rest && (
                <span className="truncate text-[var(--tone-ink-faint)]">{formattedUrl.rest}</span>
              )}
            </div>
          )}
          <ToneInput
            ref={inputRef}
            type="text"
            size="sm"
            surface="ghost"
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
            wrapperClassName="h-full min-w-0 flex-1"
            className={`h-full w-full min-w-0 border-0 bg-transparent px-0 text-xs shadow-none placeholder:text-[var(--tone-ink-faint)] focus-visible:shadow-none focus-visible:ring-0 ${
              formattedUrl ? "text-transparent caret-transparent" : "text-[var(--tone-ink)]"
            }`}
          />
        </div>

        {/* Inline zoom reset pill — only surfaced when zoom !== 100% */}
        {zoomPercent !== 100 && (
          <ToneButton
            variant="ghost"
            size="xs"
            onClick={onResetZoom}
            aria-label={`当前缩放 ${zoomPercent}%，点击重置至 100%`}
            title="点击重置缩放至 100%"
            className="tone-tabular h-5 shrink-0 rounded-full px-1.5 font-sans text-xs font-medium tabular-nums enabled:text-[var(--tone-ink-muted)] enabled:hover:text-[var(--tone-ink)]"
          >
            {zoomPercent}%
          </ToneButton>
        )}
      </form>

      {/* Right: On-demand Downloads + Overflow Menu + Docked Close */}
      <div className="flex flex-none items-center gap-0.5">
        {/* Downloads button surfaces on-demand only while active/unread; otherwise accessed inside ⋯ */}
        <BrowserDownloads
          downloads={downloads}
          ready={ready && !busy}
          onStatus={onNotify}
          open={downloadsOpen}
          onOpenChange={(next) => {
            if (next) setMenuOpen(false);
            setDownloadsOpen(next);
          }}
          hideTriggerWhenIdle
          anchorRef={menuTriggerRef}
        />

        {/* Overflow Menu (⋯) */}
        <TonePopover
          open={menuOpen}
          onOpenChange={(next) => {
            if (next && !ready) return;
            if (next) setDownloadsOpen(false);
            setMenuOpen(next);
          }}
          side="bottom"
          align="end"
          sideOffset={6}
          className="w-[244px] min-w-[244px] p-1.5"
          trigger={
            <ToneButton
              ref={menuTriggerRef}
              variant="ghost"
              size="icon-sm"
              className="h-[26px] w-[26px] rounded-[var(--tone-radius-sm)] enabled:text-[var(--tone-ink-muted)] enabled:hover:text-[var(--tone-ink)] aria-expanded:bg-[var(--tone-bg-active)] aria-expanded:text-[var(--tone-ink)]"
              disabled={!ready}
              aria-label="更多浏览器操作"
              title="更多操作与设置"
              aria-expanded={menuOpen}
            >
              <MoreHorizontal
                size={14}
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
                aria-hidden="true"
              />
            </ToneButton>
          }
        >
          <div
            ref={menuBodyRef}
            role="menu"
            aria-label="更多浏览器操作"
            onKeyDown={handleMenuKeyDown}
            className="space-y-0.5"
          >
            {/* Group 1: Tabs & Layout */}
            <ToneButton
              variant="ghost"
              size="xs"
              role="menuitem"
              className={menuItemClass}
              onClick={() => {
                setMenuOpen(false);
                onNewTab();
              }}
            >
              <span className="inline-flex items-center gap-2">
                <Plus size={13} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                <span>新建标签页</span>
              </span>
              <ToneKbd size="sm" className="shrink-0">
                ⌘T
              </ToneKbd>
            </ToneButton>

            <ToneButton
              variant="ghost"
              size="xs"
              role="menuitem"
              className={menuItemClass}
              onClick={() => {
                setMenuOpen(false);
                onNewIncognitoTab();
              }}
            >
              <span className="inline-flex items-center gap-2">
                <EyeOff size={13} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                <span>新建无痕标签页</span>
              </span>
              <ToneKbd size="sm" className="shrink-0">
                ⌘⇧N
              </ToneKbd>
            </ToneButton>

            <ToneButton
              variant="ghost"
              size="xs"
              role="menuitem"
              className={menuItemClass}
              aria-label={isFullMode ? "与工作区分屏对照" : "全幅展开浏览器"}
              onClick={() => {
                setMenuOpen(false);
                onToggleDisplayMode();
              }}
            >
              <span className="inline-flex items-center gap-2">
                {isFullMode ? (
                  <Columns2 size={13} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                ) : (
                  <Maximize2 size={13} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                )}
                <span>{isFullMode ? "与工作区分屏对照" : "全幅展开浏览器"}</span>
              </span>
            </ToneButton>

            <div className="my-1 border-t border-[var(--tone-border-subtle)]" />

            {/* Group 2: Page, Capture & Tools */}
            <ToneButton
              variant="ghost"
              size="xs"
              role="menuitem"
              className={menuItemClass}
              disabled={!canCaptureFeedback || capturingFeedback}
              aria-label="发给 Claude"
              title="截取当前页面与控制台报错发给 Claude"
              onClick={() => {
                setMenuOpen(false);
                onCaptureFeedback();
              }}
            >
              <span className="inline-flex items-center gap-2">
                <Camera size={13} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                <span>{capturingFeedback ? "正在捕获页面…" : "发给 Claude"}</span>
              </span>
            </ToneButton>

            {copyableUrl && (
              <ToneButton
                variant="ghost"
                size="xs"
                role="menuitem"
                className={menuItemClass}
                onClick={() => {
                  setMenuOpen(false);
                  handleCopyCurrentUrl();
                }}
              >
                <span className="inline-flex items-center gap-2">
                  <Copy size={13} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                  <span>复制当前网址</span>
                </span>
              </ToneButton>
            )}

            {nativeBrowser && (
              <ToneButton
                variant="ghost"
                size="xs"
                role="menuitem"
                className={menuItemClass}
                onClick={() => {
                  setMenuOpen(false);
                  onOpenFind();
                }}
              >
                <span className="inline-flex items-center gap-2">
                  <Search size={13} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                  <span>在网页中查找</span>
                </span>
                <ToneKbd size="sm" className="shrink-0">
                  ⌘F
                </ToneKbd>
              </ToneButton>
            )}

            {/* Compact Zoom Control Row */}
            <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-xs text-[var(--tone-ink)]">
              <span>缩放</span>
              <div className="inline-flex items-center gap-0.5 rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-subtle)] p-0.5">
                <ToneButton
                  variant="ghost"
                  size="icon-sm"
                  onClick={() => onAdjustZoom(-0.1)}
                  disabled={zoom <= 0.5}
                  aria-label="缩小页面"
                  className="h-5 w-6 rounded-[var(--tone-radius-sm)] text-[var(--tone-ink-muted)]"
                >
                  <Minus size={12} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                </ToneButton>
                <ToneButton
                  variant="ghost"
                  size="xs"
                  onClick={onResetZoom}
                  aria-label="重置缩放至 100%"
                  className="tone-tabular h-5 min-w-[44px] rounded-[var(--tone-radius-sm)] px-1 font-sans text-xs text-[var(--tone-ink)] tabular-nums"
                >
                  {zoomPercent}%
                </ToneButton>
                <ToneButton
                  variant="ghost"
                  size="icon-sm"
                  onClick={() => onAdjustZoom(0.1)}
                  disabled={zoom >= 2}
                  aria-label="放大页面"
                  className="h-5 w-6 rounded-[var(--tone-radius-sm)] text-[var(--tone-ink-muted)]"
                >
                  <Plus size={12} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                </ToneButton>
              </div>
            </div>

            <ToneButton
              variant="ghost"
              size="xs"
              role="menuitem"
              className={menuItemClass}
              onClick={() => {
                setMenuOpen(false);
                setDownloadsOpen(true);
              }}
            >
              <span className="inline-flex items-center gap-2">
                <ArrowDownToLine size={13} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                <span>查看下载</span>
              </span>
              {hasFailedDownload && (
                <AlertCircle
                  size={13}
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                  className="shrink-0 text-[var(--tone-danger)]"
                  aria-hidden="true"
                />
              )}
            </ToneButton>

            {(secureLoginActive ? onCloseSecureLogin : onOpenSecureLogin) && (
              <ToneButton
                variant="ghost"
                size="xs"
                role="menuitem"
                className={menuItemClass}
                disabled={secureLoginBusy || (!secureLoginActive && isOffline)}
                onClick={() => {
                  setMenuOpen(false);
                  if (secureLoginActive) {
                    onCloseSecureLogin?.();
                  } else {
                    onOpenSecureLogin?.();
                  }
                }}
              >
                <span className="inline-flex items-center gap-2">
                  <ShieldCheck size={13} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                  <span>{secureLoginActive ? "返回日常浏览器" : "安全登录舱"}</span>
                </span>
              </ToneButton>
            )}

            {nativeBrowser && (
              <ToneButton
                variant="ghost"
                size="xs"
                role="menuitem"
                className={menuItemClass}
                onClick={() => {
                  setMenuOpen(false);
                  onOpenDevTools();
                }}
              >
                <span className="inline-flex items-center gap-2">
                  <SquareCode size={13} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                  <span>开发者工具</span>
                </span>
                <ToneKbd size="sm" className="shrink-0">
                  ⌥⌘I
                </ToneKbd>
              </ToneButton>
            )}

            <div className="my-1 border-t border-[var(--tone-border-subtle)]" />

            {/* Group 3: Privacy & Settings */}
            <ToneButton
              variant="ghost"
              size="xs"
              role="menuitem"
              className={menuItemClass}
              onClick={() => {
                setMenuOpen(false);
                onOpenBrowserSettings("privacy");
              }}
            >
              <span className="inline-flex items-center gap-2">
                <Cookie size={13} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                <span>Cookie 与网站数据</span>
              </span>
            </ToneButton>

            <ToneButton
              variant="ghost"
              size="xs"
              role="menuitem"
              className={menuItemClass}
              onClick={() => {
                setMenuOpen(false);
                onOpenBrowserSettings("extensions");
              }}
            >
              <span className="inline-flex items-center gap-2">
                <Puzzle size={13} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                <span>扩展程序管理</span>
              </span>
            </ToneButton>

            <ToneButton
              variant="ghost"
              size="xs"
              role="menuitem"
              className={menuItemClass}
              onClick={() => {
                setMenuOpen(false);
                onOpenBrowserSettings("general");
              }}
            >
              <span className="inline-flex items-center gap-2">
                <SlidersHorizontal size={13} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                <span>浏览器设置</span>
              </span>
            </ToneButton>
          </div>
        </TonePopover>

        {/* Docked-mode Close Drawer button */}
        {!isFullMode && (
          <ToneButton
            variant="ghost"
            size="icon-sm"
            className="h-[26px] w-[26px] rounded-[var(--tone-radius-sm)] enabled:text-[var(--tone-ink-muted)] enabled:hover:text-[var(--tone-ink)]"
            onClick={onCloseDrawer}
            aria-label="关闭浏览器抽屉"
            title="收起右侧分屏（标签保留在顶栏）"
          >
            <X size={13.5} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" />
          </ToneButton>
        )}
      </div>

      {/* Smooth Progress Indicator */}
      {loading && (
        <span
          aria-hidden="true"
          className="browser-loading-bar pointer-events-none absolute inset-x-0 bottom-0 h-[2px] overflow-hidden bg-[var(--tone-accent)]/15"
        >
          <span className="block h-full w-1/3 animate-[browser-progress_1.15s_ease-in-out_infinite] rounded-full bg-[var(--tone-accent)]" />
        </span>
      )}
    </ToneGlassBar>
  );
}
