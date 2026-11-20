import {
  Archive,
  ChevronDown,
  FileCode2,
  Globe2,
  LoaderCircle,
  type LucideIcon,
  Monitor,
  Pencil,
  Pin,
  PinOff,
  Settings,
  TerminalSquare,
  X,
} from "lucide-react";
import type { KeyboardEvent, MouseEvent, PointerEvent } from "react";
import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AgentIcon } from "./agent-icon";
import { AnimatedPill, animatePopover, LayoutGroup, m, TRANSITION_POPOVER } from "./motion";
import { BTN_ICON } from "./panel-ui";
import { shortcut } from "./platform";
import type { CLISessionEntry } from "./session-order";
import type { TabMetadataEntry, WorkspaceMetadata, WorkspaceTab } from "./workspace-state";
import { tabName } from "./workspace-state";

export interface WorkspaceTabItem extends Omit<WorkspaceTab, "kind"> {
  kind?: WorkspaceTab["kind"];
  favicon?: string;
  historySession?: CLISessionEntry;
  sessionRunningElsewhere?: boolean;
  sessionClaudeDesktop?: boolean;
  sessionActive?: boolean;
}

function isTabPinned(saved: WorkspaceMetadata, id: string): boolean {
  if (id === "order" || id === "sessionOrder") return false;
  const entry = saved[id];
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
  return Boolean((entry as TabMetadataEntry).pinned);
}

function displayTabName(tab: WorkspaceTabItem, saved: WorkspaceMetadata): string {
  return tabName({ ...tab, kind: tab.kind || "terminal" } as WorkspaceTab, saved);
}

export interface SplitDragController {
  clear: () => void;
  hover: (id: string, clientX: number, clientY: number) => unknown;
  drop: (id: string, clientX: number, clientY: number) => boolean;
}

export interface SessionOpenErrorState {
  id?: string;
  message: string;
}

export interface TabIconProps {
  kind?: string;
  favicon?: string;
  agent?: boolean;
  accountNumber?: number;
  size?: number;
}

export function TabIcon({ kind, favicon, agent, accountNumber, size = 14 }: TabIconProps) {
  const [failed, setFailed] = useState("");
  if (kind === "terminal" && agent) {
    return <AgentIcon accountNumber={accountNumber} size={size} />;
  }
  if (kind === "terminal") return <TerminalSquare size={size} aria-hidden="true" />;
  if (kind === "editor") return <FileCode2 size={size} aria-hidden="true" />;
  if (kind === "browser-settings") return <Settings size={size} aria-hidden="true" />;
  if (
    typeof favicon === "string" &&
    favicon.length <= 8192 &&
    /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(favicon) &&
    failed !== favicon
  ) {
    return (
      <img
        src={favicon}
        className="tab-favicon flex-[0_0_auto] object-contain"
        alt=""
        width={size}
        height={size}
        draggable={false}
        onError={() => setFailed(favicon)}
      />
    );
  }
  return <Globe2 size={size} aria-hidden="true" />;
}

interface TerminalActionProps {
  label: string;
  icon: LucideIcon;
  disabled?: boolean;
  onClick: (event: MouseEvent<HTMLButtonElement>) => void;
}

function TerminalAction({ label, icon: Icon, disabled, onClick }: TerminalActionProps) {
  return (
    <button
      type="button"
      className={BTN_ICON}
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
    >
      <Icon size={13} aria-hidden="true" />
    </button>
  );
}

export interface WorkspaceTabsProps<TTab extends WorkspaceTabItem = WorkspaceTabItem> {
  tabs: readonly TTab[];
  saved: WorkspaceMetadata;
  active?: string;
  label: string;
  horizontal?: boolean;
  vertical?: boolean;
  busy?: boolean;
  ready?: boolean;
  onSelect: (id: string, focus?: boolean) => void;
  onClose: (tab: TTab, trigger?: HTMLElement | null) => void;
  onRename: (tab: TTab) => void;
  onPin: (id: string) => void;
  onReorder: (id: string, targetId: string | null, order?: readonly string[]) => void;
  splitDrag: SplitDragController;
  openingSession?: string;
  sessionOpenError?: SessionOpenErrorState | null;
}

interface DragMeasure {
  id: string;
  left: number;
  width: number;
}

