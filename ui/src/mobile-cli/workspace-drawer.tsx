import {
  Folder,
  FolderOpen,
  Globe2,
  LoaderCircle,
  LogOut,
  type LucideIcon,
  Monitor,
  Plus,
  Settings,
  Sparkles,
} from "lucide-react";
import { type ReactNode, useEffect, useRef } from "react";
import { AnimatedDisclosure, AnimatedPill, LayoutGroup } from "../motion";
import { InlineSelect } from "./inline-select";
import { SessionRow, sortSessions } from "./session-row";
import type { DisplayTool, MobileCatalog, MobileProject, MobileSession, MobileTool } from "./types";

export interface WorkspaceToolEntry {
  id: DisplayTool;
  name: string;
  icon: LucideIcon;
}

export const workspaceTools: WorkspaceToolEntry[] = [
  { id: "browser", name: "浏览器", icon: Globe2 },
  { id: "claude", name: "Claude.ai", icon: Sparkles },
  { id: "desktop", name: "Claude Desktop", icon: Monitor },
];

export interface CodeNavigationProps {
  catalog: MobileCatalog | null;
  project: MobileProject | undefined;
  sessions: MobileSession[];
  current: string;
  creating: boolean;
  onProject: (path: string) => void;
  onSession: (id: string) => void;
  onNew: () => void;
  onAction: (kind: "pin" | "rename" | "archive", session: MobileSession) => void;
  formatTime: (value?: string) => string;
}

export function CodeNavigation({
  catalog,
  project,
  sessions,
  current,
  creating,
  onProject,
  onSession,
  onNew,
  onAction,
  formatTime,
}: CodeNavigationProps) {
  if (!catalog) {
    return (
      <p className="px-0.5 py-[11px] text-[14px] text-muted" role="status">
        正在读取项目…
      </p>
    );
  }
  if (!project) {
    return <p className="px-0.5 py-[11px] text-[14px] text-muted">暂无项目</p>;
  }
  return (
    <section aria-label="Claude Code 项目和会话">
      <div className="grid">
        <InlineSelect
          label="选择项目"
          icon={<FolderOpen size={16} />}
          value={project.path}
          disabled={creating}
          onChange={onProject}
          triggerClassName="flex w-full min-w-0 min-h-[42px] items-center gap-2 rounded-md border border-ds-card-border bg-ds-card px-[14px] py-[7px] text-[14px] text-ink [&[aria-expanded=true]>svg:last-child]:rotate-180"
          options={catalog.projects.map((p) => ({
            value: p.path,
            label: p.name,
            optionLabel: `${p.name} · ${p.path}`,
          }))}
        />
      </div>
      <div className="mt-4 mb-1 flex items-center justify-between gap-[10px]">
        <h2 className="m-0 text-[16px] leading-[1.4] font-semibold text-strong">会话</h2>
        <button
          type="button"
          className="flex min-h-[42px] cursor-pointer items-center gap-[5px] rounded-sm border-0 bg-transparent px-[10px] py-1.5 text-[14px] text-ink hover:bg-hover disabled:cursor-default disabled:opacity-48"
          onClick={onNew}
          disabled={creating || !catalog.ready}
        >
          {creating ? <LoaderCircle size={15} className="spin" /> : <Plus size={15} />}
          新建会话
        </button>
      </div>
      {sessions.length ? (
        <ul className="session-list group m-0 list-none p-0">
          {sessions.map((s) => (
            <SessionRow
              key={s.id}
              session={s}
              current={current === s.id}
              disabled={creating}
              onSelect={() => onSession(s.id)}
              onAction={onAction}
              detail={formatTime(s.updated_at)}
            />
          ))}
        </ul>
      ) : (
        <p className="px-0.5 py-[11px] text-[14px] text-muted">
          {catalog.ready ? "暂无会话" : "电脑环境未启动"}
        </p>
      )}
    </section>
  );
}

