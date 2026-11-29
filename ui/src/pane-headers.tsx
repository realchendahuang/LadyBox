import {
  Archive,
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  ChevronRight,
  ExternalLink,
  FolderOpen,
  Globe2,
  Maximize2,
  Minus,
  PanelLeftOpen,
  Plus,
  RefreshCw,
  ScanEye,
  SlidersHorizontal,
  X,
} from "lucide-react";
import type { ReactNode, RefObject } from "react";
import { useEffect, useState } from "react";
import { BrowserDownloads, type DownloadItem } from "./browser-downloads";
import brandLogo from "./logo.png";
import { BTN_ICON } from "./panel-ui";
import { shortcut } from "./platform";
import { tabName, type WorkspaceMetadata, type WorkspaceTab } from "./workspace-state";
import { type SplitDragController, WorkspaceTabs } from "./workspace-tabs";

export interface ExpandButtonProps {
  onClick: () => void;
}

export function ExpandSidebar({ onClick }: ExpandButtonProps) {
  return (
    <button
      type="button"
      className={`${BTN_ICON} sidebar-expand group/expand`}
      aria-label="展开侧栏"
      title="展开侧栏"
      onClick={onClick}
    >
      <img
        className="sidebar-expand-logo w-[18px] h-[18px] object-contain group-hover/expand:hidden group-focus-visible/expand:hidden"
        src={brandLogo}
        alt=""
      />
      <PanelLeftOpen
        className="sidebar-expand-icon hidden group-hover/expand:block group-focus-visible/expand:block"
        size={15}
        strokeWidth={1.5}
        aria-hidden="true"
      />
    </button>
  );
}

export function ExpandPane({ onClick }: ExpandButtonProps) {
  return (
    <button
      type="button"
      className={`${BTN_ICON} expand-pane`}
      aria-label="退出分屏"
      title="在整个工作区显示此页"
      onClick={onClick}
    >
      <Maximize2 size={13} strokeWidth={1.65} aria-hidden="true" />
    </button>
  );
}

export interface TerminalHeaderProps {
  tab?: WorkspaceTab | null;
  contentWorkspace?: string;
  project: string;
  metadata: WorkspaceMetadata;
  terminalDetail?: string;
  terminalDetailHint?: string;
  previewURL?: { url: string; label: string } | null;
  onPreviewURL?: (url: string) => void;
  onHome: () => void;
  busy?: boolean;
  onClose?: () => void;
  sidebarButton?: ReactNode;
  exitButton?: ReactNode;
  location?: string;
  triggerRef?: RefObject<HTMLButtonElement | null>;
  menu?: ReactNode;
}

export function TerminalHeader({
  tab,
  contentWorkspace,
  project,
  metadata,
  terminalDetail,
  terminalDetailHint,
  previewURL,
  onPreviewURL,
  onHome,
  busy = false,
  onClose,
  sidebarButton,
  exitButton,
  location,
  triggerRef,
  menu,
}: TerminalHeaderProps) {
  const title = tab ? tabName(tab, metadata, project) : "";

  return (
    <header className="chrome terminal-chrome bg-paper relative z-[5] flex-none">
      <div className="content-heading min-h-workbench-header border-b border-ds-hairline flex items-center gap-1.5 px-3">
        {sidebarButton}
        <div className="content-breadcrumb flex items-center min-w-0 gap-[5px] flex-1 text-sm [&_span]:truncate [&>svg]:text-muted">
          <button
            type="button"
            className="inline-flex items-center justify-start bg-transparent border-0 min-h-control-xs px-2 py-0.5 rounded-[6px] gap-1.5 min-w-0 text-inherit transition-colors duration-[60ms] hover:not-disabled:bg-hover"
            onClick={onHome}
            title={contentWorkspace}
            data-terminal-location={location}
            ref={triggerRef}
          >
            <FolderOpen size={14} strokeWidth={1.5} aria-hidden="true" />
            <span>{project}</span>
          </button>
          {tab && (
            <>
              <ChevronRight size={12} strokeWidth={1.65} aria-hidden="true" />
              <span className="current-title font-medium text-strong" title={title}>
                {title}
              </span>
              {terminalDetail && (
                <span
                  className="terminal-detail text-xs text-muted px-2 py-0.5 rounded-pill bg-ds-control-bg"
                  title={terminalDetailHint}
                >
                  {terminalDetail}
                </span>
              )}
            </>
          )}
        </div>
        <div className="heading-actions flex-none flex items-center gap-0.5">
          {tab && previewURL && onPreviewURL && (
            <button
              type="button"
              className="terminal-preview-btn inline-flex items-center gap-1 min-h-control-xs px-2 py-0.5 mr-1 rounded-pill border border-line bg-ds-control-bg text-xs text-strong cursor-[var(--control-cursor,default)] hover:not-disabled:bg-hover disabled:opacity-45"
              aria-label={`右侧预览 ${previewURL.label}`}
              title={`在右侧浏览器分屏预览 ${previewURL.url}`}
              disabled={busy}
              onClick={() => onPreviewURL(previewURL.url)}
            >
              <ExternalLink size={12} strokeWidth={1.65} aria-hidden="true" />
              <span>预览 {previewURL.label}</span>
            </button>
          )}
          {tab && (
            <button
              type="button"
              className={BTN_ICON}
              aria-label={tab.cli_session_id ? "归档当前会话" : "关闭当前标签"}
              title={shortcut(tab.cli_session_id ? "归档当前会话 ⌘W" : "关闭当前标签 ⌘W")}
              onClick={onClose}
              disabled={busy || !onClose}
            >
              {tab.cli_session_id ? (
                <Archive size={14} strokeWidth={1.65} aria-hidden="true" />
              ) : (
                <X size={14} strokeWidth={1.65} aria-hidden="true" />
              )}
            </button>
          )}
          {exitButton}
        </div>
      </div>
      {menu}
      {busy && <div className="progress-line" />}
    </header>
  );
}