interface PointerDragState {
  id: string;
  startX: number;
  startY: number;
  items: DragMeasure[];
  group: DragMeasure[];
  order: string[];
  moved: boolean;
}

interface DragLayoutState {
  id: string;
  offsets: Record<string, number>;
  widths: Record<string, number>;
}

interface ContextMenuState<TTab extends WorkspaceTabItem> {
  tab: TTab;
  left: number;
  top: number;
}

const POPOVER_MENU_CLASS =
  "menu fixed right-auto m-0 min-w-[180px] z-[44] bg-paper border border-ds-card-border rounded-md p-1.5 shadow-popover text-ink [&>button]:border-0 [&>button]:rounded-sm [&>button]:bg-transparent [&>button]:w-full [&>button]:min-h-control-md [&>button]:flex [&>button]:items-center [&>button]:justify-start [&>button]:px-2.5 [&>button]:py-1.5 [&>button]:text-sm [&>button]:gap-2 [&>button:hover:not(:disabled)]:bg-hover [&>button:focus-visible]:bg-hover";

const SIDEBAR_TAB_CLASS =
  "sidebar-tab group/row relative flex items-center rounded-[10px] mb-0.5 min-h-sidebar-row hover:bg-hover [&.active]:bg-selected [&.active]:text-strong [&.active]:font-medium [&.dragging]:opacity-50 [&.ended>button[role='tab']]:text-muted [&>button[role='tab']]:flex-1 [&>button[role='tab']]:flex [&>button[role='tab']]:items-center [&>button[role='tab']]:justify-start [&>button[role='tab']]:bg-transparent [&>button[role='tab']]:border-0 [&>button[role='tab']]:rounded-[10px] [&>button[role='tab']]:min-w-0 [&>button[role='tab']]:min-h-sidebar-row [&>button[role='tab']]:px-2 [&>button[role='tab']]:py-[3px] [&>button[role='tab']]:text-sm [&>button[role='tab']]:gap-1.5 [&>button[role='tab']]:text-inherit [&>button[role='tab']>span]:truncate [&>button[role='tab']>svg]:flex-none [&>button[role='tab']>svg]:text-muted [&.active>button[role='tab']>svg]:text-strong";

const SIDEBAR_SESSION_BTN_CLASS =
  "sidebar-session flex-1 flex items-center justify-start bg-transparent border-0 rounded-[10px] min-w-0 min-h-sidebar-row px-2 py-[3px] text-sm gap-1.5 text-inherit disabled:opacity-100 [&>span]:truncate [&>svg]:flex-none [&>svg]:text-muted";

const TERMINAL_ROW_ACTIONS_CLASS =
  "terminal-row-actions flex items-center gap-[1px] m-0 p-0 border-0 min-w-0 invisible max-w-0 overflow-hidden opacity-0 transition-opacity duration-[110ms] ease group-hover/row:visible group-hover/row:max-w-none group-hover/row:mr-0.5 group-hover/row:opacity-100 group-focus-within/row:visible group-focus-within/row:max-w-none group-focus-within/row:mr-0.5 group-focus-within/row:opacity-100 group-has-[[aria-expanded='true']]/row:visible group-has-[[aria-expanded='true']]/row:max-w-none group-has-[[aria-expanded='true']]/row:mr-0.5 group-has-[[aria-expanded='true']]/row:opacity-100 [&>button]:flex-[0_0_22px] [&>button]:w-[22px] [&>button]:min-w-[22px] [&>button]:min-h-[22px] [&>button]:h-[22px] [&>button]:p-0 [&>button]:text-muted [&>button:hover:not(:disabled)]:bg-paper [&>button:hover:not(:disabled)]:text-strong [&>button:focus-visible]:bg-paper [&>button:focus-visible]:text-strong [&>button:focus-visible]:outline-offset-[-2px]";