export interface ProjectTreeProps {
  catalog: MobileCatalog | null;
  projectPath: string;
  sessionID: string;
  expanded: Map<string, boolean>;
  toggle: (path: string, next: boolean) => void;
  creating: boolean;
  onNew: (project: MobileProject) => void;
  onSession: (workspace: string, sessionId: string) => void;
  onAction: (kind: "pin" | "rename" | "archive", session: MobileSession) => void;
}

export function ProjectTree({
  catalog,
  projectPath,
  sessionID,
  expanded,
  toggle,
  creating,
  onNew,
  onSession,
  onAction,
}: ProjectTreeProps) {
  const projects = catalog?.projects || [];
  return (
    <section
      className="mt-4 border-t border-ds-hairline pt-[14px]"
      aria-label="Claude Code 项目和会话"
    >
      <h2 className="m-0 mb-[7px] ml-[10px] text-[13px] leading-[1.4] font-[550] text-muted">
        Claude Code
      </h2>
      {!catalog ? (
        <p className="px-0.5 py-[11px] text-[14px] text-muted" role="status">
          正在读取项目…
        </p>
      ) : !projects.length ? (
        <p className="px-0.5 py-[11px] text-[14px] text-muted">暂无项目</p>
      ) : (
        projects.map((project, index) => {
          const path = project.path;
          const open = expanded.get(path) ?? (path === projectPath || index === 0);
          const name = projects.some((other) => other !== project && other.name === project.name)
            ? path
            : project.name;
          const sessions = catalog.sessions
            .filter((s) => (project.folders || [path]).includes(s.workspace))
            .sort(sortSessions);
          return (
            <div key={path}>
              <div className="flex items-center gap-[3px]">
                <button
                  type="button"
                  className="flex min-h-[42px] min-w-0 flex-1 cursor-pointer items-center gap-[7px] rounded-[10px] border-0 bg-transparent px-[10px] py-[5px] text-left text-[15px] font-[550] text-strong hover:bg-hover"
                  title={path}
                  aria-label={`项目 ${name}`}
                  aria-expanded={open}
                  onClick={() => toggle(path, !open)}
                >
                  {open ? (
                    <FolderOpen size={17} className="flex-none text-muted" />
                  ) : (
                    <Folder size={17} className="flex-none text-muted" />
                  )}
                  <span className="min-w-0 truncate">{name}</span>
                </button>
                <button
                  type="button"
                  className="flex min-h-[44px] w-10 flex-none cursor-pointer items-center justify-center rounded-pill border border-transparent bg-transparent p-0 transition-colors hover:bg-hover disabled:cursor-default disabled:opacity-48"
                  aria-label={`在 ${name} 新建会话`}
                  title={`在 ${name} 新建会话`}
                  disabled={creating || !catalog.ready}
                  onClick={() => onNew(project)}
                >
                  <Plus size={16} />
                </button>
              </div>
              <AnimatedDisclosure open={open}>
                <ul
                  className="m-0 mb-[5px] ml-4 list-none border-l border-ds-hairline p-0 pl-2"
                  aria-label={`${name}的会话`}
                >
                  {sessions.length ? (
                    sessions.map((s) => (
                      <SessionRow
                        key={s.id}
                        session={s}
                        current={s.id === sessionID}
                        disabled={creating}
                        onSelect={() => onSession(s.workspace, s.id)}
                        onAction={onAction}
                      />
                    ))
                  ) : (
                    <li className="px-2 pt-[7px] pb-[10px] text-[13px] text-muted">暂无会话</li>
                  )}
                </ul>
              </AnimatedDisclosure>
            </div>
          );
        })
      )}
    </section>
  );
}

export interface WorkspaceDrawerProps {
  open: boolean;
  active: MobileTool;
  name?: string;
  onClose: () => void;
  onTool: (tool: DisplayTool) => void;
  onExit: () => boolean;
  onSettings: () => void;
  nativePhone: boolean;
  children: ReactNode;
}