export interface BrowserTabRailProps {
  tabs: readonly WorkspaceTab[];
  metadata: WorkspaceMetadata;
  active?: string;
  ready?: boolean;
  busy?: boolean;
  splitDrag: SplitDragController;
  sidebarButton?: ReactNode;
  onSelect: (id: string, focus?: boolean) => void;
  onClose: (tab: WorkspaceTab, trigger?: HTMLElement | null) => void;
  onRename: (tab: WorkspaceTab) => void;
  onPin: (id: string) => void;
  onReorder: (id: string, targetId: string, order?: string[]) => void;
  onNew: () => void;
}

export function BrowserTabRail({
  tabs,
  metadata,
  active,
  ready = true,
  busy = false,
  splitDrag,
  sidebarButton,
  onSelect,
  onClose,
  onRename,
  onPin,
  onReorder,
  onNew,
}: BrowserTabRailProps) {
  return (
    <aside
      className="chrome browser-tab-rail bg-chrome relative z-[5] flex flex-col min-w-0 min-h-0 border-r border-line"
      aria-label="竖排标签栏"
    >
      <div className="browser-tab-rail-heading flex items-center gap-1 min-h-workbench-header px-1.5 py-0.5 border-b border-line">
        {sidebarButton}
        <strong className="flex-1 min-w-0 truncate text-xs font-medium text-muted">标签页</strong>
        <button
          type="button"
          className={`${BTN_ICON} browser-new-tab order-1 shrink-0`}
          aria-label="新建网页"
          title={shortcut("新建网页 ⌘T")}
          disabled={!ready || busy}
          onClick={onNew}
        >
          <Plus size={15} aria-hidden="true" />
        </button>
      </div>
      <WorkspaceTabs
        tabs={tabs}
        saved={metadata}
        active={active}
        label="浏览器标签页"
        vertical
        ready={ready}
        busy={busy}
        splitDrag={splitDrag}
        onSelect={onSelect}
        onClose={onClose}
        onRename={onRename}
        onPin={onPin}
        onReorder={(id, targetId, order) => {
          if (targetId !== null) onReorder(id, targetId, order ? [...order] : undefined);
        }}
      />
    </aside>
  );
}

