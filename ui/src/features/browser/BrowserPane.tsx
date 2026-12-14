import {
  ChevronDown,
  ChevronUp,
  EyeOff,
  Plus,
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
import { writeClipboard } from "../../api";
import type { DownloadItem } from "../../browser-downloads";
import {
  TONE_ICON_STROKE,
  ToneAlert,
  ToneButton,
  ToneEmptyState,
  ToneInput,
} from "../../components/tone";
import { MOTION_EASE, m } from "../../motion";
import {
  getIsolatedBrowserStatus,
  getNativeBrowserBridge,
  type IsolatedChromeStatus,
  openUrlInIsolatedChrome,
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
  onBlockedChange: (blocked: boolean) => void;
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
  onResizePointerDown: (event: ReactPointerEvent<HTMLHRElement>) => void;
  onResizePointerMove: (event: ReactPointerEvent<HTMLHRElement>) => void;
  onResizePointerEnd: (event: ReactPointerEvent<HTMLHRElement>) => void;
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
  onResizePointerDown,
  onResizePointerMove,
  onResizePointerEnd,
  onResizeReset,
  onSyncSize,
  setRemoteRef,
}: BrowserPaneProps) {
  const isFullMode = displayMode === "full";
  const currentUrl = (activeTab?.url || "").trim();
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

  const [isolatedStatus, setIsolatedStatus] = useState<IsolatedChromeStatus | null>(null);

  useEffect(() => {
    if (!nativeBrowser || !visible) return undefined;
    let active = true;
    void getIsolatedBrowserStatus().then((status) => {
      if (active && status) {
        setIsolatedStatus(status);
      }
    });
    return () => {
      active = false;
    };
  }, [nativeBrowser, visible]);

  useEffect(() => {
    if (!nativeBrowser) return undefined;
    const bridge = getNativeBrowserBridge();
    if (!bridge?.onStateChange) return undefined;
    return bridge.onStateChange((event) => {
      if (event.type === "isolated-chrome-fallback") {
        const name = event.browserName || "外部浏览器";
        if (event.reusedWindow && event.url) {
          void writeClipboard(event.url).catch(() => {});
          onNotify(`当前账号的隔离 ${name} 已在运行并已前置，网址已复制到剪贴板，可直接粘贴访问`);
        } else {
          onNotify(`Google 拦截了内置登录，已自动改用当前账号的隔离 ${name} 打开`);
        }
      } else if (event.type === "isolated-chrome-unavailable") {
        onNotify(
          "Google 拦截了内置登录，且本机未检测到 Chrome / Brave / Edge / Firefox；请改用邮箱/密码登录，或安装上述任意浏览器后重试",
        );
      } else if (event.type === "isolated-chrome-error" && event.message) {
        onNotify(event.message);
      }
    });
  }, [nativeBrowser, onNotify]);

  const detectedExternalBrowserName = isolatedStatus?.available
    ? isolatedStatus.browserName || "外部浏览器"
    : "";

  const handleOpenInIsolatedChrome = (overrideUrl?: string) => {
    const candidate = (overrideUrl ?? currentUrl).trim();
    const targetUrl =
      candidate && candidate !== "about:blank" && /^https?:\/\//i.test(candidate)
        ? candidate
        : undefined;
    void openUrlInIsolatedChrome(targetUrl)
      .then((res) => {
        const name = res?.browser_name || detectedExternalBrowserName || "外部浏览器";
        if (res?.reused_window && res?.url) {
          void writeClipboard(res.url).catch(() => {});
          onNotify(`当前账号的隔离 ${name} 已在运行并已前置，网址已复制到剪贴板，可直接粘贴访问`);
        } else {
          onNotify(`已在当前账号的隔离 ${name} 中打开`);
        }
      })
      .catch((error) => {
        onNotify(error instanceof Error ? error.message : String(error));
      });
  };
  const showStartPage = Boolean(
    ready &&
    !showOfflineOverlay &&
    !activeTab?.login &&
    (!currentUrl || currentUrl === "about:blank"),
  );

  const webViewportVisible = Boolean(
    visible && !settingsOpen && ready && !showOfflineOverlay && !showStartPage,
  );
  const webViewportFocused = Boolean(webViewportVisible && !findOpen);

  return (
    <m.aside
      key="ide-browser-drawer"
      initial={isFullMode ? { opacity: 0.92 } : { opacity: 0, width: 0 }}
      animate={isFullMode ? { opacity: 1, width: "100%" } : { opacity: 1, width: drawerWidth }}
      exit={isFullMode ? { opacity: 0 } : { opacity: 0, width: 0 }}
      transition={isResizing ? { duration: 0 } : { duration: 0.18, ease: MOTION_EASE }}
      onAnimationComplete={onSyncSize}
      data-display-mode={displayMode}
      className={`ide-browser-drawer ide-browser-pane @container/drawer relative flex min-h-0 flex-col overflow-hidden rounded-xl border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] ${
        isFullMode ? "w-full max-w-none min-w-0 flex-1" : "max-w-[75%] flex-none"
      }`}
      aria-label={isFullMode ? "安全隔离浏览器" : "安全隔离浏览器抽屉"}
    >
      {/* Left-edge drag handle in split/docked mode */}
      {!isFullMode && (
        <hr
          aria-orientation="vertical"
          aria-label="调整浏览器抽屉宽度"
          title="拖动调整宽度，双击恢复默认"
          onPointerDown={onResizePointerDown}
          onPointerMove={onResizePointerMove}
          onPointerUp={onResizePointerEnd}
          onPointerCancel={onResizePointerEnd}
          onDoubleClick={onResizeReset}
          className={`group/resize absolute inset-y-0 left-0 z-30 m-0 h-full w-1.5 cursor-col-resize touch-none border-0 transition-colors ${
            isResizing
              ? "bg-[var(--tone-accent)]/50"
              : "bg-transparent hover:bg-[var(--tone-accent)]/35"
          }`}
        />
      )}

      {/* Primary Browser Toolbar */}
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
        isolatedBrowserName={detectedExternalBrowserName}
        onOpenInIsolatedChrome={nativeBrowser ? () => handleOpenInIsolatedChrome() : undefined}
        onToggleDisplayMode={onToggleDisplayMode}
        onNewTab={onNewTab}
        onNewIncognitoTab={onNewIncognitoTab}
        onOpenBrowserSettings={onOpenBrowserSettings}
        onCloseDrawer={onCloseDrawer}
        onNotify={onNotify}
      />

      {/* In-Page Find Bar */}
      {nativeBrowser && findOpen && (
        <form
          className="flex flex-none items-center gap-1.5 border-b border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-3 py-1.5"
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
      {nativeBrowser && failClosedBlocked && !showOfflineOverlay && (
        <ToneAlert
          tone="warning"
          className="flex-none items-center rounded-none border-x-0 border-t-0 px-3 py-1.5 text-xs"
          action={
            <ToneButton
              variant="ghost"
              size="xs"
              className="h-6 shrink-0 px-2.5 text-xs text-[var(--tone-ink)]"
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
        >
          <span className="truncate">外网直连已阻断，当前页面需要通过代理隧道访问</span>
        </ToneAlert>
      )}

      {/* Google Sign-In embedded rejection fallback */}
      {nativeBrowser && isGoogleSignInRejected && !failClosedBlocked && !showOfflineOverlay && (
        <ToneAlert
          tone="info"
          className="flex-none items-center rounded-none border-x-0 border-t-0 px-3 py-1.5 text-xs"
          action={
            isolatedStatus?.available !== false ? (
              <ToneButton
                variant="ghost"
                size="xs"
                className="h-6 shrink-0 px-2.5 text-xs text-[var(--tone-ink)]"
                onClick={() => handleOpenInIsolatedChrome("https://accounts.google.com/")}
              >
                {detectedExternalBrowserName
                  ? `用隔离 ${detectedExternalBrowserName} 打开`
                  : "用隔离浏览器打开"}
              </ToneButton>
            ) : undefined
          }
        >
          <span className="truncate">
            {isolatedStatus?.available === false
              ? "Google 拦截了内置登录；本机未检测到 Chrome / Brave / Edge / Firefox（Safari 无法进程隔离代理），请改用邮箱/密码登录或安装上述任意浏览器"
              : `Google 拦截了内置浏览器登录，可改用当前账号的隔离 ${detectedExternalBrowserName || "外部浏览器"} 继续`}
          </span>
        </ToneAlert>
      )}

      {/* Optional Vertical Tabs Sidebar + Main Web Viewport */}
      <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
        {ready && useVerticalTabs && (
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
                    className={`group flex items-center rounded-md transition-colors duration-[60ms] ${
                      isCurrent
                        ? "bg-[var(--tone-bg-surface)] font-medium text-[var(--tone-ink)] shadow-[var(--tone-shadow-xs)]"
                        : "bg-transparent text-[var(--tone-ink-muted)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                    }`}
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={isCurrent}
                      onClick={() => onSelectTab(tab.id)}
                      onAuxClick={(event) => {
                        if (event.button === 1) {
                          event.preventDefault();
                          onCloseTab(tab);
                        }
                      }}
                      className="tone-focus inline-flex min-w-0 flex-1 cursor-[var(--control-cursor,pointer)] items-center gap-2 rounded-md border-0 bg-transparent py-1.5 pr-1 pl-2 text-left text-xs text-inherit"
                      title={tab.title || tab.url}
                    >
                      <BrowserTabFavicon tab={tab} size={13} />
                      <span className="truncate">{tabLabel}</span>
                    </button>
                    <button
                      type="button"
                      className={`tone-focus mr-0.5 inline-flex h-[20px] w-[20px] shrink-0 cursor-[var(--control-cursor,pointer)] items-center justify-center rounded-xs border-0 bg-transparent text-[var(--tone-ink-muted)] transition-opacity duration-[60ms] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)] ${
                        isCurrent
                          ? "opacity-75 hover:opacity-100"
                          : "opacity-0 group-hover:opacity-75 hover:opacity-100 focus-visible:opacity-100"
                      }`}
                      onClick={(event) => {
                        event.stopPropagation();
                        onCloseTab(tab);
                      }}
                      aria-label={`关闭标签页 ${tabLabel}`}
                      title="关闭标签页"
                    >
                      <X size={11} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                    </button>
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
              {nativeBrowser ? (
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

              {showOfflineOverlay && (
                <div
                  role="status"
                  className="absolute inset-0 z-20 flex items-center justify-center bg-[var(--tone-bg)] px-6"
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
