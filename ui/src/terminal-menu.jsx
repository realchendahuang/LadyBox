import React, { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { TerminalSquare } from "lucide-react";
import { AgentIcon } from "./agent-icon";
import { animatePopover } from "./motion";

export function TerminalMenu({ choice, busy, onClose, onSelect }) {
  const menu = useRef(null);
  const close = useRef(onClose);
  const [coords, setCoords] = useState({ top: -9999, left: -9999 });
  close.current = onClose;

  useLayoutEffect(() => {
    const node = menu.current;
    const anchor = choice?.anchor;
    if (!node || !anchor?.isConnected) {
      close.current();
      return;
    }
    const position = () => {
      if (!anchor.isConnected || !menu.current) return;
      const rect = anchor.getBoundingClientRect();
      const box = menu.current.getBoundingClientRect();
      const width = box.width || 168;
      const height = box.height || 72;
      const left = Math.max(
        8,
        Math.min(rect.right - width, window.innerWidth - width - 8),
      );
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
    node.querySelector("button:not(:disabled)")?.focus();
    const dismiss = (restoreFocus = false) => {
      if (restoreFocus && anchor.isConnected) anchor.focus();
      close.current();
    };
    const outside = (event) => {
      if (!node.contains(event.target) && !anchor.contains(event.target))
        dismiss();
    };
    const keydown = (event) => {
      if (event.key === "Escape" || event.key === "Tab") {
        if (event.key === "Escape") event.preventDefault();
        event.stopPropagation();
        dismiss(true);
      } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
        event.preventDefault();
        const items = [...node.querySelectorAll("button:not(:disabled)")];
        const index = items.indexOf(document.activeElement);
        const next =
          event.key === "Home"
            ? 0
            : event.key === "End"
              ? items.length - 1
              : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) %
                items.length;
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
      className="menu terminal-create-menu"
      style={{ top: coords.top, left: coords.left }}
      role="menu"
      aria-label="新建终端"
    >
      <button role="menuitem" disabled={busy} onClick={() => onSelect("shell")}>
        <TerminalSquare size={14} />
        普通终端
      </button>
      <button role="menuitem" disabled={busy} onClick={() => onSelect("claude")}>
        <AgentIcon size={14} />
        Claude 终端
      </button>
    </div>,
    document.body,
  );
}
