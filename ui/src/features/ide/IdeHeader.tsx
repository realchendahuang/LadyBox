import { Code2, MoreHorizontal, Plug, RefreshCw, Settings, SquareTerminal } from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { WarmRayMark } from "../../components/WarmRayMark";
import { isKeyboardModality } from "../../focus-modality";
import { BTN_ICON } from "../../panel-ui";
import { shortcut } from "../../platform";
import type { IdeLayoutMode } from "../../stores/ide";
import { projectName } from "../../workspace-state";
import { ProviderIcon } from "../providers/providerIcons";
import type { ProviderActiveMode } from "../providers/types";

function getEnabledMenuItems(container: HTMLElement | null): HTMLElement[] {
  if (!container) return [];
  return Array.from(
    container.querySelectorAll<HTMLElement>(
      '[role="menuitem"]:not(:disabled):not([aria-disabled="true"])',
    ),
  );
}

export interface IdeHeaderProps {
  activeProject: string;
  activeProjectName?: string;
  activeSessionTitle?: string;
  activeMode?: ProviderActiveMode;
  activeProviderName?: string;
  activeProviderModel?: string;
  activeProviderIconKey?: string;
  activeProviderPresetId?: string;
  activeProviderBaseUrl?: string;
  layoutMode: IdeLayoutMode;
  modePending?: boolean;
  onToggleLayoutMode: () => void;
  onToggleTerminal?: () => void;
  onNewTerminal?: () => void;
  onReloadViewport: () => void;
  onManageProviders?: () => void;
  onOpenSettings: () => void;
}

