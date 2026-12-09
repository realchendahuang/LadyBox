import { Columns2, Copy, EyeOff, Maximize2, Plus, RefreshCw, X, XCircle } from "lucide-react";
import {
  type MouseEvent as ReactMouseEvent,
  type WheelEvent as ReactWheelEvent,
  useEffect,
  useRef,
  useState,
} from "react";
import { BrowserTabFavicon } from "../features/browser/BrowserTabFavicon";
import { BTN_ICON, GLASS_ELEVATED } from "../panel-ui";
import type { BrowserDisplayMode } from "../stores/ide";
import { useNativeOverlayMask } from "../stores/native-overlay";
import type { WorkspaceTab } from "../stores/workspace";
import { TONE_ICON_STROKE, ToneGlassSurface, TonePortal } from "./tone";
import { WarmRayMark } from "./WarmRayMark";

export interface WorkbenchTabStripProps {
  projectLabel: string;
  browserTabs: readonly WorkspaceTab[];
  activeBrowserTabId?: string;
  browserActive: boolean;
  browserDisplayMode: BrowserDisplayMode;
  onSelectWorkspace: () => void;
  onSelectBrowserTab: (tabId: string) => void;
  onNewBrowserTab: () => void;
  onNewIncognitoBrowserTab?: () => void;
  onCloseBrowserTab: (tab: WorkspaceTab) => void;
  onCloseOtherBrowserTabs?: (keepTabId: string) => void;
  onReloadBrowserTab?: (tabId: string) => void;
  onSetBrowserDisplayMode?: (mode: BrowserDisplayMode) => void;
  onCopyBrowserUrl?: (url: string) => void;
}

interface TabContextMenuState {
  tab: WorkspaceTab;
  x: number;
  y: number;
}

function formatTabTitle(tab: WorkspaceTab): string {
  const title = (tab.title || "").trim();
  if (title && title !== "about:blank") return title;
  const rawUrl = (tab.url || "").trim();
  if (!rawUrl || rawUrl === "about:blank") return "新标签页";
  try {
    return new URL(rawUrl).hostname || rawUrl;
  } catch {
    return rawUrl;
  }
}

/**
 * Unified top-bar tab strip combining the pinned LadyBox workspace tab with live isolated
 * browser tabs (with real favicons, middle-click close, context menu, and split/full cues).
 */
