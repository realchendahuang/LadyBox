import { X } from "lucide-react";
import { type ReactNode, useEffect, useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { isKeyboardModality, setFocusModality } from "./focus-modality";
import { animatePopover, MOTION_EASE, m, SPRING_MODAL } from "./motion";
import { BTN_ICON } from "./panel-ui";

export interface ModalProps {
  title: string;
  children?: ReactNode;
  onClose?: () => void;
  wide?: boolean;
  compact?: boolean;
  footer?: ReactNode;
  anchor?: HTMLElement | null;
}

const FOCUSABLE_SELECTOR =
  'input:not([disabled]):not([type="hidden"]),button:not([disabled]),select:not([disabled]),textarea:not([disabled]),a[href],[tabindex]:not([tabindex="-1"])';

const TEXT_INPUT_PRIORITY_SELECTOR =
  'input:not([disabled]):not([type="hidden"]):not([type="radio"]):not([type="checkbox"]):not([type="button"]):not([type="submit"]):not([type="reset"]):not([type="range"]):not([type="color"]),textarea:not([disabled])';

const INPUT_PRIORITY_SELECTOR =
  'input:not([disabled]):not([type="hidden"]),textarea:not([disabled]),select:not([disabled])';

function isCloseButton(node: Element): boolean {
  return node.hasAttribute("data-modal-close") || node.classList.contains("close-modal");
}

function findInitialFocusTarget(panelNode: HTMLElement, keyboard: boolean): HTMLElement {
  const contentScope =
    panelNode.querySelector<HTMLElement>(".modal-body") ??
    panelNode.querySelector<HTMLElement>(".modal-content") ??
    panelNode;

  const explicitAutoFocus = [...contentScope.querySelectorAll<HTMLElement>("[autofocus]")].find(
    (node) => !node.hasAttribute("disabled") && !isCloseButton(node),
  );
  if (explicitAutoFocus) return explicitAutoFocus;

  const firstTextField = [
    ...contentScope.querySelectorAll<HTMLElement>(TEXT_INPUT_PRIORITY_SELECTOR),
  ].find((node) => !isCloseButton(node));
  if (firstTextField) return firstTextField;

  if (!keyboard) {
    return panelNode;
  }

  const firstField = [...contentScope.querySelectorAll<HTMLElement>(INPUT_PRIORITY_SELECTOR)].find(
    (node) => !isCloseButton(node),
  );
  if (firstField) return firstField;

  const primaryAction =
    panelNode.querySelector<HTMLElement>(
      ".modal-footer button.primary:not([disabled]), .modal-footer button.danger:not([disabled]), .modal-footer button[type='submit']:not([disabled])",
    ) ??
    [...contentScope.querySelectorAll<HTMLElement>("button.primary:not([disabled])")].find(
      (node) => !isCloseButton(node),
    ) ??
    [...panelNode.querySelectorAll<HTMLElement>(".modal-footer button:not([disabled])")].find(
      (node) => !isCloseButton(node),
    );
  if (primaryAction) return primaryAction;

  return panelNode;
}

export function Modal({
  title,
  children,
  onClose,
  wide = false,
  compact = false,
  footer,
  anchor,
}: ModalProps) {
  const panel = useRef<HTMLElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useLayoutEffect(() => {
    if (!anchor) return undefined;
    const node = panel.current;
    if (!node) return undefined;
    anchor.setAttribute("aria-expanded", "true");
    const position = () => {
      if (!anchor.isConnected) {
        closeRef.current?.();
        return;
      }
      const rect = anchor.getBoundingClientRect();
      const box = node.getBoundingClientRect();
      const left = Math.max(8, Math.min(rect.right - box.width, window.innerWidth - box.width - 8));
      const below = rect.bottom + 6;
      const top =
        below + box.height <= window.innerHeight - 8
          ? below
          : Math.max(8, rect.top - box.height - 6);
      node.style.left = `${left}px`;
      node.style.top = `${top}px`;
    };
    position();
    animatePopover(node, { y: -4, scale: 0.97, duration: 0.16 });
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(position) : null;
    observer?.observe(node);
    window.addEventListener("resize", position);
    document.addEventListener("scroll", position, true);
    return () => {
      anchor.removeAttribute("aria-expanded");
      observer?.disconnect();
      window.removeEventListener("resize", position);
      document.removeEventListener("scroll", position, true);
    };
  }, [anchor]);

  useEffect(() => {
    const previous = anchor || (document.activeElement as HTMLElement | null);
    let closedByKeyboard = false;
    const panelNode = panel.current;
    if (panelNode) {
      findInitialFocusTarget(panelNode, isKeyboardModality()).focus();
    }

    const key = (e: KeyboardEvent) => {
      if ([...document.querySelectorAll('[role="dialog"]')].at(-1) !== panel.current) return;
      if (e.key === "Escape") {
        if (
          e.target instanceof Element &&
          e.target.closest('[role="combobox"][aria-expanded="true"]')
        ) {
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        closedByKeyboard = true;
        setFocusModality("keyboard");
        closeRef.current?.();
      }
      if (e.key === "Tab" && panel.current) {
        const nodes = [...panel.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter(
          (n) => n.offsetParent !== null,
        );
        if (!nodes.length) return;
        const index =
          document.activeElement instanceof HTMLElement
            ? nodes.indexOf(document.activeElement)
            : -1;
        if (e.shiftKey && index <= 0) {
          e.preventDefault();
          nodes.at(-1)?.focus();
        } else if (!e.shiftKey && (index === nodes.length - 1 || index < 0)) {
          e.preventDefault();
          nodes[0]?.focus();
        }
      }
    };

    const closeEvent = () => {
      if ([...document.querySelectorAll('[role="dialog"]')].at(-1) === panel.current) {
        closeRef.current?.();
      }
    };

    document.addEventListener("cage-close-modal", closeEvent);
    document.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("keydown", key, true);
      document.removeEventListener("cage-close-modal", closeEvent);
      if ((closedByKeyboard || isKeyboardModality()) && previous?.isConnected) {
        previous.focus?.();
      }
    };
  }, [anchor]);

  const scrimClasses = anchor
    ? "modal-scrim anchored-modal-scrim macos-titlebar-no-drag overscroll-contain select-auto fixed inset-0 z-50 flex items-center justify-center p-4 max-[520px]:p-2.5 bg-transparent"
    : "modal-scrim macos-titlebar-no-drag overscroll-contain select-auto fixed inset-0 z-50 flex items-center justify-center p-4 max-[520px]:p-2.5 bg-scrim backdrop-blur-[2px]";

  const panelClasses = [
    "modal flex flex-col border border-[var(--claude-border-strong)] bg-paper dark:bg-[var(--claude-bg-elevated)] text-ink overflow-hidden outline-none",
    wide ? "wide w-[min(580px,100%)]" : "w-[min(440px,100%)]",
    compact ? "compact" : "",
    anchor
      ? "fixed w-[min(296px,calc(100vw-16px))] max-h-[calc(100dvh-16px)] rounded-lg shadow-popover"
      : "max-h-[calc(100dvh-32px)] rounded-xl shadow-modal",
    "[&_.modal-body]:flex-1 [&_.modal-body]:min-h-0 [&_.modal-body]:px-5 [&_.modal-body]:py-[18px] [&_.modal-body]:overflow-auto [&_.modal-body>p]:leading-[1.6] [&_.modal-body>p]:text-base [&_.modal-body>p]:text-ink [&_.modal-body>p]:m-0",
    anchor
      ? "[&_.modal-body]:px-3 [&_.modal-body]:pt-0 [&_.modal-body]:pb-2.5 [&_.modal-body>p]:text-xs [&_.modal-body>p]:leading-[1.55] [&_.modal-body>p]:text-muted"
      : "",
  ]
    .filter(Boolean)
    .join(" ");

  const contentWrapperClasses = anchor
    ? "modal-content flex-1 min-h-0 flex flex-col overflow-hidden [&:not(:has(.modal-body))]:overflow-auto [&:not(:has(.modal-body))]:px-3 [&:not(:has(.modal-body))]:pt-0 [&:not(:has(.modal-body))]:pb-2.5"
    : "modal-content flex-1 min-h-0 flex flex-col overflow-hidden [&:not(:has(.modal-body))]:overflow-auto [&:not(:has(.modal-body))]:px-5 [&:not(:has(.modal-body))]:py-[18px]";

  const modalContent = (
    <m.div
      className={scrimClasses}
      data-macos-no-drag="true"
      initial={anchor ? false : { opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0, transition: { duration: anchor ? 0.12 : 0.14, ease: MOTION_EASE } }}
      transition={{ duration: 0.16, ease: MOTION_EASE }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose?.();
      }}
    >
      <m.section
        ref={panel}
        tabIndex={-1}
        className={panelClasses}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        initial={anchor ? false : { opacity: 0, scale: 0.965, y: 8 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        exit={
          anchor
            ? { opacity: 0, scale: 0.97, y: -4, transition: { duration: 0.12, ease: MOTION_EASE } }
            : { opacity: 0, scale: 0.97, y: 6, transition: { duration: 0.14, ease: MOTION_EASE } }
        }
        transition={SPRING_MODAL}
      >
        <header
          className={
            anchor
              ? "modal-head flex items-center justify-between min-h-[36px] px-3 pt-2 pb-1 flex-none"
              : "modal-head h-[52px] flex items-center justify-between px-5 border-b border-ds-hairline flex-none"
          }
        >
          <h2
            className={
              anchor
                ? "text-sm font-medium text-strong m-0"
                : "font-serif text-[17px] font-medium tracking-[-0.01em] text-strong m-0"
            }
          >
            {title}
          </h2>
          {onClose && (
            <button
              type="button"
              data-modal-close="true"
              className={`${BTN_ICON} close-modal text-muted hover:enabled:text-strong`}
              aria-label="关闭面板"
              onClick={onClose}
            >
              <X size={15} strokeWidth={1.5} aria-hidden="true" />
            </button>
          )}
        </header>
        <div className={contentWrapperClasses}>{children}</div>
        {footer && (
          <footer
            className={
              anchor
                ? "modal-footer flex items-center justify-end gap-2 px-3 py-2 border-t border-ds-hairline bg-paper dark:bg-[var(--claude-bg-elevated)] flex-none [&_button]:text-sm"
                : "modal-footer flex items-center justify-end gap-2 px-5 py-3.5 max-[520px]:px-3 max-[520px]:py-2 max-[520px]:flex-wrap border-t border-ds-hairline bg-ds-card dark:bg-chrome flex-none [&_button]:text-sm [&_.save-note]:text-xs [&_.save-note]:text-muted [&_.save-note]:flex-1 [&_.save-note]:max-w-[58%] max-[520px]:[&_.save-note]:basis-full max-[520px]:[&_.save-note]:max-w-full"
            }
          >
            {footer}
          </footer>
        )}
      </m.section>
    </m.div>
  );

  return typeof document !== "undefined" ? createPortal(modalContent, document.body) : modalContent;
}
