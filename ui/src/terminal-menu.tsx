import { TerminalSquare } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { AgentIcon } from "./agent-icon";
import { ToneGlassSurface, TonePortal } from "./components/tone";
import { isKeyboardModality } from "./focus-modality";
import { animatePopover } from "./motion";
import { BTN_MENU_ITEM, GLASS_ELEVATED } from "./panel-ui";
import { useNativeOverlayMask } from "./stores/native-overlay";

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

  useNativeOverlayMask(Boolean(choice));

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
    if (isKeyboardModality()) {
      (node.querySelector<HTMLButtonElement>("button:not(:disabled)") ?? node).focus();
    } else {
      node.focus();
    }

    const dismiss = (restoreFocus = false) => {
      if (restoreFocus && anchor.isConnected) anchor.focus();
      close.current();
    };
    const outside = (event: MouseEvent) => {
      const target = event.target instanceof Node ? event.target : null;
      if (!node.contains(target) && !anchor.contains(target)) dismiss(false);
    };
    const keydown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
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
    const closeCommand = () => dismiss(isKeyboardModality());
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

  return (
    <TonePortal>
      <ToneGlassSurface
        ref={menu}
        id="terminal-create-menu"
        tabIndex={-1}
        variant="elevated"
        rounded="lg"
        className={`menu terminal-create-menu ${GLASS_ELEVATED} fixed z-40 min-w-[164px] w-max max-w-[calc(100vw-16px)] p-1 focus:outline-none [&>button>svg]:text-[var(--tone-ink-muted)] [&>button>svg]:flex-none`}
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
          <TerminalSquare size={14} strokeWidth={1.5} />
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
      </ToneGlassSurface>
    </TonePortal>
  );
}
