import { TerminalSquare } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AgentIcon } from "./agent-icon";
import { animatePopover } from "./motion";
import { BTN_MENU_ITEM } from "./panel-ui";

export type TerminalKindChoice = "shell" | "claude";

export interface TerminalMenuChoice {
  path: string;
  anchor: HTMLElement | null;
}

export interface TerminalMenuProps {
  choice: TerminalMenuChoice | null;
  busy?: boolean;
  onClose: () => void;
  onSelect: (kind: TerminalKindChoice) => void;
}

export function TerminalMenu({ choice, busy = false, onClose, onSelect }: TerminalMenuProps) {
  const menu = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  const [coords, setCoords] = useState({ top: -9999, left: -9999 });
  close.current = onClose;

  useLayoutEffect(() => {
    const node = menu.current;
    const anchor = choice?.anchor;
    if (!node || !anchor?.isConnected) {
      close.current();
      return undefined;
    }
    const position = () => {
      if (!anchor.isConnected || !menu.current) return;
      const rect = anchor.getBoundingClientRect();
      const box = menu.current.getBoundingClientRect();
      const width = box.width || 168;
      const height = box.height || 72;
      const left = Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8));
      const top =
        rect.bottom + 4 + height <= window.innerHeight - 8
          ? rect.bottom + 4
          : Math.max(8, rect.top - height - 4);
      setCoords({ top, left });
    };
    position();
    animatePopover(node, { y: -4, scale: 0.97, duration: 0.14 });
    anchor.setAttribute("aria-expanded", "true");
    anchor.setAttribute("aria-controls", "terminal-create-menu");
    node.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();

    const dismiss = (restoreFocus = false) => {
      if (restoreFocus && anchor.isConnected) anchor.focus();
      close.current();
    };
    const outside = (event: MouseEvent) => {
      const target = event.target instanceof Node ? event.target : null;
      if (!node.contains(target) && !anchor.contains(target)) dismiss();
    };
    const keydown = (event: KeyboardEvent) => {
      if (event.key === "Escape" || event.key === "Tab") {
        if (event.key === "Escape") event.preventDefault();
        event.stopPropagation();
        dismiss(true);
      } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
        event.preventDefault();
        const items = [...node.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
        if (!items.length) return;
        const index =
          document.activeElement instanceof HTMLButtonElement
            ? items.indexOf(document.activeElement)
            : -1;
        const next =
          event.key === "Home"
            ? 0
            : event.key === "End"
              ? items.length - 1
              : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
        items[next]?.focus();
      }
    };
    const closeCommand = () => dismiss(true);
    window.addEventListener("resize", position);
    document.addEventListener("scroll", position, true);
    document.addEventListener("click", outside, true);
    document.addEventListener("keydown", keydown, true);
    document.addEventListener("cage-close-modal", closeCommand);
    return () => {
      anchor.setAttribute("aria-expanded", "false");
      anchor.removeAttribute("aria-controls");
      window.removeEventListener("resize", position);
      document.removeEventListener("scroll", position, true);
      document.removeEventListener("click", outside, true);
      document.removeEventListener("keydown", keydown, true);
      document.removeEventListener("cage-close-modal", closeCommand);
    };
  }, [choice]);

  return createPortal(
    <div
      ref={menu}
      id="terminal-create-menu"
      className="menu terminal-create-menu fixed z-[44] min-w-[164px] w-max max-w-[calc(100vw-16px)] bg-paper border border-ds-card-border rounded-md p-1.5 shadow-popover text-ink [&>button>svg]:text-muted [&>button>svg]:flex-none"
      style={{ top: coords.top, left: coords.left }}
      role="menu"
      aria-label="新建终端"
    >
      <button
        type="button"
        className={BTN_MENU_ITEM}
        role="menuitem"
        disabled={busy}
        onClick={() => onSelect("shell")}
      >
        <TerminalSquare size={14} />
        普通终端
      </button>
      <button
        type="button"
        className={BTN_MENU_ITEM}
        role="menuitem"
        disabled={busy}
        onClick={() => onSelect("claude")}
      >
        <AgentIcon size={14} />
        Claude 终端
      </button>
    </div>,
    document.body,
  );
}
