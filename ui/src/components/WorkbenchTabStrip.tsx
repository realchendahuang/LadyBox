import { Columns2, Copy, EyeOff, Maximize2, Plus, RefreshCw, X, XCircle } from "lucide-react";
import { type WheelEvent as ReactWheelEvent, useRef } from "react";
import { BrowserTabFavicon } from "../features/browser/BrowserTabFavicon";
import type { BrowserDisplayMode } from "../stores/ide";
import type { WorkspaceTab } from "../stores/workspace";
import { TONE_ICON_STROKE, ToneButton, ToneContextMenu, type ToneDropdownMenuItem } from "./tone";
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
 * browser tabs (with real favicons, middle-click close, ToneContextMenu, and split/full cues).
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

  const buildTabContextItems = (tab: WorkspaceTab): ToneDropdownMenuItem[] => {
    const items: ToneDropdownMenuItem[] = [];
    if (onSetBrowserDisplayMode) {
      items.push({
        id: "display-mode",
        label: isFullBrowser ? "在右侧分屏打开" : "独立全幅打开",
        icon: isFullBrowser ? (
          <Columns2
            size={13}
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
            aria-hidden="true"
          />
        ) : (
          <Maximize2
            size={13}
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
            aria-hidden="true"
          />
        ),
        onSelect: () => {
          const nextMode: BrowserDisplayMode = isFullBrowser ? "docked" : "full";
          onSelectBrowserTab(tab.id);
          onSetBrowserDisplayMode(nextMode);
        },
      });
    }
    if (onReloadBrowserTab) {
      items.push({
        id: "reload",
        label: "重新加载",
        icon: (
          <RefreshCw
            size={13}
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
            aria-hidden="true"
          />
        ),
        onSelect: () => onReloadBrowserTab(tab.id),
      });
    }
    const copyableUrl =
      tab.url && tab.url !== "about:blank" && /^https?:\/\//i.test(tab.url) ? tab.url : "";
    if (copyableUrl && onCopyBrowserUrl) {
      items.push({
        id: "copy-url",
        label: "复制网址",
        icon: (
          <Copy size={13} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" />
        ),
        onSelect: () => onCopyBrowserUrl(copyableUrl),
      });
    }
    if (onNewIncognitoBrowserTab) {
      if (items.length > 0) items.push({ type: "separator", id: "sep-incognito" });
      items.push({
        id: "new-incognito",
        label: "新建无痕标签页",
        icon: (
          <EyeOff size={13} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" />
        ),
        onSelect: () => onNewIncognitoBrowserTab(),
      });
    }
    if (items.length > 0) items.push({ type: "separator", id: "sep-close" });
    if (onCloseOtherBrowserTabs && browserTabs.length > 1) {
      items.push({
        id: "close-others",
        label: "关闭其他标签页",
        icon: (
          <XCircle
            size={13}
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
            aria-hidden="true"
          />
        ),
        onSelect: () => onCloseOtherBrowserTabs(tab.id),
      });
    }
    items.push({
      id: "close-tab",
      label: "关闭标签页",
      destructive: true,
      icon: <X size={13} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" />,
      onSelect: () => onCloseBrowserTab(tab),
    });
    return items;
  };

  return (
    <div className="workbench-tab-strip flex h-full min-w-0 flex-1 items-center gap-1 pr-2 pl-1">
      {/* Pinned Workspace Tab */}
      <ToneButton
        variant="ghost"
        size="xs"
        role="tab"
        data-slot="tabs-trigger"
        data-state={workspaceActive ? "active" : "inactive"}
        aria-selected={workspaceActive}
        aria-label={`工作区 ${projectLabel || "Claude"}`}
        title={isFullBrowser ? "切回工作区" : `当前工作区：${projectLabel || "Claude"}`}
        data-macos-no-drag="true"
        onClick={onSelectWorkspace}
        className={`macos-titlebar-no-drag tone-tabs-trigger group relative h-[26px] min-h-[26px] max-w-[144px] shrink-0 justify-start gap-1.5 rounded-[var(--tone-radius-sm)] border-0 px-2 text-xs whitespace-nowrap transition-[transform,background-color,color] duration-[120ms] ease-[var(--tone-ease-out)] ${
          workspaceActive
            ? "bg-[var(--tone-bg-active)] font-medium text-[var(--tone-ink)] after:pointer-events-none after:absolute after:inset-x-2 after:bottom-0 after:h-[1.5px] after:rounded-[var(--tone-radius-pill)] after:bg-[var(--tone-accent)]"
            : "bg-transparent font-normal text-[var(--tone-ink-muted)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
        }`}
      >
        <WarmRayMark
          size={12.5}
          className={
            workspaceActive
              ? "shrink-0 text-[var(--tone-accent)]"
              : "shrink-0 text-[var(--tone-ink-muted)] transition-colors duration-[120ms] group-hover:text-[var(--tone-accent)]"
          }
        />
        <span className="truncate">{projectLabel || "工作区"}</span>
        {isSplitMode && (
          <Columns2
            size={12}
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
            className="shrink-0 text-[var(--tone-accent)]"
            aria-hidden="true"
          />
        )}
      </ToneButton>

      {browserTabs.length > 0 && (
        <span
          className="mx-0.5 h-3.5 w-px shrink-0 bg-[var(--tone-border-subtle)]"
          aria-hidden="true"
        />
      )}

      {/* Live Browser Tabs Strip */}
      <div
        ref={scrollRef}
        role="tablist"
        aria-label="浏览器标签页"
        onWheel={handleWheel}
        className="browser-tabs tone-no-scrollbar flex max-w-full min-w-0 items-center gap-0.5 overflow-x-auto py-0.5"
      >
        {browserTabs.map((tab) => {
          const isCurrentTab = browserActive && tab.id === resolvedActiveBrowserId;
          const tabLabel = formatTabTitle(tab);
          const tabTooltip = tab.login
            ? `隔离登录会话 · ${tabLabel}`
            : tab.incognito
              ? `无痕 · ${tabLabel}${tab.url && tab.url !== "about:blank" ? `\n${tab.url}` : ""}`
              : tab.url && tab.url !== "about:blank"
                ? `${tabLabel}\n${tab.url}`
                : tabLabel;

          return (
            <ToneContextMenu key={tab.id} mobileSheet={false} items={buildTabContextItems(tab)}>
              <div
                role="presentation"
                data-macos-no-drag="true"
                data-state={isCurrentTab ? "active" : "inactive"}
                className={`macos-titlebar-no-drag group relative inline-flex h-[26px] max-w-[168px] min-w-[68px] shrink-0 items-center overflow-hidden rounded-[var(--tone-radius-sm)] border-0 transition-[background-color,color] duration-[var(--tone-dur-instant)] ${
                  isCurrentTab
                    ? "bg-[var(--tone-bg-active)] font-medium text-[var(--tone-ink)]"
                    : "bg-transparent text-[var(--tone-ink-muted)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                }`}
              >
                <ToneButton
                  variant="ghost"
                  size="xs"
                  role="tab"
                  data-slot="tabs-trigger"
                  data-state={isCurrentTab ? "active" : "inactive"}
                  aria-selected={isCurrentTab}
                  title={tabTooltip}
                  onClick={() => onSelectBrowserTab(tab.id)}
                  onAuxClick={(event) => {
                    if (event.button === 1) {
                      event.preventDefault();
                      event.stopPropagation();
                      onCloseBrowserTab(tab);
                    }
                  }}
                  className={`tone-tabs-trigger h-full min-h-0 min-w-0 flex-1 justify-start gap-1.5 rounded-none border-0 bg-transparent pr-1 pl-2 text-left text-xs text-inherit transition-[transform,color] duration-[120ms] ease-[var(--tone-ease-out)] hover:bg-transparent ${
                    isCurrentTab ? "font-medium" : "font-normal"
                  }`}
                >
                  <BrowserTabFavicon tab={tab} size={13} />
                  <span className="truncate">{tabLabel}</span>
                </ToneButton>
                <ToneButton
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`关闭标签页 ${tabLabel}`}
                  title="关闭标签页"
                  onClick={(event) => {
                    event.stopPropagation();
                    onCloseBrowserTab(tab);
                  }}
                  className={`mr-1 h-[18px] min-h-[18px] w-[18px] shrink-0 rounded-[var(--tone-radius-sm)] border-0 bg-transparent text-[var(--tone-ink-muted)] transition-[transform,opacity,background-color,color] duration-[120ms] ease-[var(--tone-ease-out)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)] ${
                    isCurrentTab
                      ? "opacity-100"
                      : "opacity-0 group-hover:opacity-100 hover:opacity-100 focus-visible:opacity-100"
                  }`}
                >
                  <X
                    size={12}
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                    aria-hidden="true"
                  />
                </ToneButton>
                {isCurrentTab && (
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-x-2 bottom-0 h-[1.5px] rounded-[var(--tone-radius-pill)] bg-[var(--tone-accent)]"
                  />
                )}
              </div>
            </ToneContextMenu>
          );
        })}
      </div>

      {/* New Browser Tab (+) button right next to tabs */}
      <ToneButton
        variant="ghost"
        size="icon-sm"
        data-macos-no-drag="true"
        onClick={onNewBrowserTab}
        aria-label="新建浏览器标签页"
        title="新建标签页 ⌘T"
        className="macos-titlebar-no-drag h-[26px] min-h-[26px] w-[26px] shrink-0 rounded-[var(--tone-radius-sm)] text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
      >
        <Plus size={13.5} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" />
      </ToneButton>

      {/* Remaining flexible spacer stays natively draggable for macOS titlebar window movement */}
      <div className="h-full min-w-[16px] flex-1" aria-hidden="true" />
    </div>
  );
}