export interface BrowserHeaderProps {
  tab: WorkspaceTab & { favicon?: string };
  tabs: readonly WorkspaceTab[];
  metadata: WorkspaceMetadata;
  ready?: boolean;
  busy?: boolean;
  focused?: boolean;
  compact?: boolean;
  triggerRef?: RefObject<HTMLButtonElement | null>;
  vertical?: boolean;
  sidebarButton?: ReactNode;
  exitButton?: ReactNode;
  splitDrag: SplitDragController;
  onSelect: (id: string, focus?: boolean) => void;
  onClose: (tab: WorkspaceTab, trigger?: HTMLElement | null) => void;
  onRename: (tab: WorkspaceTab) => void;
  onPin: (id: string) => void;
  onReorder: (id: string, targetId: string | null, order?: readonly string[]) => void;
  onNew: () => void;
  location?: string;
  menu?: ReactNode;
  back?: boolean;
  forward?: boolean;
  action: (path: string, body?: Record<string, unknown>) => unknown;
  onNavigate: (address: string) => void;
  onOpen: (url: string) => Promise<boolean | unknown> | boolean | unknown;
  onNewPrivate: () => void;
  onNewRegular: () => void;
  onCloseBrowser?: () => void;
  onReload?: () => void;
  onOpenBrowserSettings?: () => void;
  zoom?: number;
  onZoomChange?: (nextZoom: number) => void;
  downloads?: DownloadItem[];
  onStatus: (message: string) => void;
}