const BROWSER_TAB_CLASS =
  "browser-tab flex items-center flex-none min-w-0 h-[28px] relative isolate rounded-sm overflow-hidden select-none hover:bg-hover [&.active]:bg-paper [&.active]:text-strong [&.active]:shadow-[var(--shadow-xs),0_0_0_1px_var(--ds-card-border,var(--line))] [&.active:has(.motion-pill)]:bg-transparent [&.active:has(.motion-pill)]:shadow-none [&>[role='tab']]:relative [&>[role='tab']]:z-[1] [&>[role='tab']]:flex [&>[role='tab']]:items-center [&>[role='tab']]:flex-1 [&>[role='tab']]:min-w-0 [&>[role='tab']]:min-h-[26px] [&>[role='tab']]:h-full [&>[role='tab']]:justify-start [&>[role='tab']]:bg-transparent [&>[role='tab']]:border-0 [&>[role='tab']]:rounded-sm [&>[role='tab']]:gap-1.5 [&>[role='tab']]:px-2 [&>[role='tab']]:text-sm [&>[role='tab']]:text-inherit [&>[role='tab']>span]:min-w-0 [&>[role='tab']>span]:truncate [&>[role='tab']:active]:transform-none [&.dragging]:transition-none [&.dragging]:z-[2] [&.dragging]:bg-selected [&.dragging]:shadow-sm [&.dragging]:cursor-grabbing [&.dragging>[role='tab']]:cursor-grabbing [&.compact:not(.active)_.tab-close]:hidden [&.compact>[role='tab']]:px-1.5 [&.compact>[role='tab']]:gap-1 [&.tiny>[role='tab']]:px-1 [&.tiny:not(.active)>[role='tab']>span]:hidden [&.tiny_.tab-pin]:hidden [&.tiny.active_.tab-close]:hidden [&.sliver>[role='tab']]:px-0 [&.sliver>[role='tab']]:justify-center [&.sliver>[role='tab']>svg]:hidden [&.sliver>[role='tab']]:after:content-[''] [&.sliver>[role='tab']]:after:h-3 [&.sliver>[role='tab']]:after:w-0.5 [&.sliver>[role='tab']]:after:bg-muted [&.sliver>[role='tab']]:after:rounded-[2px] [&.sliver>[role='tab']]:after:opacity-50";