export function WorkspaceDrawer({
  open,
  active,
  name,
  onClose,
  onTool,
  onExit,
  onSettings,
  nativePhone,
  children,
}: WorkspaceDrawerProps) {
  const panel = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = panel.current;
    if (!dialog) return;
    let frame = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (open) {
      if (!dialog.open) dialog.showModal();
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => {
          dialog.dataset.visible = "true";
        });
      });
    } else if (dialog.open) {
      delete dialog.dataset.visible;
      if (
        typeof globalThis.matchMedia === "function" &&
        globalThis.matchMedia("(prefers-reduced-motion: reduce)").matches
      ) {
        dialog.close();
      } else {
        timer = setTimeout(() => dialog.close(), 240);
      }
    }
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
  }, [open]);

  return (
    <dialog
      className="fixed top-0 bottom-auto left-0 m-0 h-[min(100dvh,var(--mobile-height,100dvh))] max-h-none w-[min(326px,calc(100vw-42px))] max-w-none -translate-x-full overflow-auto overscroll-contain border-0 border-r border-ds-hairline bg-sidebar p-0 text-ink shadow-popover transition-transform duration-[240ms] ease-[cubic-bezier(0.22,1,0.36,1)] backdrop:bg-[rgba(15,17,21,0)] backdrop:transition-colors backdrop:duration-[220ms] backdrop:ease-[cubic-bezier(0.22,1,0.36,1)] data-[visible=true]:translate-x-0 data-[visible=true]:backdrop:bg-scrim open:flex open:flex-col open:overflow-hidden motion-reduce:transition-none motion-reduce:backdrop:transition-none"
      ref={panel}
      aria-label="工作区侧栏"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") onClose();
      }}
      onClick={(event) => {
        if (event.target !== panel.current) return;
        const rect = panel.current.getBoundingClientRect();
        if (
          event.clientX < rect.left ||
          event.clientX >= rect.right ||
          event.clientY < rect.top ||
          event.clientY >= rect.bottom
        ) {
          onClose();
        }
      }}
    >
      <header className="flex min-h-[52px] flex-none items-center gap-[10px] border-b border-ds-hairline py-1 pr-2 pl-[18px]">
        <Monitor size={18} className="flex-none" />
        <h2 className="m-0 flex-1 truncate text-[16px] leading-[1.4] font-semibold text-strong">
          {name || "远程工作台"}
        </h2>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-[14px] pt-3 pb-3">
        <LayoutGroup id="mobile-drawer-tools">
          <nav className="grid gap-[3px]" aria-label="远程工具">
            {workspaceTools.map(({ id, name: toolName, icon: Icon }) => (
              <button
                key={id}
                type="button"
                className="relative isolate flex min-h-[44px] w-full cursor-pointer items-center gap-[13px] rounded-[10px] border-0 bg-transparent px-3 py-[9px] text-left font-[550] text-ink hover:bg-hover aria-[current=page]:bg-selected aria-[current=page]:text-strong aria-[current=page]:[&:has(>.motion-pill)]:bg-transparent"
                aria-current={id === active ? "page" : undefined}
                onClick={() => onTool(id)}
              >
                {id === active && (
                  <AnimatedPill layoutId="mobile-tool-pill" className="motion-pill" />
                )}
                <Icon size={19} />
                <span>{toolName}</span>
              </button>
            ))}
          </nav>
        </LayoutGroup>
        {children}
      </div>
      <footer className="flex-none border-t border-ds-hairline px-[14px] pt-2 pb-[max(8px,env(safe-area-inset-bottom))]">
        <button
          className="flex min-h-[44px] w-full cursor-pointer items-center gap-3 rounded-[10px] border-0 bg-transparent px-3 py-2 text-[15px] text-ink no-underline hover:bg-hover"
          type="button"
          onClick={onSettings}
        >
          <Settings size={18} />
          设置
        </button>
        <a
          className="flex min-h-[44px] w-full items-center gap-3 rounded-[10px] border-0 bg-transparent px-3 py-2 text-[15px] text-ink no-underline hover:bg-hover"
          href={nativePhone ? "cage://home" : "/"}
          onClick={(event) => {
            if (onExit()) event.preventDefault();
          }}
        >
          <LogOut size={18} />
          退出
        </a>
      </footer>
    </dialog>
  );
}