export function BrowserHeader({
  tab,
  tabs,
  metadata,
  ready = true,
  busy = false,
  focused: _focused = false,
  compact = false,
  triggerRef,
  vertical = false,
  sidebarButton,
  exitButton,
  splitDrag,
  onSelect,
  onClose,
  onRename,
  onPin,
  onReorder,
  onNew,
  location,
  menu,
  back = false,
  forward = false,
  action,
  onNavigate,
  onOpen: _onOpen,
  onNewPrivate,
  onNewRegular,
  onCloseBrowser,
  onReload,
  onOpenBrowserSettings,
  zoom = 1,
  onZoomChange,
  downloads,
  onStatus,
}: BrowserHeaderProps) {
  const [address, setAddress] = useState("");

  const url = tab.url === "about:blank" ? "" : tab.url || "";

  useEffect(() => {
    void tab.id;
    setAddress(url);
  }, [tab.id, url]);

  const closeButton = onCloseBrowser && (
    <button
      type="button"
      className={`${BTN_ICON} browser-close`}
      aria-label="关闭浏览器"
      title="关闭浏览器并返回之前的页面"
      onClick={onCloseBrowser}
    >
      <X size={14} aria-hidden="true" />
    </button>
  );

  return (
    <header
      className={`chrome browser-chrome bg-paper relative z-[5] flex-none ${compact ? "split-chrome" : ""}`}
      data-browser-tab={tab.id}
    >
      {!vertical && (
        <div className="browser-tab-bar flex items-center gap-1 min-w-0 px-2.5 py-1 h-workbench-header bg-sidebar border-b border-ds-hairline [&>.icon-button]:shrink-0">
          {sidebarButton}
          <WorkspaceTabs
            tabs={tabs}
            saved={metadata}
            active={tab.id}
            label="浏览器标签页"
            horizontal
            busy={busy}
            ready={ready}
            onSelect={onSelect}
            onClose={onClose}
            onRename={onRename}
            onPin={onPin}
            splitDrag={splitDrag}
            onReorder={onReorder}
          />
          <button
            type="button"
            className={`${BTN_ICON} browser-new-tab order-1 shrink-0`}
            ref={triggerRef}
            data-terminal-location={location}
            aria-label="新建网页"
            title={shortcut("新建网页 ⌘T")}
            disabled={!ready || busy}
            onClick={onNew}
          >
            <Plus size={15} strokeWidth={1.5} aria-hidden="true" />
          </button>
          {(exitButton || closeButton) && (
            <div className="browser-window-actions flex flex-none items-center gap-0.5 order-3">
              {exitButton}
              {closeButton}
            </div>
          )}
        </div>
      )}
      <div className="navigation-row relative h-browser-nav flex items-center gap-1.5 px-2.5 bg-paper border-b border-ds-hairline">
        <div className="nav-actions flex gap-0.5 text-ink">
          <button
            type="button"
            className={BTN_ICON}
            aria-label="后退"
            disabled={!ready || !back}
            onClick={() => action("/browser/back", { id: tab.id })}
          >
            <ArrowLeft size={14} strokeWidth={1.65} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={BTN_ICON}
            aria-label="前进"
            disabled={!ready || !forward}
            onClick={() => action("/browser/forward", { id: tab.id })}
          >
            <ArrowRight size={14} strokeWidth={1.65} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={BTN_ICON}
            aria-label="重新加载网页"
            disabled={!ready}
            onClick={onReload || (() => action("/browser/reload", { id: tab.id }))}
          >
            <RefreshCw size={13} strokeWidth={1.65} aria-hidden="true" />
          </button>
        </div>
        <form
          className="address-bar flex items-center gap-1.5 min-w-[60px] flex-1 border border-[var(--claude-border-strong)] rounded-[8px] bg-input text-ink h-[28px] px-2.5 transition-colors duration-[60ms] focus-within:border-focus focus-within:bg-input"
          onSubmit={(event) => {
            event.preventDefault();
            onNavigate(address);
          }}
        >
          {tab.incognito ? (
            <span
              className="browser-private-badge inline-flex items-center gap-[3px] flex-none px-[5px] py-px rounded-xs bg-selected text-strong text-xs font-medium"
              title="无痕会话"
            >
              <ScanEye size={12} strokeWidth={1.65} aria-hidden="true" />
              无痕
            </span>
          ) : (
            <Globe2
              size={12}
              strokeWidth={1.65}
              className="address-globe text-muted shrink-0"
              aria-hidden="true"
            />
          )}
          <input
            className="w-full min-w-0 text-ink bg-transparent border-0 outline-none text-sm py-0.5 text-ellipsis placeholder:text-muted focus-visible:outline-none"
            aria-label="网页地址或搜索"
            value={address}
            onChange={(event) => setAddress(event.target.value)}
            onFocus={(event) => event.target.select()}
            placeholder={ready ? "输入网址或搜索，在 Lady Box 内打开" : "启动环境后浏览网页"}
            disabled={!ready}
            spellCheck={false}
          />
          <button
            className="address-go bg-transparent text-muted border-0 min-h-[22px] h-[22px] w-6 p-0 inline-flex items-center justify-center rounded-sm hover:not-disabled:text-strong hover:not-disabled:bg-hover disabled:opacity-45"
            type="submit"
            aria-label="打开地址"
            disabled={!ready}
          >
            <ArrowUpRight size={13} strokeWidth={1.65} aria-hidden="true" />
          </button>
        </form>
        <BrowserDownloads downloads={downloads} ready={ready && !busy} onStatus={onStatus} />
        {onZoomChange && !compact && (
          <div className="browser-zoom-controls inline-flex items-center gap-0.5 flex-none">
            <button
              type="button"
              className={`${BTN_ICON} w-[24px] h-[24px] min-h-[24px]`}
              aria-label="缩小页面"
              title="缩小页面"
              disabled={!ready || zoom <= 0.75}
              onClick={() => onZoomChange(Math.max(0.75, Math.round((zoom - 0.1) * 100) / 100))}
            >
              <Minus size={12} strokeWidth={1.65} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="px-1 h-[24px] text-[11px] tabular-nums text-muted hover:text-strong bg-transparent border-0 rounded cursor-pointer"
              title="重置缩放至 100%"
              disabled={!ready}
              onClick={() => onZoomChange(1)}
            >
              {Math.round(zoom * 100)}%
            </button>
            <button
              type="button"
              className={`${BTN_ICON} w-[24px] h-[24px] min-h-[24px]`}
              aria-label="放大页面"
              title="放大页面"
              disabled={!ready || zoom >= 1.5}
              onClick={() => onZoomChange(Math.min(1.5, Math.round((zoom + 0.1) * 100) / 100))}
            >
              <Plus size={12} strokeWidth={1.65} aria-hidden="true" />
            </button>
          </div>
        )}
        <button
          type="button"
          className={`${BTN_ICON} browser-private-toggle flex-none`}
          aria-label={tab.incognito ? "新建普通标签" : "新建无痕标签"}
          title={tab.incognito ? "新建普通标签" : "新建无痕标签"}
          disabled={!ready || busy}
          onClick={tab.incognito ? onNewRegular : onNewPrivate}
        >
          {tab.incognito ? (
            <Globe2 size={15} strokeWidth={1.5} aria-hidden="true" />
          ) : (
            <ScanEye size={15} strokeWidth={1.5} aria-hidden="true" />
          )}
        </button>
        {onOpenBrowserSettings && (
          <button
            type="button"
            className={`${BTN_ICON} browser-settings-toggle flex-none`}
            aria-label="浏览器设置"
            title="浏览器设置（Cookie、扩展、主页与标签布局）"
            disabled={!ready || busy}
            onClick={onOpenBrowserSettings}
          >
            <SlidersHorizontal size={14} strokeWidth={1.55} aria-hidden="true" />
          </button>
        )}
        {vertical && exitButton}
        {vertical && closeButton}
      </div>
      {menu}
      {busy && <div className="progress-line" />}
    </header>
  );
}
