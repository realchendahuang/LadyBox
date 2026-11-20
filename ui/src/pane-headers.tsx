import {
  Archive,
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  ChevronRight,
  Cookie,
  FolderOpen,
  Globe2,
  Maximize2,
  MoreHorizontal,
  PanelLeftOpen,
  Plus,
  Puzzle,
  RefreshCw,
  ScanEye,
  Settings,
  X,
} from "lucide-react";
import type { KeyboardEvent, MouseEvent, ReactNode, RefObject } from "react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { BrowserCookies } from "./browser-cookies";
import { BrowserDownloads, type DownloadItem } from "./browser-downloads";
import { BrowserFavorites } from "./browser-favorites";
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
        className="sidebar-expand-logo w-[18px] h-[18px] object-contain rounded-xs group-hover/expand:hidden group-focus-visible/expand:hidden"
        src={brandLogo}
        alt=""
      />
      <PanelLeftOpen
        className="sidebar-expand-icon hidden group-hover/expand:block group-focus-visible/expand:block"
        size={15}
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
      <Maximize2 size={13} aria-hidden="true" />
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
            className="inline-flex items-center justify-start bg-transparent border-0 min-h-control-xs px-1.5 py-0.5 rounded-xs gap-1.5 min-w-0 text-inherit hover:not-disabled:bg-hover"
            onClick={onHome}
            title={contentWorkspace}
            data-terminal-location={location}
            ref={triggerRef}
          >
            <FolderOpen size={14} aria-hidden="true" />
            <span>{project}</span>
          </button>
          {tab && (
            <>
              <ChevronRight size={12} aria-hidden="true" />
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
                <Archive size={14} aria-hidden="true" />
              ) : (
                <X size={14} aria-hidden="true" />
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
  onSettings: (section?: string) => void;
  onReload?: () => void;
  downloads?: DownloadItem[];
  onStatus: (message: string) => void;
  onEditor?: () => void;
  onRecover?: () => void;
  recoveringEditor?: boolean;
}

const MENU_ITEM_CLASS =
  "browser-menu-item flex items-center justify-start w-full min-h-control-md gap-2 px-2 py-1 border-0 rounded-xs bg-transparent text-ink text-sm text-left cursor-[var(--control-cursor,default)] hover:bg-hover hover:text-strong focus-visible:bg-hover focus-visible:text-strong disabled:opacity-45 [&>svg]:flex-none [&>svg]:text-muted";

export function BrowserHeader({
  tab,
  tabs,
  metadata,
  ready = true,
  busy = false,
  focused = false,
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
  onOpen,
  onNewPrivate,
  onNewRegular,
  onCloseBrowser,
  onSettings,
  onReload,
  downloads,
  onStatus,
  onRecover,
  recoveringEditor = false,
}: BrowserHeaderProps) {
  const [address, setAddress] = useState("");
  const [toolsOpen, setToolsOpen] = useState(false);
  const [cookiesOpen, setCookiesOpen] = useState(false);
  const [cookiesPos, setCookiesPos] = useState({ top: 72, left: 12 });
  const toolsTrigger = useRef<HTMLButtonElement>(null);
  const toolsMenu = useRef<HTMLDivElement>(null);
  const cookiesPopover = useRef<HTMLDivElement>(null);

  const url = tab.url === "about:blank" ? "" : tab.url || "";

  useEffect(() => {
    void tab.id;
    setAddress(url);
  }, [tab.id, url]);

  useEffect(() => {
    void tab.id;
    setToolsOpen(false);
    setCookiesOpen(false);
  }, [tab.id]);

  useEffect(() => {
    if (!toolsOpen) return undefined;
    toolsMenu.current?.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)')?.focus();
    const dismiss = (event: PointerEvent) => {
      const target = event.target instanceof Node ? event.target : null;
      if (!toolsMenu.current?.contains(target) && !toolsTrigger.current?.contains(target)) {
        setToolsOpen(false);
      }
    };
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [toolsOpen]);

  useLayoutEffect(() => {
    if (!cookiesOpen) return undefined;
    const positionCookies = () => {
      const anchor = toolsTrigger.current;
      if (!anchor?.isConnected) return;
      const rect = anchor.getBoundingClientRect();
      const width = Math.min(440, window.innerWidth - 24);
      const left = Math.max(12, Math.min(rect.right - width, window.innerWidth - width - 12));
      const top = Math.min(rect.bottom + 6, window.innerHeight - 120);
      setCookiesPos({ top, left });
    };
    positionCookies();
    window.addEventListener("resize", positionCookies);
    return () => window.removeEventListener("resize", positionCookies);
  }, [cookiesOpen]);

  useEffect(() => {
    if (!cookiesOpen) return undefined;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setCookiesOpen(false);
        toolsTrigger.current?.focus();
      }
    };
    const onOutside = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (
        cookiesPopover.current?.contains(target) ||
        toolsTrigger.current?.contains(target) ||
        target?.closest('[role="listbox"]')
      ) {
        return;
      }
      setCookiesOpen(false);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onOutside);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onOutside);
    };
  }, [cookiesOpen]);

  const menuKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Tab") {
      setTimeout(() => {
        if (
          !toolsMenu.current?.contains(document.activeElement) &&
          document.activeElement !== toolsTrigger.current
        ) {
          setToolsOpen(false);
        }
      }, 0);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setToolsOpen(false);
      toolsTrigger.current?.focus();
      return;
    }
    const target = event.target instanceof Element ? event.target : null;
    if (target?.getAttribute("role") !== "menuitem" || !toolsMenu.current) return;
    const items = Array.from(
      toolsMenu.current.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)'),
    );
    const index = items.indexOf(target as HTMLElement);
    if (index < 0 || !items.length) return;
    const next =
      event.key === "ArrowDown"
        ? (index + 1) % items.length
        : event.key === "ArrowUp"
          ? (index - 1 + items.length) % items.length
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? items.length - 1
              : -1;
    if (next >= 0) {
      event.preventDefault();
      items[next]?.focus();
    }
  };

  const handleMenuClick = (event: MouseEvent<HTMLDivElement>) => {
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest('[role="menuitem"]')) {
      setToolsOpen(false);
      toolsTrigger.current?.focus();
    }
  };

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
            <Plus size={15} aria-hidden="true" />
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
            <ArrowLeft size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={BTN_ICON}
            aria-label="前进"
            disabled={!ready || !forward}
            onClick={() => action("/browser/forward", { id: tab.id })}
          >
            <ArrowRight size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={BTN_ICON}
            aria-label="重新加载网页"
            disabled={!ready}
            onClick={onReload || (() => action("/browser/reload", { id: tab.id }))}
          >
            <RefreshCw size={13} aria-hidden="true" />
          </button>
        </div>
        <form
          className="address-bar flex items-center gap-1.5 min-w-[60px] flex-1 border border-ds-card-border rounded-pill bg-ds-control-bg text-ink h-[26px] px-2.5 focus-within:border-focus focus-within:bg-paper focus-within:shadow-[0_0_0_2px_color-mix(in_srgb,var(--focus)_14%,transparent)]"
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
              <ScanEye size={12} aria-hidden="true" />
              无痕
            </span>
          ) : (
            <Globe2 size={12} className="address-globe text-muted shrink-0" aria-hidden="true" />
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
            <ArrowUpRight size={13} aria-hidden="true" />
          </button>
        </form>
        <BrowserFavorites
          current={tab}
          shortcuts={focused}
          ready={ready && !busy}
          onOpen={onOpen}
        />
        <BrowserDownloads downloads={downloads} ready={ready && !busy} onStatus={onStatus} />
        <button
          type="button"
          className={`${BTN_ICON} browser-more-trigger flex-none aria-[expanded='true']:bg-selected`}
          aria-label="浏览器菜单"
          title="浏览器菜单"
          ref={toolsTrigger}
          aria-haspopup="menu"
          aria-expanded={toolsOpen}
          aria-controls={`browser-menu-${tab.id}`}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown") {
              event.preventDefault();
              setToolsOpen(true);
              if (toolsOpen) {
                toolsMenu.current
                  ?.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)')
                  ?.focus();
              }
            }
          }}
          onClick={() => {
            setCookiesOpen(false);
            setToolsOpen(!toolsOpen);
          }}
        >
          <MoreHorizontal size={15} aria-hidden="true" />
        </button>
        {vertical && exitButton}
        {vertical && closeButton}
        <div
          className="browser-more-menu absolute top-[calc(100%+4px)] right-2 z-[42] hidden [&:not([hidden])]:grid w-[min(216px,calc(100%-16px))] max-h-[70vh] overflow-y-auto shadow-popover p-1 rounded-md border border-ds-card-border bg-paper"
          hidden={!toolsOpen}
          ref={toolsMenu}
          id={`browser-menu-${tab.id}`}
          role="menu"
          aria-label="浏览器菜单"
          onKeyDown={menuKey}
          onClick={handleMenuClick}
        >
          <div className="browser-more-actions grid gap-px">
            <button
              type="button"
              className={MENU_ITEM_CLASS}
              role="menuitem"
              disabled={!ready || busy}
              onClick={onNewPrivate}
            >
              <ScanEye size={14} aria-hidden="true" />
              新建无痕标签
            </button>
            {tab.incognito && (
              <button
                type="button"
                className={MENU_ITEM_CLASS}
                role="menuitem"
                disabled={!ready || busy}
                onClick={onNewRegular}
              >
                <Globe2 size={14} aria-hidden="true" />
                新建普通标签
              </button>
            )}
            {!tab.login && tab.kind !== "browser-settings" && (
              <button
                type="button"
                className={MENU_ITEM_CLASS}
                role="menuitem"
                disabled={!ready || busy}
                onClick={() => setCookiesOpen(true)}
              >
                <Cookie size={14} aria-hidden="true" />
                管理 Cookie
              </button>
            )}
            <button
              type="button"
              className={MENU_ITEM_CLASS}
              role="menuitem"
              disabled={!ready || busy}
              onClick={() => onSettings("extensions")}
            >
              <Puzzle size={14} aria-hidden="true" />
              扩展
            </button>
            <BrowserDownloads
              menu
              anchorRef={toolsTrigger}
              downloads={downloads}
              ready={ready && !busy}
              onStatus={onStatus}
            />
            {tab.kind === "editor" && (
              <button
                type="button"
                className={MENU_ITEM_CLASS}
                role="menuitem"
                aria-label="恢复编辑器"
                title="单独重启编辑器"
                disabled={!ready || busy || recoveringEditor}
                onClick={onRecover}
              >
                <RefreshCw
                  size={14}
                  className={recoveringEditor ? "spin" : ""}
                  aria-hidden="true"
                />
                <span>恢复编辑器</span>
              </button>
            )}
          </div>
          <div className="browser-settings-menu-row border-t border-ds-hairline mt-1 pt-1">
            <button
              type="button"
              className={MENU_ITEM_CLASS}
              role="menuitem"
              disabled={!ready || busy}
              onClick={() => onSettings("general")}
            >
              <Settings size={14} aria-hidden="true" />
              设置
            </button>
          </div>
        </div>
      </div>
      {cookiesOpen &&
        createPortal(
          <div
            ref={cookiesPopover}
            className="browser-cookies-popover fixed z-[44] w-[min(440px,calc(100vw-24px))] max-h-[calc(100dvh-96px)] overflow-auto rounded-lg shadow-popover bg-paper"
            style={{ top: cookiesPos.top, left: cookiesPos.left }}
          >
            <BrowserCookies
              key={`${tab.id}:${tab.url}`}
              tab={tab}
              onClose={() => {
                setCookiesOpen(false);
                toolsTrigger.current?.focus();
              }}
            />
          </div>,
          document.body,
        )}
      {menu}
      {busy && <div className="progress-line" />}
    </header>
  );
}
