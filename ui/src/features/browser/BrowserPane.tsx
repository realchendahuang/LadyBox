import {
  ChevronDown,
  ChevronUp,
  Columns2,
  EyeOff,
  Maximize2,
  Plus,
  RefreshCw,
  Search,
  ShieldAlert,
  WifiOff,
  X,
} from "lucide-react";
import {
  lazy,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  Suspense,
  useEffect,
  useState,
} from "react";
import type { SecureLoginSource, SecureLoginStatusResponse } from "../../api/secure-login";
import type { DownloadItem } from "../../browser-downloads";
import {
  TONE_ICON_STROKE,
  ToneAlert,
  ToneButton,
  ToneEmptyState,
  ToneGlassBar,
  ToneInput,
  ToneSeparator,
  ToneSpinner,
  ToneStatusIcon,
  useToneMotionMode,
} from "../../components/tone";
import { MOTION_EASE, m, useReducedMotionActive } from "../../motion";
import {
  type FailClosedBlockReason,
  formatFailClosedReasonCopy,
  getNativeBrowserBridge,
  type SecureLoginRecommendReason,
} from "../../native-browser";
import { isImeComposing } from "../../panel-helpers";
import type { BrowserDisplayMode } from "../../stores/ide";
import type { WorkspaceTab } from "../../stores/workspace";
import type { WorkbenchRemoteHandle } from "../../types/workbench";
import { NativeBrowserView } from "../remote/NativeBrowserView";
import { BrowserStartPage } from "./BrowserStartPage";
import { BrowserTabFavicon } from "./BrowserTabFavicon";
import { BrowserToolbar } from "./BrowserToolbar";

const RemoteView = lazy(() =>
  import("../remote/RemoteView").then((mod) => ({ default: mod.RemoteView })),
);

export interface BrowserPaneProps {
  visible: boolean;
  settingsOpen: boolean;
  ready: boolean;
  busy: boolean;
  keyboard: "mac" | "native";
  systemClipboard: boolean;
  nativeBrowser: boolean;
  displayMode: BrowserDisplayMode;
  drawerWidth: number;
  isResizing: boolean;
  useVerticalTabs: boolean;
  tabs: readonly WorkspaceTab[];
  activeTab?: WorkspaceTab;
  address: string;
  onAddressChange: (value: string) => void;
  onSubmitAddress: (address: string) => void;
  canGoBack: boolean;
  canGoForward: boolean;
  loading: boolean;
  zoom: number;
  onZoomChange: (zoom: number) => void;
  onLoadingChange: (loading: boolean) => void;
  failClosedBlocked: boolean;
  failClosedReason?: FailClosedBlockReason;
  onBlockedChange: (
    blocked: boolean,
    detail?: { reason?: FailClosedBlockReason; url?: string },
  ) => void;
  isOffline: boolean;
  setupProxy: boolean;
  showOfflineOverlay: boolean;
  onBypassOffline: () => void;
  downloads?: DownloadItem[];
  findOpen: boolean;
  findQuery: string;
  findInputRef: RefObject<HTMLInputElement | null>;
  onFindQueryChange: (value: string) => void;
  onFindStep: (forward: boolean) => void;
  onCloseFind: () => void;
  onOpenFind: () => void;
  canCaptureFeedback: boolean;
  capturingFeedback: boolean;
  onCaptureFeedback: () => void;
  onBack: () => void;
  onForward: () => void;
  onReload: () => void;
  onStopLoading: () => void;
  onAdjustZoom: (delta: number) => void;
  onResetZoom: () => void;
  onOpenDevTools: () => void;
  onToggleDisplayMode: () => void;
  onSelectTab: (tabId: string) => void;
  onNewTab: () => void;
  onNewIncognitoTab: () => void;
  onCloseTab: (tab: WorkspaceTab) => void;
  onOpenBrowserSettings: (section?: string) => void;
  onCloseDrawer: () => void;
  onConfigureProxy?: () => void;
  onOpenSafety?: () => void;
  onOpenSettings: () => void;
  onNotify: (message: string) => void;
  onFallbackClipboard: (text: string, message: string) => void;
  secureLoginState?: SecureLoginStatusResponse;
  secureLoginBusy?: boolean;
  onOpenSecureLogin?: (url?: string, source?: SecureLoginSource, accountId?: string) => void;
  onCloseSecureLogin?: () => void;
  onResizePointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
  onResizePointerMove: (event: ReactPointerEvent<HTMLElement>) => void;
  onResizePointerEnd: (event: ReactPointerEvent<HTMLElement>) => void;
  onResizeReset: () => void;
  onSyncSize: () => void;
  setRemoteRef: (handle: WorkbenchRemoteHandle | null) => void;
}

