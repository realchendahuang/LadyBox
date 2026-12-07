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
import { lazy, type PointerEvent as ReactPointerEvent, type RefObject, Suspense } from "react";
import type { DownloadItem } from "../../browser-downloads";
import { TONE_ICON_STROKE } from "../../components/tone";
import { MOTION_EASE, m } from "../../motion";
import { isImeComposing } from "../../panel-helpers";
import { BTN_ICON, BTN_SM_BASE, BTN_SM_PRIMARY } from "../../panel-ui";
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
      className={`ide-browser-drawer ide-browser-pane border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] @container/drawer relative rounded-xl flex flex-col min-h-0 overflow-hidden ${
        isFullMode ? "flex-1 min-w-0 w-full max-w-none" : "max-w-[75%] flex-none"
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
          className={`group/resize absolute inset-y-0 left-0 z-30 m-0 h-full w-1.5 border-0 cursor-col-resize touch-none transition-colors ${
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
          className="flex items-center gap-1.5 px-3 py-1.5 border-b border-[var(--tone-glass-nested-border)] bg-[var(--tone-glass-nested-bg)] flex-none"
          aria-label="页内查找"
          onSubmit={(event) => event.preventDefault()}
        >
          <Search
            size={12.5}
            strokeWidth={TONE_ICON_STROKE}
            className="text-[var(--tone-ink-muted)] flex-none"
            aria-hidden="true"
          />
          <input
            ref={findInputRef}
            type="text"
            value={findQuery}
            aria-label="查找网页内容"
            placeholder="在网页中查找…"
            className="flex-1 min-w-0 h-[24px] bg-transparent border-0 outline-none text-xs text-[var(--tone-ink)] placeholder:text-[var(--tone-ink-faint)]"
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
          <button
            type="button"
            className={`${BTN_ICON} w-[22px] h-[22px] min-h-[22px] text-[var(--tone-ink-muted)]`}
            disabled={!findQuery.trim()}
            onClick={() => onFindStep(false)}
            aria-label="上一个匹配"
            title="上一个"
          >
            <ChevronUp size={12.5} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={`${BTN_ICON} w-[22px] h-[22px] min-h-[22px] text-[var(--tone-ink-muted)]`}
            disabled={!findQuery.trim()}
            onClick={() => onFindStep(true)}
            aria-label="下一个匹配"
            title="下一个"
          >
            <ChevronDown size={12.5} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={`${BTN_ICON} w-[22px] h-[22px] min-h-[22px] text-[var(--tone-ink-muted)]`}
            onClick={onCloseFind}
            aria-label="关闭页内查找"
            title="关闭查找"
          >
            <X size={12} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
          </button>
        </form>
      )}

      {/* Fail-closed egress notice */}
      {nativeBrowser && failClosedBlocked && !showOfflineOverlay && (
        <div
          role="status"
          className="flex items-center justify-between gap-2 px-3 py-1.5 border-b border-[var(--tone-warning-border)] bg-[var(--tone-warning-soft)] text-xs text-[var(--tone-ink)] flex-none"
        >
          <span className="truncate">外网直连已阻断，当前页面需要通过代理隧道访问</span>
          <button
            type="button"
            className={`${BTN_SM_BASE} h-6 px-2.5 text-[11px] shrink-0`}
            onClick={() => {
              if (setupProxy) {
                (onConfigureProxy ?? onOpenSettings)();
              } else {
                (onOpenSafety ?? onOpenSettings)();
              }
            }}
          >
            {setupProxy ? "去配置代理" : "查看网络检查"}
          </button>
        </div>
      )}

      {/* Optional Vertical Tabs Sidebar + Main Web Viewport */}
      <div className="flex flex-1 min-h-0 min-w-0 overflow-hidden">
        {ready && useVerticalTabs && (
          <div className="w-[184px] flex-none flex flex-col border-r border-[var(--tone-glass-nested-border)] bg-[var(--tone-glass-nested-bg)] min-h-0">
            <div
              role="tablist"
              aria-orientation="vertical"
              aria-label="侧边浏览器标签页"
              className="flex-1 min-h-0 overflow-y-auto tone-scrollbar p-1.5 space-y-0.5"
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
                        ? "tone-glass-pill-active text-[var(--tone-ink)] font-medium"
                        : "bg-transparent border border-transparent text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)] hover:bg-[var(--tone-glass-nested-fill)]"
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
                      className="flex-1 min-w-0 inline-flex items-center gap-2 pl-2 pr-1 py-1.5 text-xs text-inherit bg-transparent border-0 text-left cursor-[var(--control-cursor,pointer)]"
                      title={tab.title || tab.url}
                    >
                      <BrowserTabFavicon tab={tab} size={13} />
                      <span className="truncate">{tabLabel}</span>
                    </button>
                    <button
                      type="button"
                      className={`inline-flex items-center justify-center w-[20px] h-[20px] mr-0.5 rounded-xs border-0 bg-transparent text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)] hover:bg-[var(--tone-bg-hover)] shrink-0 cursor-[var(--control-cursor,pointer)] transition-opacity duration-[60ms] ${
                        isCurrent
                          ? "opacity-75 hover:opacity-100"
                          : "opacity-0 group-hover:opacity-75 focus-visible:opacity-100 hover:opacity-100"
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
            <div className="flex items-center gap-1 p-1.5 border-t border-[var(--tone-border)] flex-none">
              <button
                type="button"
                className={`${BTN_SM_BASE} flex-1 h-7 px-2 text-xs`}
                onClick={onNewTab}
                aria-label="新建标签页"
                title="新建标签页 ⌘T"
              >
                <Plus size={12} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                <span>新建标签</span>
              </button>
              <button
                type="button"
                className={`${BTN_ICON} w-7 h-7 min-h-7 text-[var(--tone-ink-muted)] shrink-0`}
                onClick={onNewIncognitoTab}
                aria-label="新建无痕标签页"
                title="新建无痕标签页 ⌘⇧N"
              >
                <EyeOff size={12.5} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
              </button>
            </div>
          </div>
        )}

        {/* Viewport Stage */}
        <div className="relative flex-1 min-h-0 min-w-0 overflow-hidden bg-transparent">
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
                    visible={visible && !settingsOpen && ready && !showStartPage}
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
                  className="bg-[var(--tone-bg)] absolute inset-0 z-20 flex flex-col items-center justify-center gap-3.5 px-6 text-center"
                >
                  <span className="border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] inline-flex items-center justify-center w-11 h-11 rounded-2xl text-[var(--tone-accent)]">
                    {setupProxy ? (
                      <WifiOff size={19} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                    ) : (
                      <ShieldAlert size={19} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                    )}
                  </span>
                  <div className="space-y-1">
                    <p className="m-0 text-sm font-semibold text-[var(--tone-ink)]">
                      {setupProxy ? "离线模式" : "外网已关闭"}
                    </p>
                    <p className="m-0 text-xs text-[var(--tone-ink-muted)]">
                      {setupProxy
                        ? "当前未配置代理，仅允许访问隔离环境本地端口"
                        : "请先完成安全自检以放行代理出口"}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center justify-center gap-2 pt-0.5">
                    <button
                      type="button"
                      className={`${BTN_SM_PRIMARY} px-3.5`}
                      onClick={() => {
                        if (setupProxy) {
                          (onConfigureProxy ?? onOpenSettings)();
                        } else {
                          (onOpenSafety ?? onOpenSettings)();
                        }
                      }}
                    >
                      {setupProxy ? "去配置代理" : "查看网络检查"}
                    </button>
                    <button
                      type="button"
                      className={`${BTN_SM_BASE} px-3.5`}
                      onClick={onBypassOffline}
                    >
                      查看浏览器画面
                    </button>
                  </div>
                </div>
              )}
            </>
          ) : (
            <div className="h-full flex items-center justify-center text-xs text-[var(--tone-ink-muted)] px-4 text-center">
              浏览器未就绪
            </div>
          )}
        </div>
      </div>
    </m.aside>
  );
}
