import {
  Code2,
  Globe2,
  MoreHorizontal,
  PanelLeftOpen,
  RefreshCw,
  Settings,
  Sparkles,
  SquareTerminal,
} from "lucide-react";
import { useState } from "react";
import { BTN_ICON } from "../../panel-ui";
import { shortcut } from "../../platform";
import type { IdeLayoutMode } from "../../stores/ide";
import { projectName } from "../../workspace-state";

export interface IdeHeaderProps {
  activeProject: string;
  activeProjectName?: string;
  activeSessionTitle?: string;
  layoutMode: IdeLayoutMode;
  modePending?: boolean;
  sidebarCollapsed: boolean;
  browserDrawerOpen: boolean;
  browserTabCount: number;
  onExpandSidebar: () => void;
  onToggleBrowserDrawer: () => void;
  onToggleLayoutMode: () => void;
  onReloadViewport: () => void;
  onSwitchToClassic: () => void;
  onOpenSettings: () => void;
}

export function IdeHeader({
  activeProject,
  activeProjectName,
  activeSessionTitle,
  layoutMode,
  modePending = false,
  sidebarCollapsed,
  browserDrawerOpen,
  browserTabCount,
  onExpandSidebar,
  onToggleBrowserDrawer,
  onToggleLayoutMode,
  onReloadViewport,
  onSwitchToClassic,
  onOpenSettings,
}: IdeHeaderProps) {
  const [menuOpen, setMenuOpen] = useState(false);

  const projLabel =
    activeProjectName || (activeProject ? projectName(activeProject) : "未选择项目");
  const convLabel = activeSessionTitle || "New Conversation";

  return (
    <header className="ide-header macos-titlebar-drag min-h-[42px] h-[42px] flex items-center justify-between gap-2 px-3 bg-paper border-b border-ds-hairline flex-none select-none relative z-20">
      <div className="flex items-center gap-2 min-w-0">
        {sidebarCollapsed && (
          <button
            type="button"
            className={`${BTN_ICON} text-muted`}
            onClick={onExpandSidebar}
            aria-label="展开侧栏"
            title="展开侧栏"
          >
            <PanelLeftOpen size={15} aria-hidden="true" />
          </button>
        )}
        <nav className="flex items-center gap-1.5 min-w-0 text-sm" aria-label="当前工作区位置">
          <span className="font-medium text-muted truncate max-w-[180px]">{projLabel}</span>
          <span className="text-subtle">/</span>
          <span className="font-semibold text-strong truncate max-w-[320px]">{convLabel}</span>
        </nav>
      </div>

      <div className="flex items-center gap-1.5 flex-none">
        <button
          type="button"
          className={`inline-flex items-center justify-center gap-1.5 h-7 px-2.5 rounded-md border text-xs font-medium whitespace-nowrap cursor-[var(--control-cursor,pointer)] ${
            browserDrawerOpen
              ? "bg-selected border-ds-card-border text-strong"
              : "bg-transparent border-transparent text-muted hover:bg-hover hover:text-strong"
          }`}
          onClick={onToggleBrowserDrawer}
          aria-pressed={browserDrawerOpen}
          title="展开或收起右侧安全隔离浏览器抽屉"
        >
          <Globe2 size={13} aria-hidden="true" />
          <span>浏览器</span>
          {browserTabCount > 0 && (
            <span className="px-1.5 py-px rounded-xs bg-chrome-dark text-2xs text-ink tabular-nums">
              {browserTabCount}
            </span>
          )}
        </button>

        <button
          type="button"
          className={`inline-flex items-center justify-center gap-1.5 h-7 px-2.5 rounded-md border border-ds-card-border text-xs font-medium whitespace-nowrap cursor-[var(--control-cursor,pointer)] disabled:opacity-45 ${
            layoutMode === "ide"
              ? "bg-selected text-strong"
              : "bg-transparent text-ink hover:bg-hover hover:text-strong hover:border-strong/25"
          }`}
          disabled={modePending || !activeProject}
          onClick={onToggleLayoutMode}
          aria-pressed={layoutMode === "ide"}
          title={shortcut(layoutMode === "pure" ? "切换完整 IDE ⌘⇧E" : "返回纯净对话 ⌘⇧E")}
        >
          {layoutMode === "pure" ? (
            <>
              <Code2 size={13} aria-hidden="true" />
              <span>Open IDE</span>
            </>
          ) : (
            <>
              <Sparkles size={13} aria-hidden="true" />
              <span>纯净对话</span>
            </>
          )}
        </button>

        <div className="relative">
          <button
            type="button"
            className={`${BTN_ICON} w-7 h-7 min-h-7 text-muted`}
            onClick={() => setMenuOpen((open) => !open)}
            aria-label="工作区菜单"
            aria-expanded={menuOpen}
          >
            <MoreHorizontal size={15} aria-hidden="true" />
          </button>

          {menuOpen && (
            <div
              className="absolute right-0 top-full mt-1 w-44 p-1 rounded-md bg-chrome border border-ds-card-border shadow-popover z-30"
              role="menu"
            >
              <button
                type="button"
                className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-sm text-xs text-left text-ink hover:bg-hover bg-transparent border-0"
                onClick={() => {
                  setMenuOpen(false);
                  onReloadViewport();
                }}
              >
                <RefreshCw size={13} aria-hidden="true" />
                <span>重新连接当前视图</span>
              </button>
              <button
                type="button"
                className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-sm text-xs text-left text-ink hover:bg-hover bg-transparent border-0"
                onClick={() => {
                  setMenuOpen(false);
                  onSwitchToClassic();
                }}
              >
                <SquareTerminal size={13} aria-hidden="true" />
                <span>切换到经典终端模式</span>
              </button>
              <button
                type="button"
                className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-sm text-xs text-left text-ink hover:bg-hover bg-transparent border-0"
                onClick={() => {
                  setMenuOpen(false);
                  onOpenSettings();
                }}
              >
                <Settings size={13} aria-hidden="true" />
                <span>打开设置</span>
              </button>
            </div>
          )}
        </div>
      </div>
    </header>
  );
}