/**
 * Unified isolated browser pane supporting both full-stage view (`displayMode === "full"`)
 * and resizable right-side split view (`displayMode === "docked"`).
 */
export function BrowserPane({
  visible,
  settingsOpen,
  ready,
  busy,
  keyboard,
  systemClipboard,
  nativeBrowser,
  displayMode,
  drawerWidth,
  isResizing,
  useVerticalTabs,
  tabs,
  activeTab,
  address,
  onAddressChange,
  onSubmitAddress,
  canGoBack,
  canGoForward,
  loading,
  zoom,
  onZoomChange,
  onLoadingChange,
  failClosedBlocked,
  failClosedReason,
  onBlockedChange,
  isOffline,
  setupProxy,
  showOfflineOverlay,
  onBypassOffline,
  downloads,
  findOpen,
  findQuery,
  findInputRef,
  onFindQueryChange,
  onFindStep,
  onCloseFind,
  onOpenFind,
  canCaptureFeedback,
  capturingFeedback,
  onCaptureFeedback,
  onBack,
  onForward,
  onReload,
  onStopLoading,
  onAdjustZoom,
  onResetZoom,
  onOpenDevTools,
  onToggleDisplayMode,
  onSelectTab,
  onNewTab,
  onNewIncognitoTab,
  onCloseTab,
  onOpenBrowserSettings,
  onCloseDrawer,
  onConfigureProxy,
  onOpenSafety,
  onOpenSettings,
  onNotify,
  onFallbackClipboard,
  secureLoginState,
  secureLoginBusy = false,
  onOpenSecureLogin,
  onCloseSecureLogin,
  onResizePointerDown,
  onResizePointerMove,
  onResizePointerEnd,
  onResizeReset,
  onSyncSize,
  setRemoteRef,
}: BrowserPaneProps) {
  const reducedMotion = useReducedMotionActive();
  const isFullMode = displayMode === "full";
  const currentUrl = (activeTab?.url || "").trim();
  const secureLoginActive = Boolean(secureLoginState?.active);
  const secureLoginPhase = secureLoginState?.phase ?? "idle";
  const isGoogleSignInRejected = (() => {
    if (!currentUrl) return false;
    try {
      const parsed = new URL(currentUrl);
      const host = parsed.hostname.toLowerCase();
      return (
        (host === "accounts.google.com" || host.endsWith(".accounts.google.com")) &&
        parsed.pathname.toLowerCase().includes("/signin/rejected")
      );
    } catch {
      return false;
    }
  })();

  const [recommendedSecureLogin, setRecommendedSecureLogin] = useState<{
    url?: string;
    accountId?: string;
    reason?: SecureLoginRecommendReason;
  } | null>(null);
  const [dismissedRejectedUrl, setDismissedRejectedUrl] = useState("");

  useEffect(() => {
    if (!nativeBrowser) return undefined;
    const bridge = getNativeBrowserBridge();
    if (!bridge?.onStateChange) return undefined;
    return bridge.onStateChange((event) => {
      if (event.type === "secure-login-recommended") {
        setRecommendedSecureLogin({
          url: typeof event.url === "string" ? event.url : undefined,
          accountId: typeof event.accountId === "string" ? event.accountId : undefined,
          reason: event.reason,
        });
      }
    });
  }, [nativeBrowser]);

  useEffect(() => {
    if (secureLoginActive) {
      setRecommendedSecureLogin(null);
    }
  }, [secureLoginActive]);

  useEffect(() => {
    void activeTab?.id;
    setRecommendedSecureLogin(null);
  }, [activeTab?.id]);

  const resolveSecureLoginUrl = (overrideUrl?: string) => {
    const candidate = (overrideUrl ?? currentUrl).trim();
    return candidate && candidate !== "about:blank" && /^https?:\/\//i.test(candidate)
      ? candidate
      : undefined;
  };

  const activeRecommendation =
    !secureLoginActive && !failClosedBlocked && !showOfflineOverlay
      ? (recommendedSecureLogin ??
        (nativeBrowser && isGoogleSignInRejected && dismissedRejectedUrl !== currentUrl
          ? {
              url: currentUrl || "https://accounts.google.com/",
              reason: "google_signin_rejected" as const,
            }
          : null))
      : null;

  const secureLoginStatusText = (() => {
    if (secureLoginPhase === "installing") {
      return secureLoginState?.message || "正在准备安全登录舱…";
    }
    if (secureLoginPhase === "starting") {
      return secureLoginState?.message || "正在准备安全登录舱…";
    }
    if (secureLoginPhase === "error") {
      return "安全登录舱启动失败";
    }
    if (secureLoginState?.oauth_completed) {
      return "授权已完成";
    }
    return "虚拟机安全登录舱";
  })();

  const motionMode = useToneMotionMode();
  const secureLoginPending = secureLoginPhase === "installing" || secureLoginPhase === "starting";
  const secureLoginStatusTone = secureLoginPhase === "error" ? "destructive" : "success";

  const showStartPage = Boolean(
    !secureLoginActive &&
    ready &&
    !showOfflineOverlay &&
    !activeTab?.login &&
    (!currentUrl || currentUrl === "about:blank"),
  );

  const webViewportVisible = Boolean(
    visible &&
    !settingsOpen &&
    ready &&
    !secureLoginActive &&
    !showOfflineOverlay &&
    !showStartPage,
  );
  const webViewportFocused = Boolean(webViewportVisible && !findOpen);
  const secureLoginViewportVisible = Boolean(
    visible && !settingsOpen && ready && secureLoginActive && secureLoginPhase === "ready",
  );
  const secureLoginViewportFocused = secureLoginViewportVisible;

  return (
    <m.aside
      key="ide-browser-drawer"
      initial={isFullMode ? { opacity: 0.92 } : { opacity: 0, width: 0 }}
      animate={isFullMode ? { opacity: 1, width: "100%" } : { opacity: 1, width: drawerWidth }}
      exit={isFullMode ? { opacity: 0 } : { opacity: 0, width: 0 }}
      transition={isResizing ? { duration: 0 } : { duration: 0.18, ease: MOTION_EASE }}
      onAnimationComplete={onSyncSize}
      data-display-mode={displayMode}
      className={`ide-browser-drawer ide-browser-pane @container/drawer relative flex min-h-0 flex-col overflow-hidden rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] ${
        isFullMode ? "w-full max-w-none min-w-0 flex-1" : "max-w-[75%] flex-none"
      }`}
      aria-label={isFullMode ? "安全隔离浏览器" : "安全隔离浏览器抽屉"}
    >
      {/* Left-edge drag handle in split/docked mode */}
      {!isFullMode && (
        <ToneSeparator
          orientation="vertical"
          aria-label="调整浏览器抽屉宽度"
          title="拖动调整宽度，双击恢复默认"
          onPointerDown={onResizePointerDown}
          onPointerMove={onResizePointerMove}
          onPointerUp={onResizePointerEnd}
          onPointerCancel={onResizePointerEnd}
          onDoubleClick={onResizeReset}
          className={`group/resize tone-focus absolute inset-y-0 left-0 z-tone-sticky m-0 h-full !w-1.5 cursor-col-resize touch-none border-0 transition-colors ${
            isResizing
              ? "!bg-[var(--tone-accent)]/50"
              : "!bg-transparent hover:!bg-[var(--tone-accent)]/35"
          }`}
        />
      )}

      {/* Primary Browser Toolbar or Minimal Secure Login Pod Status Bar */}
      {secureLoginActive ? (
        <ToneGlassBar
          as="div"
          edge="bottom"
          data-testid="secure-login-status-bar"
          className="relative flex h-[40px] min-h-[40px] min-w-0 flex-none items-center justify-between gap-2 overflow-hidden px-3"
        >
          <div className="flex min-w-0 items-center gap-2">
            {secureLoginPending ? (
              <ToneSpinner
                size={12}
                animated={!reducedMotion && motionMode === "normal"}
                className="text-[var(--tone-warning)]"
              />
            ) : (
              <ToneStatusIcon tone={secureLoginStatusTone} size={12} />
            )}
            <span className="truncate text-xs font-medium text-[var(--tone-ink)]">
              {secureLoginStatusText}
            </span>
          </div>
          <div className="flex flex-none items-center gap-1">
            {onCloseSecureLogin && (
              <ToneButton
                variant={secureLoginState?.oauth_completed ? "primary" : "ghost"}
                size="xs"
                className="h-6 shrink-0 px-2.5 text-xs"
                disabled={secureLoginBusy}
                onClick={onCloseSecureLogin}
              >
                返回日常浏览器
              </ToneButton>
            )}
            <ToneButton
              variant="ghost"
              size="icon-sm"
              className="h-[26px] w-[26px] rounded-[var(--tone-radius-sm)] enabled:text-[var(--tone-ink-muted)] enabled:hover:text-[var(--tone-ink)]"
              onClick={onToggleDisplayMode}
              aria-label={isFullMode ? "与工作区分屏对照" : "全幅展开浏览器"}
              title={isFullMode ? "与工作区分屏对照" : "全幅展开浏览器"}
            >
              {isFullMode ? (
                <Columns2 size={13.5} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
              ) : (
                <Maximize2 size={13.5} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
              )}
            </ToneButton>
            {!isFullMode && (
              <ToneButton
                variant="ghost"
                size="icon-sm"
                className="h-[26px] w-[26px] rounded-[var(--tone-radius-sm)] enabled:text-[var(--tone-ink-muted)] enabled:hover:text-[var(--tone-ink)]"
                onClick={onCloseDrawer}
                aria-label="关闭浏览器抽屉"
                title="收起右侧分屏"
              >
                <X
                  size={13.5}
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                  aria-hidden="true"
                />
              </ToneButton>
            )}
          </div>
        </ToneGlassBar>
      ) : (
        <BrowserToolbar
          tab={activeTab}
          address={address}
          onAddressChange={onAddressChange}
          onSubmitAddress={onSubmitAddress}
          ready={ready}
          busy={busy}
          loading={loading}
          canGoBack={canGoBack}
          canGoForward={canGoForward}
          isOffline={isOffline}
          nativeBrowser={nativeBrowser}
          displayMode={displayMode}
          zoom={zoom}
          downloads={downloads}
          canCaptureFeedback={canCaptureFeedback}
          capturingFeedback={capturingFeedback}
          onBack={onBack}
          onForward={onForward}
          onReload={onReload}
          onStopLoading={onStopLoading}
          onCaptureFeedback={onCaptureFeedback}
          onAdjustZoom={onAdjustZoom}
          onResetZoom={onResetZoom}
          onOpenFind={onOpenFind}
          onOpenDevTools={onOpenDevTools}
          secureLoginActive={secureLoginActive}
          secureLoginBusy={secureLoginBusy}
          onOpenSecureLogin={
            onOpenSecureLogin
              ? () => onOpenSecureLogin(resolveSecureLoginUrl(), "manual")
              : undefined
          }
          onCloseSecureLogin={onCloseSecureLogin}
          onToggleDisplayMode={onToggleDisplayMode}
          onNewTab={onNewTab}
          onNewIncognitoTab={onNewIncognitoTab}
          onOpenBrowserSettings={onOpenBrowserSettings}
          onCloseDrawer={onCloseDrawer}
          onNotify={onNotify}
        />
      )}

      {/* In-Page Find Bar */}
      {!secureLoginActive && nativeBrowser && findOpen && (
        <form
          className="flex flex-none items-center gap-1.5 bg-[var(--tone-bg-subtle)] px-3 py-1.5"
          aria-label="页内查找"
          onSubmit={(event) => event.preventDefault()}
        >
          <ToneInput
            ref={findInputRef}
            type="text"
            size="sm"
            surface="ghost"
            leadingIcon={<Search size={12.5} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />}
            value={findQuery}
            aria-label="查找网页内容"
            placeholder="在网页中查找…"
            wrapperClassName="min-w-0 flex-1"
            className="h-6 pl-8 text-xs"
            onChange={(event) => onFindQueryChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && !isImeComposing(event)) {
                event.preventDefault();
                event.stopPropagation();
                onCloseFind();
              } else if (event.key === "Enter" && !isImeComposing(event)) {
                event.preventDefault();
                if (findQuery.trim()) {
                  onFindStep(!event.shiftKey);
                }
              }
            }}
          />
          <ToneButton
            variant="ghost"
            size="icon-sm"
            className="h-[22px] w-[22px] text-[var(--tone-ink-muted)]"
            disabled={!findQuery.trim()}
            onClick={() => onFindStep(false)}
            aria-label="上一个匹配"
            title="上一个"
          >
            <ChevronUp size={12.5} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
          </ToneButton>
          <ToneButton
            variant="ghost"
            size="icon-sm"
            className="h-[22px] w-[22px] text-[var(--tone-ink-muted)]"
            disabled={!findQuery.trim()}
            onClick={() => onFindStep(true)}
            aria-label="下一个匹配"
            title="下一个"
          >
            <ChevronDown size={12.5} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
          </ToneButton>
          <ToneButton
            variant="ghost"
            size="icon-sm"
            className="h-[22px] w-[22px] text-[var(--tone-ink-muted)]"
            onClick={onCloseFind}
            aria-label="关闭页内查找"
            title="关闭查找"
          >
            <X size={12} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
          </ToneButton>
        </form>
      )}

      {/* Fail-closed egress notice */}
      {!secureLoginActive &&
        nativeBrowser &&
        failClosedBlocked &&
        !showOfflineOverlay &&
        (() => {
          const blockCopy = formatFailClosedReasonCopy(failClosedReason);
          return (
            <ToneAlert
              tone={blockCopy.tone}
              className="flex-none items-center rounded-none border-0 bg-[var(--tone-bg-subtle)] px-3 py-1.5 text-xs"
              action={
                blockCopy.actionKind === "dismiss" ? (
                  <ToneButton
                    variant="ghost"
                    size="xs"
                    className="h-6 shrink-0 px-2.5 text-xs text-[var(--tone-ink)]"
                    onClick={() => onBlockedChange(false)}
                  >
                    知道了
                  </ToneButton>
                ) : (
                  <ToneButton
                    variant="ghost"
                    size="xs"
                    className="h-6 shrink-0 px-2.5 text-xs text-[var(--tone-ink)]"
                    onClick={() => {
                      if (blockCopy.actionKind === "proxy_or_safety" && setupProxy) {
                        (onConfigureProxy ?? onOpenSettings)();
                      } else {
                        (onOpenSafety ?? onOpenSettings)();
                      }
                    }}
                  >
                    {blockCopy.actionKind === "proxy_or_safety" && setupProxy
                      ? "去配置代理"
                      : "查看网络检查"}
                  </ToneButton>
                )
              }
            >
              <span className="truncate">{blockCopy.message}</span>
            </ToneAlert>
          );
        })()}

      {/* Minimal Secure Login Pod recommendation bar */}
      {activeRecommendation && onOpenSecureLogin && (
        <div
          role="status"
          data-testid="secure-login-recommend-bar"
          className="flex flex-none items-center justify-between gap-2 border-b border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-3 py-1.5 text-xs"
        >
          <span className="truncate text-[var(--tone-ink)]">
            {activeRecommendation.reason === "google_signin_rejected"
              ? "Google 拦截了内置登录，请在虚拟机安全登录舱继续"
              : "当前登录建议使用虚拟机安全登录舱"}
          </span>
          <div className="flex flex-none items-center gap-1">
            <ToneButton
              variant="primary"
              size="xs"
              className="h-6 shrink-0 px-2.5 text-xs"
              disabled={isOffline || secureLoginBusy}
              onClick={() => {
                const targetUrl = resolveSecureLoginUrl(activeRecommendation.url);
                setRecommendedSecureLogin(null);
                onOpenSecureLogin(targetUrl, "google_fallback", activeRecommendation.accountId);
              }}
            >
              在虚拟机安全登录舱打开
            </ToneButton>
            <ToneButton
              variant="ghost"
              size="icon-sm"
              className="h-[22px] w-[22px] text-[var(--tone-ink-muted)]"
              onClick={() => {
                setRecommendedSecureLogin(null);
                if (isGoogleSignInRejected && currentUrl) {
                  setDismissedRejectedUrl(currentUrl);
                }
              }}
              aria-label="关闭安全登录舱提示"
              title="关闭提示"
            >
              <X size={12} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
            </ToneButton>
          </div>
        </div>
      )}

      {/* Optional Vertical Tabs Sidebar + Main Web Viewport */}
      <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
        {!secureLoginActive && ready && useVerticalTabs && (
          <div className="flex min-h-0 w-[184px] flex-none flex-col border-r border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)]">
            <div
              role="tablist"
              aria-orientation="vertical"
              aria-label="侧边浏览器标签页"
              className="tone-scrollbar min-h-0 flex-1 space-y-0.5 overflow-y-auto p-1.5"
            >
              {tabs.map((tab) => {
                const isCurrent = tab.id === activeTab?.id;
                const tabLabel =
                  tab.title && tab.title !== "about:blank"
                    ? tab.title
                    : tab.url && tab.url !== "about:blank"
                      ? tab.url
                      : "新标签页";
                return (
                  <div
                    key={tab.id}
                    role="presentation"
                    className={`group flex items-center rounded-[var(--tone-radius-sm)] transition-colors duration-[60ms] ${
                      isCurrent
                        ? "bg-[var(--tone-bg-surface)] font-medium text-[var(--tone-ink)] shadow-[var(--tone-shadow-xs)]"
                        : "bg-transparent text-[var(--tone-ink-muted)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                    }`}
                  >
                    <ToneButton
                      variant="ghost"
                      size="xs"
                      role="tab"
                      aria-selected={isCurrent}
                      onClick={() => onSelectTab(tab.id)}
                      onAuxClick={(event) => {
                        if (event.button === 1) {
                          event.preventDefault();
                          onCloseTab(tab);
                        }
                      }}
                      className="font-inherit h-auto min-w-0 flex-1 justify-start gap-2 rounded-[var(--tone-radius-sm)] py-1.5 pr-1 pl-2 text-left text-xs text-inherit hover:bg-transparent"
                      title={tab.title || tab.url}
                    >
                      <BrowserTabFavicon tab={tab} size={13} />
                      <span className="truncate">{tabLabel}</span>
                    </ToneButton>
                    <ToneButton
                      variant="ghost"
                      size="icon-sm"
                      className={`mr-0.5 h-[20px] w-[20px] shrink-0 rounded-[var(--tone-radius-sm)] text-[var(--tone-ink-muted)] transition-opacity duration-[60ms] hover:text-[var(--tone-ink)] ${
                        isCurrent
                          ? "opacity-100"
                          : "tone-hover-reveal opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100"
                      }`}
                      onClick={(event) => {
                        event.stopPropagation();
                        onCloseTab(tab);
                      }}
                      aria-label={`关闭标签页 ${tabLabel}`}
                      title="关闭标签页"
                    >
                      <X size={11} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                    </ToneButton>
                  </div>
                );
              })}
            </div>
            <div className="flex flex-none items-center gap-1 border-t border-[var(--tone-border-subtle)] p-1.5">
              <ToneButton
                variant="ghost"
                size="xs"
                className="h-7 flex-1 justify-start px-2 text-xs text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
                onClick={onNewTab}
                aria-label="新建标签页"
                title="新建标签页 ⌘T"
              >
                <Plus size={12} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                <span>新建标签</span>
              </ToneButton>
              <ToneButton
                variant="ghost"
                size="icon-sm"
                className="h-7 w-7 shrink-0 text-[var(--tone-ink-muted)]"
                onClick={onNewIncognitoTab}
                aria-label="新建无痕标签页"
                title="新建无痕标签页 ⌘⇧N"
              >
                <EyeOff size={12.5} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
              </ToneButton>
            </div>
          </div>
        )}

        {/* Viewport Stage */}
        <div className="relative min-h-0 min-w-0 flex-1 overflow-hidden bg-transparent">
          {ready ? (
            <>
              {secureLoginActive ? (
                secureLoginPhase === "ready" ? (
                  <Suspense fallback={null}>
                    <RemoteView
                      key="secure-login-remote"
                      ref={setRemoteRef}
                      visible={secureLoginViewportVisible}
                      focused={secureLoginViewportFocused}
                      keyboard={keyboard}
                      systemClipboard={systemClipboard}
                      zoom={1}
                      secureLoginMode
                      resizeEndpoint="/api/browser/secure-login/resize"
                      onStatus={onNotify}
                      onFallback={onFallbackClipboard}
                    />
                  </Suspense>
                ) : secureLoginPhase === "error" ? (
                  <div className="flex h-full items-center justify-center bg-[var(--tone-bg)] px-6">
                    <ToneEmptyState
                      title="安全登录舱启动失败"
                      description={secureLoginState?.message || "无法启动虚拟机安全登录舱"}
                      action={
                        onOpenSecureLogin ? (
                          <ToneButton
                            variant="primary"
                            size="sm"
                            disabled={secureLoginBusy}
                            onClick={() =>
                              onOpenSecureLogin(
                                secureLoginState?.url || resolveSecureLoginUrl(),
                                secureLoginState?.source || "manual",
                                secureLoginState?.account_id || undefined,
                              )
                            }
                          >
                            重试
                          </ToneButton>
                        ) : undefined
                      }
                      secondaryAction={
                        onCloseSecureLogin ? (
                          <ToneButton
                            variant="ghost"
                            size="sm"
                            disabled={secureLoginBusy}
                            onClick={onCloseSecureLogin}
                          >
                            返回日常浏览器
                          </ToneButton>
                        ) : undefined
                      }
                      className="max-w-sm bg-transparent"
                    />
                  </div>
                ) : (
                  <div
                    role="status"
                    className="flex h-full flex-col items-center justify-center gap-2.5 bg-[var(--tone-bg)] px-6 text-xs text-[var(--tone-ink-muted)]"
                  >
                    <RefreshCw
                      size={18}
                      strokeWidth={1.5}
                      className={reducedMotion ? "" : "spin"}
                      aria-hidden="true"
                    />
                    <span>{secureLoginStatusText}</span>
                  </div>
                )
              ) : nativeBrowser ? (
                <NativeBrowserView
                  ref={setRemoteRef}
                  visible={webViewportVisible}
                  focused={webViewportFocused}
                  masked={isResizing}
                  slot={isFullMode ? "main" : "ide-drawer"}
                  borderRadius={0}
                  zoom={zoom}
                  tabId={activeTab?.id}
                  onZoomChange={(nextZoom) =>
                    onZoomChange(Math.max(0.5, Math.min(2, Math.round(nextZoom * 100) / 100)))
                  }
                  onLoadingChange={onLoadingChange}
                  onBlockedChange={onBlockedChange}
                  onStatus={onNotify}
                  onFallback={onFallbackClipboard}
                />
              ) : (
                <Suspense fallback={null}>
                  <RemoteView
                    key="browser-remote"
                    ref={setRemoteRef}
                    visible={webViewportVisible}
                    focused={webViewportFocused}
                    keyboard={keyboard}
                    systemClipboard={systemClipboard}
                    zoom={zoom}
                    tabId={activeTab?.id}
                    onStatus={onNotify}
                    onFallback={onFallbackClipboard}
                  />
                </Suspense>
              )}

              {showStartPage && (
                <BrowserStartPage
                  incognito={Boolean(activeTab?.incognito)}
                  isOffline={isOffline}
                  setupProxy={setupProxy}
                  onNavigate={onSubmitAddress}
                  onConfigureProxy={onConfigureProxy}
                  onOpenSafety={onOpenSafety}
                />
              )}

              {!secureLoginActive && showOfflineOverlay && (
                <div
                  role="status"
                  className="absolute inset-0 z-tone-sticky flex items-center justify-center bg-[var(--tone-bg)] px-6"
                >
                  <ToneEmptyState
                    icon={
                      setupProxy ? (
                        <WifiOff
                          size={19}
                          strokeWidth={TONE_ICON_STROKE}
                          className="text-[var(--tone-accent)]"
                          aria-hidden="true"
                        />
                      ) : (
                        <ShieldAlert
                          size={19}
                          strokeWidth={TONE_ICON_STROKE}
                          className="text-[var(--tone-accent)]"
                          aria-hidden="true"
                        />
                      )
                    }
                    title={setupProxy ? "离线模式" : "外网已关闭"}
                    description={
                      setupProxy
                        ? "当前未配置代理，仅允许访问隔离环境本地端口"
                        : "请先完成安全自检以放行代理出口"
                    }
                    action={
                      <ToneButton
                        variant="primary"
                        size="sm"
                        onClick={() => {
                          if (setupProxy) {
                            (onConfigureProxy ?? onOpenSettings)();
                          } else {
                            (onOpenSafety ?? onOpenSettings)();
                          }
                        }}
                      >
                        {setupProxy ? "去配置代理" : "查看网络检查"}
                      </ToneButton>
                    }
                    secondaryAction={
                      <ToneButton variant="ghost" size="sm" onClick={onBypassOffline}>
                        查看浏览器画面
                      </ToneButton>
                    }
                    className="max-w-sm bg-transparent"
                  />
                </div>
              )}
            </>
          ) : (
            <ToneEmptyState
              compact
              title="浏览器未就绪"
              className="h-full rounded-none bg-transparent"
            />
          )}
        </div>
      </div>
    </m.aside>
  );
}