export function IdeHeader({
  activeProject,
  activeProjectName,
  activeSessionTitle,
  activeMode = "subscription",
  activeProviderName = "",
  activeProviderModel = "",
  activeProviderIconKey,
  activeProviderPresetId,
  activeProviderBaseUrl,
  layoutMode,
  modePending = false,
  onToggleLayoutMode,
  onToggleTerminal,
  onNewTerminal,
  onReloadViewport,
  onManageProviders,
  onOpenSettings,
}: IdeHeaderProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuId = useId();
  const menuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!menuOpen) return undefined;
    const frameId = requestAnimationFrame(() => {
      if (isKeyboardModality()) {
        (getEnabledMenuItems(menuRef.current)[0] ?? menuRef.current)?.focus();
      } else {
        menuRef.current?.focus();
      }
    });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setMenuOpen(false);
        menuTriggerRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      cancelAnimationFrame(frameId);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [menuOpen]);

  const handleMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const items = getEnabledMenuItems(menuRef.current);
    if (!items.length) return;
    const currentIndex = items.indexOf(document.activeElement as HTMLElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      const next = items[(currentIndex + 1 + items.length) % items.length];
      next?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      const prev = items[(currentIndex - 1 + items.length) % items.length];
      prev?.focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      items[0]?.focus();
    } else if (event.key === "End") {
      event.preventDefault();
      items.at(-1)?.focus();
    } else if (event.key === "Tab") {
      setMenuOpen(false);
    }
  };

  const projLabel =
    activeProjectName || (activeProject ? projectName(activeProject) : "未选择项目");
  const convLabel = activeSessionTitle || "新对话";
  const showProviderPill = activeMode === "provider" && Boolean(activeProviderName);

  return (
    <header className="ide-header min-h-workbench-header h-workbench-header flex items-center justify-between gap-2 px-3 bg-paper border-b border-ds-hairline flex-none select-none relative z-20">
      <div className="flex items-center gap-2 min-w-0 flex-1">
        <nav className="flex items-center gap-1.5 min-w-0 text-sm" aria-label="当前工作区位置">
          <span className="font-medium text-muted truncate max-w-[180px]" title={projLabel}>
            {projLabel}
          </span>
          <span className="text-subtle">/</span>
          <span className="font-medium text-strong truncate max-w-[320px]" title={convLabel}>
            {convLabel}
          </span>
        </nav>

        {showProviderPill && (
          <button
            type="button"
            onClick={onManageProviders ?? onOpenSettings}
            className="inline-flex items-center gap-1.5 h-6 min-w-0 shrink max-w-[min(420px,42vw)] px-2 rounded-full border border-[color-mix(in_srgb,var(--success)_38%,var(--line))] bg-[color-mix(in_srgb,var(--success)_8%,var(--chrome))] hover:bg-[color-mix(in_srgb,var(--success)_14%,var(--chrome))] text-xs text-strong cursor-[var(--control-cursor,pointer)] transition-colors"
            title={`当前模型供应商：${activeProviderName}${activeProviderModel ? ` · ${activeProviderModel}` : ""}（点击管理）`}
            aria-label={`当前模型供应商 ${activeProviderName}${activeProviderModel ? ` ${activeProviderModel}` : ""}`}
          >
            <span className="w-1.5 h-1.5 rounded-full bg-success shrink-0" aria-hidden="true" />
            <ProviderIcon
              iconKey={activeProviderIconKey}
              presetId={activeProviderPresetId}
              name={activeProviderName}
              baseUrl={activeProviderBaseUrl}
              size={12}
            />
            <span className="font-medium truncate max-w-[180px]">{activeProviderName}</span>
            {activeProviderModel && (
              <>
                <span className="text-subtle shrink-0 max-[900px]:hidden" aria-hidden="true">
                  ·
                </span>
                <span className="font-mono text-[11px] text-muted truncate max-w-[190px] max-[900px]:hidden">
                  {activeProviderModel}
                </span>
              </>
            )}
          </button>
        )}
      </div>

      <div className="flex items-center gap-1.5 flex-none">
        {onToggleTerminal && (
          <button
            type="button"
            className="claude-spring-press inline-flex items-center justify-center gap-1.5 h-7 px-2.5 rounded-md border border-ds-card-border text-xs font-medium whitespace-nowrap cursor-[var(--control-cursor,pointer)] disabled:opacity-45 bg-transparent text-ink hover:bg-hover hover:text-strong hover:border-[var(--claude-border-strong)]"
            disabled={!activeProject}
            onClick={onToggleTerminal}
            title={shortcut("显示 / 隐藏内置终端 ⌘J")}
          >
            <SquareTerminal size={13} strokeWidth={1.65} aria-hidden="true" />
            <span>终端</span>
          </button>
        )}

        <button
          type="button"
          className={`claude-spring-press inline-flex items-center justify-center gap-1.5 h-7 px-2.5 rounded-md border border-ds-card-border text-xs font-medium whitespace-nowrap cursor-[var(--control-cursor,pointer)] disabled:opacity-45 ${
            layoutMode === "ide"
              ? "bg-selected border-[var(--claude-border-strong)] text-strong"
              : "bg-transparent text-ink hover:bg-hover hover:text-strong hover:border-[var(--claude-border-strong)]"
          }`}
          disabled={modePending || !activeProject}
          onClick={onToggleLayoutMode}
          aria-pressed={layoutMode === "ide"}
          title={shortcut(layoutMode === "pure" ? "切换完整 IDE ⌘⇧E" : "返回纯净对话 ⌘⇧E")}
        >
          {layoutMode === "pure" ? (
            <>
              <Code2 size={13} strokeWidth={1.65} aria-hidden="true" />
              <span>切换 IDE</span>
            </>
          ) : (
            <>
              <WarmRayMark size={13} className="text-accent" />
              <span>纯净对话</span>
            </>
          )}
        </button>

        <div className="relative">
          <button
            ref={menuTriggerRef}
            type="button"
            className={`${BTN_ICON} w-7 h-7 min-h-7 text-muted`}
            onClick={() => setMenuOpen((open) => !open)}
            aria-label="工作区菜单"
            title="工作区菜单"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-controls={menuOpen ? menuId : undefined}
          >
            <MoreHorizontal size={15} strokeWidth={1.5} aria-hidden="true" />
          </button>

          {menuOpen && (
            <>
              <div
                className="fixed inset-0 z-[39] bg-transparent"
                aria-hidden="true"
                onPointerDown={(event) => {
                  event.stopPropagation();
                  setMenuOpen(false);
                }}
              />
              <div
                ref={menuRef}
                id={menuId}
                tabIndex={-1}
                className="absolute right-0 top-full mt-1 w-52 p-1 rounded-lg bg-paper dark:bg-chrome border border-[var(--claude-border-strong)] shadow-popover z-40 focus:outline-none"
                role="menu"
                aria-label="工作区菜单"
                onKeyDown={handleMenuKeyDown}
              >
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  disabled={!activeProject}
                  className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-sm text-xs text-left whitespace-nowrap text-ink hover:enabled:bg-hover focus-visible:bg-hover focus-visible:outline-none bg-transparent border-0 transition-colors duration-[60ms] cursor-[var(--control-cursor,pointer)] disabled:opacity-45 disabled:cursor-default"
                  onClick={() => {
                    setMenuOpen(false);
                    onReloadViewport();
                  }}
                >
                  <RefreshCw size={13} strokeWidth={1.65} aria-hidden="true" />
                  <span>重新连接当前视图</span>
                </button>
                {onManageProviders && (
                  <button
                    type="button"
                    role="menuitem"
                    tabIndex={-1}
                    className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-sm text-xs text-left whitespace-nowrap text-ink hover:bg-hover focus-visible:bg-hover focus-visible:outline-none bg-transparent border-0 transition-colors duration-[60ms] cursor-[var(--control-cursor,pointer)]"
                    onClick={() => {
                      setMenuOpen(false);
                      onManageProviders();
                    }}
                  >
                    <Plug size={13} strokeWidth={1.65} aria-hidden="true" />
                    <span>管理模型供应商</span>
                  </button>
                )}
                {onNewTerminal && (
                  <button
                    type="button"
                    role="menuitem"
                    tabIndex={-1}
                    disabled={!activeProject}
                    className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-sm text-xs text-left whitespace-nowrap text-ink hover:enabled:bg-hover focus-visible:bg-hover focus-visible:outline-none bg-transparent border-0 transition-colors duration-[60ms] cursor-[var(--control-cursor,pointer)] disabled:opacity-45 disabled:cursor-default"
                    onClick={() => {
                      setMenuOpen(false);
                      onNewTerminal();
                    }}
                  >
                    <SquareTerminal size={13} strokeWidth={1.65} aria-hidden="true" />
                    <span>新建内置终端</span>
                  </button>
                )}
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-sm text-xs text-left whitespace-nowrap text-ink hover:bg-hover focus-visible:bg-hover focus-visible:outline-none bg-transparent border-0 transition-colors duration-[60ms] cursor-[var(--control-cursor,pointer)]"
                  onClick={() => {
                    setMenuOpen(false);
                    onOpenSettings();
                  }}
                >
                  <Settings size={13} strokeWidth={1.65} aria-hidden="true" />
                  <span>打开设置</span>
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </header>
  );
}