export function WorkbenchTabStrip({
  projectLabel,
  browserTabs,
  activeBrowserTabId,
  browserActive,
  browserDisplayMode,
  onSelectWorkspace,
  onSelectBrowserTab,
  onNewBrowserTab,
  onNewIncognitoBrowserTab,
  onCloseBrowserTab,
  onCloseOtherBrowserTabs,
  onReloadBrowserTab,
  onSetBrowserDisplayMode,
  onCopyBrowserUrl,
}: WorkbenchTabStripProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [contextMenu, setContextMenu] = useState<TabContextMenuState | null>(null);

  useNativeOverlayMask(Boolean(contextMenu));

  useEffect(() => {
    if (!contextMenu) return undefined;
    const close = () => setContextMenu(null);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", close);
    };
  }, [contextMenu]);

  const isFullBrowser = browserActive && browserDisplayMode === "full";
  const isSplitMode = browserActive && browserDisplayMode === "docked";
  const workspaceActive = !isFullBrowser;
  const resolvedActiveBrowserId = activeBrowserTabId || browserTabs[0]?.id || "";

  const handleWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    const el = scrollRef.current;
    if (!el) return;
    if (Math.abs(event.deltaY) > Math.abs(event.deltaX) && el.scrollWidth > el.clientWidth) {
      el.scrollLeft += event.deltaY;
    }
  };

  const openContextMenu = (tab: WorkspaceTab, event: ReactMouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    const maxX = Math.max(8, (typeof window !== "undefined" ? window.innerWidth : 1024) - 188);
    const maxY = Math.max(8, (typeof window !== "undefined" ? window.innerHeight : 768) - 220);
    setContextMenu({
      tab,
      x: Math.max(8, Math.min(event.clientX, maxX)),
      y: Math.max(8, Math.min(event.clientY, maxY)),
    });
  };

  const copyableUrl =
    contextMenu?.tab.url &&
    contextMenu.tab.url !== "about:blank" &&
    /^https?:\/\//i.test(contextMenu.tab.url)
      ? contextMenu.tab.url
      : "";

  return (
    <div className="workbench-tab-strip flex items-center gap-1 min-w-0 flex-1 h-full pl-1 pr-2">
      {/* Pinned Workspace Tab */}
      <button
        type="button"
        role="tab"
        aria-selected={workspaceActive}
        aria-label={`工作区 ${projectLabel || "Claude"}`}
        title={isFullBrowser ? "切回工作区" : `当前工作区：${projectLabel || "Claude"}`}
        data-macos-no-drag="true"
        onClick={onSelectWorkspace}
        className={`macos-titlebar-no-drag dh-press group inline-flex items-center gap-1.5 h-[26px] max-w-[144px] px-2 rounded-[7px] text-xs whitespace-nowrap shrink-0 transition-[background-color,border-color,color,box-shadow] duration-[var(--tone-dur-instant)] cursor-[var(--control-cursor,pointer)] focus-visible:outline-none focus-visible:shadow-[var(--tone-shadow-focus)] ${
          workspaceActive
            ? "tone-glass-pill-active text-[var(--tone-ink)] font-medium"
            : "bg-transparent border border-transparent text-[var(--tone-ink-muted)] hover:bg-[var(--tone-glass-nested-bg)] hover:text-[var(--tone-ink)]"
        }`}
      >
        <WarmRayMark
          size={12.5}
          className={
            workspaceActive
              ? "text-[var(--tone-accent)] shrink-0"
              : "text-[var(--tone-ink-muted)] group-hover:text-[var(--tone-accent)] shrink-0 transition-colors"
          }
        />
        <span className="truncate">{projectLabel || "工作区"}</span>
        {isSplitMode && (
          <span
            className="w-1.5 h-1.5 rounded-full bg-[var(--tone-accent)]/80 shrink-0"
            title="与浏览器分屏并排"
            aria-hidden="true"
          />
        )}
      </button>

      <span className="w-px h-3.5 bg-[var(--tone-border)] mx-0.5 shrink-0" aria-hidden="true" />

      {/* Live Browser Tabs Strip */}
      <div
        ref={scrollRef}
        role="tablist"
        aria-label="浏览器标签页"
        onWheel={handleWheel}
        className="browser-tabs flex items-center gap-0.5 min-w-0 max-w-full overflow-x-auto dh-no-scrollbar py-0.5"
      >
        {browserTabs.map((tab) => {
          const isCurrentTab = browserActive && tab.id === resolvedActiveBrowserId;
          const isLastSelected = !browserActive && tab.id === resolvedActiveBrowserId;
          const tabLabel = formatTabTitle(tab);
          const tabTooltip = tab.login
            ? `隔离登录会话 · ${tabLabel}`
            : tab.incognito
              ? `无痕 · ${tabLabel}${tab.url && tab.url !== "about:blank" ? `\n${tab.url}` : ""}`
              : tab.url && tab.url !== "about:blank"
                ? `${tabLabel}\n${tab.url}`
                : tabLabel;

          return (
            <div
              key={tab.id}
              role="presentation"
              data-macos-no-drag="true"
              className={`macos-titlebar-no-drag group relative inline-flex items-center h-[26px] min-w-[68px] max-w-[168px] shrink-0 overflow-hidden rounded-[7px] border transition-[background-color,border-color,color,box-shadow] duration-[var(--tone-dur-instant)] ${
                isCurrentTab
                  ? "tone-glass-pill-active text-[var(--tone-ink)] font-medium"
                  : tab.incognito
                    ? "bg-transparent border-dashed border-[var(--tone-border-subtle)] text-[var(--tone-ink-muted)] hover:bg-[var(--tone-glass-nested-bg)] hover:text-[var(--tone-ink)]"
                    : "bg-transparent border-transparent text-[var(--tone-ink-muted)] hover:bg-[var(--tone-glass-nested-bg)] hover:text-[var(--tone-ink)]"
              }`}
            >
              <button
                type="button"
                role="tab"
                aria-selected={isCurrentTab}
                title={tabTooltip}
                onClick={() => onSelectBrowserTab(tab.id)}
                onContextMenu={(event) => openContextMenu(tab, event)}
                onAuxClick={(event) => {
                  if (event.button === 1) {
                    event.preventDefault();
                    event.stopPropagation();
                    onCloseBrowserTab(tab);
                  }
                }}
                className="flex-1 min-w-0 h-full inline-flex items-center gap-1.5 pl-2 pr-1 text-xs text-inherit bg-transparent border-0 text-left cursor-[var(--control-cursor,pointer)] focus-visible:outline-none"
              >
                <BrowserTabFavicon tab={tab} size={13} />
                <span className="truncate">{tabLabel}</span>
                {isLastSelected && (
                  <span
                    className="w-1 h-1 rounded-full bg-[var(--tone-ink-faint)] shrink-0"
                    aria-hidden="true"
                  />
                )}
              </button>
              <button
                type="button"
                aria-label={`关闭标签页 ${tabLabel}`}
                title="关闭标签页"
                onClick={(event) => {
                  event.stopPropagation();
                  onCloseBrowserTab(tab);
                }}
                className={`inline-flex items-center justify-center w-[18px] h-[18px] mr-1 rounded-[4px] border-0 bg-transparent text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)] hover:bg-[var(--tone-bg-hover)] shrink-0 cursor-[var(--control-cursor,pointer)] transition-opacity duration-[60ms] ${
                  isCurrentTab
                    ? "opacity-70 hover:opacity-100"
                    : "opacity-0 group-hover:opacity-75 focus-visible:opacity-100 hover:opacity-100"
                }`}
              >
                <X
                  size={10.5}
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                  aria-hidden="true"
                />
              </button>
            </div>
          );
        })}
      </div>

      {/* New Browser Tab (+) button right next to tabs */}
      <button
        type="button"
        data-macos-no-drag="true"
        onClick={onNewBrowserTab}
        aria-label="新建浏览器标签页"
        title="新建标签页 ⌘T"
        className={`${BTN_ICON} macos-titlebar-no-drag w-[24px] h-[24px] min-h-[24px] rounded-[6px] text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)] shrink-0`}
      >
        <Plus size={13.5} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" />
      </button>

      {/* Remaining flexible spacer stays natively draggable for macOS titlebar window movement */}
      <div className="flex-1 min-w-[16px] h-full" aria-hidden="true" />

      {/* Tab Right-Click Context Menu */}
      {contextMenu && (
        <TonePortal>
          <div
            className="fixed inset-0 z-[49] bg-transparent"
            aria-hidden="true"
            onPointerDown={(event) => {
              event.stopPropagation();
              setContextMenu(null);
            }}
          />
          <ToneGlassSurface
            ref={menuRef}
            variant="elevated"
            rounded="lg"
            role="menu"
            aria-label="标签页操作"
            style={{ top: contextMenu.y, left: contextMenu.x }}
            className={`${GLASS_ELEVATED} fixed z-50 w-44 p-1 border-[var(--tone-border-strong)] space-y-0.5 focus:outline-none`}
          >
            {onSetBrowserDisplayMode && (
              <button
                type="button"
                role="menuitem"
                className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-sm text-xs text-left text-[var(--tone-ink)] hover:bg-[var(--tone-bg-hover)] bg-transparent border-0 cursor-[var(--control-cursor,pointer)]"
                onClick={() => {
                  const targetTab = contextMenu.tab;
                  const nextMode: BrowserDisplayMode = isFullBrowser ? "docked" : "full";
                  setContextMenu(null);
                  onSelectBrowserTab(targetTab.id);
                  onSetBrowserDisplayMode(nextMode);
                }}
              >
                {isFullBrowser ? (
                  <>
                    <Columns2 size={12.5} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                    <span>在右侧分屏打开</span>
                  </>
                ) : (
                  <>
                    <Maximize2 size={12.5} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                    <span>独立全幅打开</span>
                  </>
                )}
              </button>
            )}

            {onReloadBrowserTab && (
              <button
                type="button"
                role="menuitem"
                className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-sm text-xs text-left text-[var(--tone-ink)] hover:bg-[var(--tone-bg-hover)] bg-transparent border-0 cursor-[var(--control-cursor,pointer)]"
                onClick={() => {
                  const id = contextMenu.tab.id;
                  setContextMenu(null);
                  onReloadBrowserTab(id);
                }}
              >
                <RefreshCw size={12.5} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                <span>重新加载</span>
              </button>
            )}

            {copyableUrl && onCopyBrowserUrl && (
              <button
                type="button"
                role="menuitem"
                className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-sm text-xs text-left text-[var(--tone-ink)] hover:bg-[var(--tone-bg-hover)] bg-transparent border-0 cursor-[var(--control-cursor,pointer)]"
                onClick={() => {
                  setContextMenu(null);
                  onCopyBrowserUrl(copyableUrl);
                }}
              >
                <Copy size={12.5} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                <span>复制网址</span>
              </button>
            )}

            {onNewIncognitoBrowserTab && (
              <>
                <div className="my-1 border-t border-[var(--tone-border-subtle)]" />
                <button
                  type="button"
                  role="menuitem"
                  className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-sm text-xs text-left text-[var(--tone-ink)] hover:bg-[var(--tone-bg-hover)] bg-transparent border-0 cursor-[var(--control-cursor,pointer)]"
                  onClick={() => {
                    setContextMenu(null);
                    onNewIncognitoBrowserTab();
                  }}
                >
                  <EyeOff size={12.5} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                  <span>新建无痕标签页</span>
                </button>
              </>
            )}

            <div className="my-1 border-t border-[var(--tone-border-subtle)]" />

            {onCloseOtherBrowserTabs && browserTabs.length > 1 && (
              <button
                type="button"
                role="menuitem"
                className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-sm text-xs text-left text-[var(--tone-ink)] hover:bg-[var(--tone-bg-hover)] bg-transparent border-0 cursor-[var(--control-cursor,pointer)]"
                onClick={() => {
                  const id = contextMenu.tab.id;
                  setContextMenu(null);
                  onCloseOtherBrowserTabs(id);
                }}
              >
                <XCircle size={12.5} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
                <span>关闭其他标签页</span>
              </button>
            )}

            <button
              type="button"
              role="menuitem"
              className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-sm text-xs text-left text-[var(--tone-danger-ink)] hover:bg-[var(--tone-danger-soft)] bg-transparent border-0 cursor-[var(--control-cursor,pointer)]"
              onClick={() => {
                const targetTab = contextMenu.tab;
                setContextMenu(null);
                onCloseBrowserTab(targetTab);
              }}
            >
              <X size={12.5} strokeWidth={TONE_ICON_STROKE} aria-hidden="true" />
              <span>关闭标签页</span>
            </button>
          </ToneGlassSurface>
        </TonePortal>
      )}
    </div>
  );
}