export function WorkspaceTabs<TTab extends WorkspaceTabItem = WorkspaceTabItem>({
  tabs,
  saved,
  active,
  label,
  horizontal = false,
  vertical = false,
  busy = false,
  ready = true,
  onSelect,
  onClose,
  onRename,
  onPin,
  onReorder,
  splitDrag,
  openingSession,
  sessionOpenError,
}: WorkspaceTabsProps<TTab>) {
  const tabGroupId = useId();
  const [menu, setMenu] = useState<ContextMenuState<TTab> | null>(null);
  const [drag, setDrag] = useState<DragLayoutState | null>(null);
  const [allOpen, setAllOpen] = useState(false);
  const [allPos, setAllPos] = useState({ top: 40, left: 8 });
  const [query, setQuery] = useState("");
  const [width, setWidth] = useState(0);
  const pointer = useRef<PointerDragState | null>(null);
  const suppressClick = useRef(false);
  const trigger = useRef<HTMLElement | null>(null);
  const allMenuRef = useRef<HTMLDivElement>(null);
  const allSearchRef = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);

  const latestRef = useRef({ tabs, horizontal, onReorder, splitDrag });
  latestRef.current = { tabs, horizontal, onReorder, splitDrag };

  useEffect(() => {
    const node = list.current;
    if (!horizontal || !node) return undefined;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) setWidth(entry.contentRect.width);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [horizontal]);

  const maxTabWidth = 196;
  const gap = tabs.length > 20 ? 1 : 3;
  const available = Math.max(0, width - gap * Math.max(0, tabs.length - 1));
  const regularWidth = Math.min(maxTabWidth, available / Math.max(1, tabs.length));
  const activeWidth =
    tabs.length > 1 && tabs.some((tab) => tab.id === active)
      ? Math.min(maxTabWidth, Math.max(regularWidth, Math.min(150, available * 0.4)))
      : regularWidth;
  const otherWidth = Math.max(0, (available - activeWidth) / Math.max(1, tabs.length - 1));
  const tabWidth = (id: string) =>
    id === active ? activeWidth : Math.min(maxTabWidth, otherWidth);

  const matchingTabs = tabs.filter((tab) =>
    `${displayTabName(tab, saved)} ${tab.url || ""}`.toLowerCase().includes(query.toLowerCase()),
  );

  const firstFocusable = tabs.findIndex((tab) =>
    tab.historySession
      ? !busy && openingSession !== tab.cli_session_id && !tab.sessionRunningElsewhere
      : ready || tab.kind === "terminal",
  );

  const finishDrag = useCallback(
    (commit: boolean, event?: { clientX: number; clientY: number }) => {
      const current = pointer.current;
      pointer.current = null;
      setDrag(null);
      latestRef.current.splitDrag.clear();
      if (!current?.moved) return;
      suppressClick.current = true;
      if (!commit || !event) return;
      const { clientX, clientY } = event;
      if (
        !latestRef.current.tabs.find((tab) => tab.id === current.id)?.historySession &&
        latestRef.current.splitDrag.drop(current.id, clientX, clientY)
      ) {
        return;
      }
      const over = document.elementFromPoint(clientX, clientY);
      if (!list.current?.contains(over)) return;
      if (latestRef.current.horizontal) {
        latestRef.current.onReorder(current.id, null, current.order);
      } else {
        const target = over?.closest<HTMLElement>("[data-tab-id]")?.dataset.tabId;
        if (target && target !== current.id) latestRef.current.onReorder(current.id, target);
      }
    },
    [],
  );

  const isDragging = Boolean(drag);
  useEffect(() => {
    if (!isDragging) return undefined;
    const cancel = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      finishDrag(false);
    };
    document.addEventListener("keydown", cancel, true);
    return () => document.removeEventListener("keydown", cancel, true);
  }, [isDragging, finishDrag]);

  useEffect(() => () => latestRef.current.splitDrag.clear(), []);

  const startDrag = (event: PointerEvent<HTMLDivElement>, tab: TTab) => {
    suppressClick.current = false;
    const targetNode = event.target instanceof Element ? event.target : null;
    if (
      busy ||
      (!ready && tab.kind !== "terminal") ||
      event.button !== 0 ||
      !event.isPrimary ||
      targetNode?.closest(".tab-close, .terminal-row-actions, .session-owner") ||
      !list.current
    ) {
      return;
    }
    const items: DragMeasure[] = Array.from(
      list.current.querySelectorAll<HTMLElement>(":scope > [data-tab-id]"),
    )
      .map((node) => ({
        id: node.dataset.tabId || "",
        left: node.offsetLeft,
        width: node.getBoundingClientRect().width,
      }))
      .filter((item) => item.id);
    const group =
      horizontal || vertical
        ? items.filter((item) => isTabPinned(saved, item.id) === isTabPinned(saved, tab.id))
        : items;
    pointer.current = {
      id: tab.id,
      startX: event.clientX,
      startY: event.clientY,
      items,
      group,
      order: items.map((item) => item.id),
      moved: false,
    };
    const captureTarget = targetNode?.closest("button") || event.currentTarget;
    captureTarget.setPointerCapture?.(event.pointerId);
  };

  const moveDrag = (event: PointerEvent<HTMLDivElement>) => {
    const current = pointer.current;
    if (!current) return;
    if (!event.buttons) {
      finishDrag(false);
      return;
    }
    let dx = event.clientX - current.startX;
    if (!current.moved && Math.hypot(dx, event.clientY - current.startY) < 5) return;
    current.moved = true;
    const dropSide = tabs.find((tab) => tab.id === current.id)?.historySession
      ? null
      : splitDrag.hover(current.id, event.clientX, event.clientY);
    if (!horizontal || dropSide) {
      setDrag({ id: current.id, offsets: {}, widths: {} });
      return;
    }
    const item = current.items.find((entry) => entry.id === current.id);
    const firstGroup = current.group[0];
    const lastGroup = current.group.at(-1);
    const firstItem = current.items[0];
    if (!item || !firstGroup || !lastGroup || !firstItem) return;

    const center = item.left + item.width / 2 + dx;
    dx = Math.max(
      firstGroup.left - item.left,
      Math.min(dx, lastGroup.left + lastGroup.width - item.left - item.width),
    );
    const rest = current.group.filter((other) => other.id !== item.id);
    const target = rest.filter((other) => center > other.left + other.width / 2).length;
    const groupOrder = rest.map((other) => other.id);
    groupOrder.splice(target, 0, item.id);
    let at = 0;
    current.order = current.items.map((other) =>
      current.group.includes(other) ? (groupOrder[at++] ?? other.id) : other.id,
    );
    let left = firstItem.left;
    const offsets: Record<string, number> = {};
    for (const id of current.order) {
      const original = current.items.find((other) => other.id === id);
      if (!original) continue;
      offsets[id] = id === item.id ? dx : left - original.left;
      left += original.width + gap;
    }
    setDrag({
      id: item.id,
      offsets,
      widths: Object.fromEntries(current.items.map((entry) => [entry.id, entry.width])),
    });
  };

  const showMenu = (
    tab: TTab,
    event: MouseEvent<HTMLButtonElement> | KeyboardEvent<HTMLButtonElement>,
  ) => {
    event.preventDefault();
    if (!horizontal && !vertical) {
      event.currentTarget.focus();
      event.currentTarget.parentElement
        ?.querySelector<HTMLButtonElement>(".terminal-row-actions button:not(:disabled)")
        ?.focus();
      return;
    }
    trigger.current = event.currentTarget;
    const rect = event.currentTarget.getBoundingClientRect();
    setMenu({
      tab,
      left: Math.max(8, Math.min(rect.left, window.innerWidth - 200)),
      top: Math.max(8, Math.min(rect.bottom + 4, window.innerHeight - 136)),
    });
  };

  useEffect(() => {
    void tabs.length;
    void active;
    if (horizontal) return;
    list.current
      ?.querySelector('[aria-selected="true"]')
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [active, horizontal, tabs.length]);

  useLayoutEffect(() => {
    if (!allOpen || !trigger.current) return undefined;
    const updatePosition = () => {
      if (!trigger.current?.isConnected) return;
      const rect = trigger.current.getBoundingClientRect();
      const menuWidth = Math.min(300, window.innerWidth - 16);
      const left = Math.max(8, Math.min(rect.right - menuWidth, window.innerWidth - menuWidth - 8));
      const top = Math.min(rect.bottom + 4, window.innerHeight - 80);
      setAllPos({ top, left });
    };
    updatePosition();
    if (allMenuRef.current)
      animatePopover(allMenuRef.current, { y: -4, scale: 0.98, duration: 0.14 });
    allSearchRef.current?.focus();
    window.addEventListener("resize", updatePosition);
    return () => window.removeEventListener("resize", updatePosition);
  }, [allOpen]);

  useEffect(() => {
    if (!menu && !allOpen) return undefined;
    const dismiss = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setMenu(null);
        setAllOpen(false);
        trigger.current?.focus();
      }
    };
    const outside = (event: globalThis.MouseEvent) => {
      const target = event.target instanceof Node ? event.target : null;
      if (allMenuRef.current?.contains(target) || trigger.current?.contains(target)) return;
      setAllOpen(false);
    };
    document.addEventListener("keydown", dismiss);
    document.addEventListener("click", outside, true);
    return () => {
      document.removeEventListener("keydown", dismiss);
      document.removeEventListener("click", outside, true);
    };
  }, [menu, allOpen]);

  const actions = menu && (
    <m.div
      className={`${POPOVER_MENU_CLASS} workspace-tab-menu`}
      style={{ top: menu.top, left: menu.left }}
      role="menu"
      aria-label="标签操作"
      initial={{ opacity: 0, y: -4, scale: 0.975 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={TRANSITION_POPOVER}
    >
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          const targetTab = menu.tab;
          setMenu(null);
          onRename(targetTab);
        }}
      >
        <Pencil size={13} aria-hidden="true" />
        重命名标签
      </button>
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          const targetId = menu.tab.id;
          setMenu(null);
          onPin(targetId);
        }}
      >
        <Pin size={13} aria-hidden="true" />
        {isTabPinned(saved, menu.tab.id) ? "取消置顶" : "置顶标签"}
      </button>
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          const targetTab = menu.tab;
          setMenu(null);
          onClose(targetTab);
        }}
      >
        <X size={14} aria-hidden="true" />
        关闭标签
        <kbd className="ml-auto text-muted text-xs">{shortcut("⌘W")}</kbd>
      </button>
    </m.div>
  );

  return (
    <>
      <LayoutGroup id={`workspace-tabs-${tabGroupId}`}>
        <div
          ref={list}
          role="tablist"
          aria-label={label}
          aria-orientation={horizontal ? "horizontal" : "vertical"}
          className={
            horizontal || vertical
              ? `browser-tabs relative flex ${vertical ? "browser-tabs-vertical flex-col items-stretch overflow-x-hidden overflow-y-auto min-h-0 p-1 gap-0.5 [&_.browser-tab]:min-h-sidebar-row [&_.browser-tab]:h-sidebar-row [&_.browser-tab>[role='tab']]:px-[7px] [&_.browser-tab.active]:shadow-[inset_2px_0_var(--focus)]" : "items-center flex-1 gap-1 min-w-0 overflow-clip self-stretch"} ${drag ? "is-dragging [&_.browser-tab]:transition-transform [&_.browser-tab]:duration-[140ms] [&_.browser-tab]:ease" : ""}`
              : "sidebar-tabs"
          }
          style={
            horizontal
              ? {
                  gap,
                  width: tabs.length * maxTabWidth + gap * Math.max(0, tabs.length - 1),
                  flex: "0 1 auto",
                }
              : undefined
          }
        >
          {tabs.map((tab, index) => {
            const title = displayTabName(tab, saved);
            const tabPinned = isTabPinned(saved, tab.id);
            const opening = Boolean(openingSession) && openingSession === tab.cli_session_id;
            const runningElsewhere = Boolean(tab.sessionRunningElsewhere);
            const runningNotice = tab.sessionClaudeDesktop
              ? "Claude Desktop 占用中，请先在 Claude Desktop 中退出此会话再接续"
              : "其他窗口占用中，退出原会话后可接续";
            const OwnerIcon = tab.sessionClaudeDesktop ? Monitor : TerminalSquare;
            const openError =
              tab.historySession && sessionOpenError && sessionOpenError.id === tab.cli_session_id
                ? sessionOpenError.message
                : "";
            const errorID = `session-open-error-${tab.cli_session_id}`;
            const itemWidth = horizontal ? tabWidth(tab.id) : maxTabWidth;
            const tabButtonProps = {
              type: "button" as const,
              "aria-busy": opening || undefined,
              "aria-describedby": openError ? errorID : undefined,
              "aria-description": runningElsewhere ? runningNotice : undefined,
              "aria-label": tab.claudeLabel ? `${title} · ${tab.claudeLabel}` : title,
              tabIndex:
                tab.id === active ||
                (!tabs.some((candidate) => candidate.id === active) && index === firstFocusable)
                  ? 0
                  : -1,
              disabled: tab.historySession
                ? busy || opening || runningElsewhere
                : !ready && tab.kind !== "terminal",
              title: runningElsewhere
                ? `${title}\n${runningNotice}`
                : tab.url
                  ? `${title}\n${tab.url}`
                  : [
                      title,
                      tab.claudeAccountNumber && `账号 ${tab.claudeAccountNumber}`,
                      tab.claudeLabel,
                    ]
                      .filter(Boolean)
                      .join(" · "),
              onClick: () => onSelect(tab.id),
              onContextMenu: (event: MouseEvent<HTMLButtonElement>) => showMenu(tab, event),
              onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => {
                if (
                  !horizontal &&
                  !vertical &&
                  event.altKey &&
                  ["ArrowUp", "ArrowDown"].includes(event.key)
                ) {
                  event.preventDefault();
                  const target = tabs[index + (event.key === "ArrowUp" ? -1 : 1)];
                  if (target) onReorder(tab.id, target.id);
                  return;
                }
                if (event.key === "F10" && event.shiftKey) {
                  showMenu(tab, event);
                  return;
                }
                const prev = horizontal ? "ArrowLeft" : "ArrowUp";
                const next = horizontal ? "ArrowRight" : "ArrowDown";
                if (![prev, next, "Home", "End"].includes(event.key) || !list.current) return;
                event.preventDefault();
                const buttons = Array.from(
                  list.current.querySelectorAll<HTMLButtonElement>(
                    '[role="tab"], .sidebar-session',
                  ),
                );
                const enabled = buttons
                  .map((button, at) => ({ button, at }))
                  .filter((item) => !item.button.disabled);
                const from = enabled.findIndex((item) => item.at === index);
                const target =
                  enabled[
                    event.key === "Home"
                      ? 0
                      : event.key === "End"
                        ? enabled.length - 1
                        : (from + (event.key === prev ? -1 : 1) + enabled.length) % enabled.length
                  ];
                target?.button.focus();
                const targetTab = target ? tabs[target.at] : undefined;
                if (targetTab && !targetTab.historySession) {
                  onSelect(targetTab.id, false);
                }
              },
            };
            const tabButtonContent = (
              <>
                <TabIcon
                  kind={tab.kind}
                  favicon={tab.favicon}
                  size={14}
                  agent={
                    tab.terminalKind === "claude" ||
                    tab.terminalKind === "claude-login" ||
                    Boolean(tab.cli_session_id) ||
                    Boolean(tab.claude_account_id)
                  }
                  accountNumber={tab.claudeAccountNumber}
                />
                <span>{title}</span>
                {tab.claudeLabel && (
                  <small className="claude-tab-profile ml-1 text-[11px] font-medium text-muted shrink-0">
                    {tab.claudeLabel}
                  </small>
                )}
                {tabPinned && <Pin size={10} className="tab-pin ml-auto" aria-hidden="true" />}
                {!horizontal &&
                  !vertical &&
                  (opening || (tab.sessionActive && !runningElsewhere)) && (
                    <LoaderCircle
                      size={12}
                      className="spin session-activity ml-auto flex-none [.tab-pin+&]:ml-0"
                      role="img"
                      aria-label={opening ? "正在打开会话" : "会话正在运行"}
                    />
                  )}
              </>
            );

            return (
              <Fragment key={tab.id}>
                <div
                  data-tab-id={tab.id}
                  className={`${horizontal || vertical ? BROWSER_TAB_CLASS : SIDEBAR_TAB_CLASS} ${runningElsewhere ? "session-occupied" : ""} ${tab.id === active ? "active" : ""} ${tab.closed ? "ended" : ""} ${drag?.id === tab.id ? "dragging" : ""} ${horizontal && itemWidth < 92 ? "compact" : ""} ${horizontal && itemWidth < 40 ? "tiny" : ""} ${horizontal && itemWidth < 24 ? "sliver" : ""}`}
                  style={
                    horizontal
                      ? {
                          width: drag?.widths[tab.id] ?? itemWidth,
                          transform: drag
                            ? `translateX(${drag.offsets[tab.id] || 0}px)`
                            : undefined,
                        }
                      : undefined
                  }
                  onPointerDown={(event) => startDrag(event, tab)}
                  onPointerMove={moveDrag}
                  onPointerUp={(event) => finishDrag(true, event)}
                  onPointerCancel={() => finishDrag(false)}
                  onLostPointerCapture={() => {
                    if (pointer.current) finishDrag(false);
                  }}
                  onClickCapture={(event) => {
                    if (suppressClick.current) {
                      event.preventDefault();
                      event.stopPropagation();
                      suppressClick.current = false;
                    }
                  }}
                >
                  {(horizontal || vertical) && !drag && tab.id === active && (
                    <AnimatedPill
                      layoutId={`active-tab-pill-${tabGroupId}`}
                      className="motion-pill motion-pill--tab"
                    />
                  )}
                  {tab.historySession ? (
                    <button {...tabButtonProps} className={SIDEBAR_SESSION_BTN_CLASS}>
                      {tabButtonContent}
                    </button>
                  ) : (
                    <button {...tabButtonProps} role="tab" aria-selected={tab.id === active}>
                      {tabButtonContent}
                    </button>
                  )}
                  {!horizontal && !vertical && runningElsewhere && (
                    <button
                      type="button"
                      className="session-owner inline-flex items-center justify-center flex-[0_0_22px] h-[22px] mr-0.5 border-0 bg-transparent p-0 rounded-xs text-muted cursor-help hover:text-strong hover:bg-paper focus-visible:text-strong focus-visible:bg-paper focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-[-2px]"
                      aria-label={runningNotice}
                      title={runningNotice}
                    >
                      <OwnerIcon size={13} aria-hidden="true" />
                    </button>
                  )}
                  {horizontal || vertical ? (
                    <button
                      type="button"
                      className={`${BTN_ICON} tab-close relative z-[1] w-5 h-5 min-h-5 mr-[3px] text-inherit`}
                      aria-label={`关闭 ${title}`}
                      disabled={busy}
                      onClick={() => onClose(tab)}
                    >
                      <X size={12} aria-hidden="true" />
                    </button>
                  ) : (
                    <fieldset className={TERMINAL_ROW_ACTIONS_CLASS} aria-label={`${title} 的操作`}>
                      <TerminalAction
                        label={tabPinned ? "取消置顶" : "置顶"}
                        icon={tabPinned ? PinOff : Pin}
                        disabled={busy}
                        onClick={() => onPin(tab.id)}
                      />
                      <TerminalAction
                        label="重命名"
                        icon={Pencil}
                        disabled={busy}
                        onClick={() => onRename(tab)}
                      />
                      <TerminalAction
                        label={tab.cli_session_id ? "归档" : "关闭终端"}
                        icon={tab.cli_session_id ? Archive : X}
                        disabled={busy}
                        onClick={(event) => onClose(tab, event.currentTarget)}
                      />
                    </fieldset>
                  )}
                </div>
                {openError && (
                  <p
                    id={errorID}
                    className="sidebar-session-open-error mt-0 mb-1.5 mr-1 ml-7 text-xs leading-[1.35] text-danger break-words"
                    role="alert"
                  >
                    {openError}
                  </p>
                )}
              </Fragment>
            );
          })}
        </div>
      </LayoutGroup>
      {horizontal && (
        <div className="browser-all-tabs relative order-2 flex items-center">
          <button
            type="button"
            className={BTN_ICON}
            aria-label="搜索标签页"
            title="搜索标签页"
            aria-expanded={allOpen}
            onClick={(event) => {
              trigger.current = event.currentTarget;
              setAllOpen(!allOpen);
              setQuery("");
            }}
          >
            <ChevronDown size={14} aria-hidden="true" />
          </button>
          {allOpen &&
            createPortal(
              <div
                ref={allMenuRef}
                className={`${POPOVER_MENU_CLASS} all-tabs-menu w-[min(308px,calc(100vw-16px))] p-2`}
                style={{ top: allPos.top, left: allPos.left }}
                role="dialog"
                aria-label="搜索标签页"
              >
                <input
                  ref={allSearchRef}
                  className="w-full h-control-md px-2.5 py-[5px] mb-1.5 border border-ds-card-border rounded-sm bg-input text-ink text-sm focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-[-1px]"
                  aria-label="搜索已打开的标签页"
                  placeholder="搜索标签页…"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                />
                <div className="all-tabs-results max-h-[min(340px,60vh)] overflow-y-auto grid gap-px">
                  {matchingTabs.length === 0 && (
                    <p className="favorites-empty py-4 px-2 text-center text-muted text-xs m-0">
                      没有匹配的标签页
                    </p>
                  )}
                  {matchingTabs.map((tab) => (
                    <button
                      type="button"
                      key={tab.id}
                      className="w-full flex items-center gap-2 border-0 rounded-sm bg-transparent min-h-control-md px-2.5 py-1.5 text-sm text-ink hover:bg-hover focus-visible:bg-hover"
                      title={tab.url}
                      onClick={() => {
                        setAllOpen(false);
                        onSelect(tab.id);
                      }}
                    >
                      <TabIcon
                        kind={tab.kind}
                        favicon={tab.favicon}
                        size={14}
                        agent={
                          tab.terminalKind === "claude" ||
                          tab.terminalKind === "claude-login" ||
                          Boolean(tab.cli_session_id) ||
                          Boolean(tab.claude_account_id)
                        }
                        accountNumber={tab.claudeAccountNumber}
                      />
                      <span className="truncate flex-1 text-left">
                        {displayTabName(tab, saved)}
                      </span>
                      {tab.id === active && (
                        <span className="current-tab-marker text-2xs text-muted">当前</span>
                      )}
                    </button>
                  ))}
                </div>
              </div>,
              document.body,
            )}
        </div>
      )}
      {menu &&
        createPortal(
          <>
            <button
              type="button"
              aria-label="关闭标签菜单"
              className="menu-dismiss fixed inset-0 z-[38] m-0 p-0 border-0 bg-transparent cursor-default"
              onClick={() => setMenu(null)}
            />
            {actions}
          </>,
          document.body,
        )}
    </>
  );
}
