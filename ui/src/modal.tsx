import { Dialog as BaseDialog } from "@base-ui/react/dialog";
import { X } from "lucide-react";
import {
  type CSSProperties,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  TONE_ICON_STROKE,
  ToneButton,
  ToneGlassSurfaceContext,
  ToneGlassTierContext,
  useModalStack,
  useToneBasePortal,
} from "./components/tone";
import { isKeyboardModality, setFocusModality } from "./focus-modality";
import {
  animatePopover,
  m,
  TONE_EASE_OUT,
  TONE_EXIT_TRANSITION,
  TONE_SPRING_FLUID,
} from "./motion";
import { useNativeOverlayMask } from "./stores/native-overlay";

export type ModalSize = "default" | "wide" | "lg" | "xl";

export interface ModalProps {
  title: string;
  children?: ReactNode;
  onClose?: () => void;
  wide?: boolean;
  size?: ModalSize;
  compact?: boolean;
  seamless?: boolean;
  headerExtra?: ReactNode;
  footer?: ReactNode;
  anchor?: HTMLElement | null;
}

const MODAL_DIALOG_SELECTOR = '[role="dialog"], [role="alertdialog"]';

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
  size,
  compact = false,
  seamless = false,
  headerExtra,
  footer,
  anchor,
}: ModalProps) {
  const panel = useRef<HTMLDivElement | null>(null);
  const [panelRev, setPanelRev] = useState(0);
  const setPanelRef = useCallback((node: HTMLDivElement | null) => {
    const changed = panel.current !== node;
    panel.current = node;
    if (changed) setPanelRev((rev) => rev + 1);
  }, []);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useNativeOverlayMask(true);
  const portal = useToneBasePortal();
  const { isTop, zIndex } = useModalStack(true);
  const isTopRef = useRef(isTop);
  isTopRef.current = isTop;

  useLayoutEffect(() => {
    void panelRev;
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
  }, [anchor, panelRev]);

  const previousFocusRef = useRef<HTMLElement | null>(null);
  const closedByKeyboardRef = useRef(false);

  useEffect(() => {
    previousFocusRef.current = anchor || (document.activeElement as HTMLElement | null);
    closedByKeyboardRef.current = false;

    const isTopModal = () => {
      if (!isTopRef.current) return false;
      const node = panel.current;
      if (!node) return true;
      const allDialogs = [...document.querySelectorAll(MODAL_DIALOG_SELECTOR)];
      const ownIdx = allDialogs.indexOf(node);
      return (
        ownIdx < 0 ||
        !allDialogs.slice(ownIdx + 1).some((other) => !other.hasAttribute("data-tone-modal-stack"))
      );
    };

    const key = (e: KeyboardEvent) => {
      if (!isTopModal()) return;
      if (e.key === "Escape") {
        if (
          e.target instanceof Element &&
          e.target.closest('[role="combobox"][aria-expanded="true"]')
        ) {
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        closedByKeyboardRef.current = true;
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
      if (isTopModal()) {
        closeRef.current?.();
      }
    };

    document.addEventListener("cage-close-modal", closeEvent);
    document.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("keydown", key, true);
      document.removeEventListener("cage-close-modal", closeEvent);
      const previous = previousFocusRef.current;
      if ((closedByKeyboardRef.current || isKeyboardModality()) && previous?.isConnected) {
        previous.focus?.();
      }
    };
  }, [anchor]);

  useEffect(() => {
    void panelRev;
    const node = panel.current;
    if (!node) return;
    findInitialFocusTarget(node, isKeyboardModality()).focus();
  }, [panelRev]);

  const scrimClasses = anchor
    ? "modal-scrim anchored-modal-scrim macos-titlebar-no-drag overscroll-contain select-auto fixed inset-0 z-[var(--tone-z-modal)] flex items-center justify-center p-4 max-[520px]:p-2.5 bg-transparent"
    : "modal-scrim tone-modal-scrim bg-[var(--tone-scrim)] macos-titlebar-no-drag overscroll-contain select-auto fixed inset-0 z-[var(--tone-z-modal)] flex items-center justify-center p-4 max-[520px]:p-2.5";

  const resolvedSize: ModalSize = size ?? (wide ? "wide" : "default");
  const isLargeModal = resolvedSize === "lg" || resolvedSize === "xl";
  const sizeClass =
    resolvedSize === "xl"
      ? "wide xl w-[min(1020px,100%)]"
      : resolvedSize === "lg"
        ? "wide lg w-[min(780px,100%)]"
        : resolvedSize === "wide"
          ? seamless
            ? "wide w-[min(520px,100%)]"
            : "wide w-[min(580px,100%)]"
          : "w-[min(440px,100%)]";

  const panelClasses = [
    "modal tn-prose-cjk tone-glass-floating tone-focus relative flex flex-col border text-[var(--tone-ink)] overflow-visible focus:outline-none focus-visible:shadow-[var(--tone-shadow-focus)]",
    sizeClass,
    compact ? "compact" : "",
    anchor
      ? "fixed w-[min(296px,calc(100vw-16px))] max-h-[calc(100dvh-16px)] rounded-[var(--tone-radius-xl)]"
      : isLargeModal
        ? "max-h-[calc(100dvh-36px)] rounded-[var(--tone-radius-xl)]"
        : "max-h-[calc(100dvh-32px)] rounded-[var(--tone-radius-xl)]",
    seamless
      ? "[&_.modal-body]:flex-1 [&_.modal-body]:min-h-0 [&_.modal-body]:px-6 [&_.modal-body]:pt-2 [&_.modal-body]:pb-3 [&_.modal-body]:overflow-auto [&_.modal-body>p]:leading-[1.6] [&_.modal-body>p]:text-[length:var(--tone-text-base)] [&_.modal-body>p]:text-[var(--tone-ink)] [&_.modal-body>p]:m-0"
      : isLargeModal
        ? "[&_.modal-body]:flex-1 [&_.modal-body]:min-h-0 [&_.modal-body]:px-6 [&_.modal-body]:py-5 [&_.modal-body]:overflow-auto [&_.modal-body>p]:leading-[1.6] [&_.modal-body>p]:text-[length:var(--tone-text-base)] [&_.modal-body>p]:text-[var(--tone-ink)] [&_.modal-body>p]:m-0"
        : "[&_.modal-body]:flex-1 [&_.modal-body]:min-h-0 [&_.modal-body]:px-5 [&_.modal-body]:py-[18px] [&_.modal-body]:overflow-auto [&_.modal-body>p]:leading-[1.6] [&_.modal-body>p]:text-[length:var(--tone-text-base)] [&_.modal-body>p]:text-[var(--tone-ink)] [&_.modal-body>p]:m-0",
    anchor
      ? "[&_.modal-body]:px-3 [&_.modal-body]:pt-0 [&_.modal-body]:pb-2.5 [&_.modal-body>p]:text-[length:var(--tone-text-sm)] [&_.modal-body>p]:leading-[1.55] [&_.modal-body>p]:text-[var(--tone-ink-muted)]"
      : "",
  ]
    .filter(Boolean)
    .join(" ");

  const panelRadiusStyle = (
    anchor
      ? {
          position: "fixed",
          "--tone-parent-radius": "var(--tone-radius-xl)",
          "--tone-parent-pad": "8px",
          "--tone-radius-concentric": "calc(var(--tone-radius-xl) - 8px)",
        }
      : {
          "--tone-parent-radius": "var(--tone-radius-xl)",
          "--tone-parent-pad": "8px",
          "--tone-radius-concentric": "calc(var(--tone-radius-xl) - 8px)",
        }
  ) as CSSProperties & Record<string, string>;

  const contentWrapperClasses = anchor
    ? "modal-content flex-1 min-h-0 flex flex-col overflow-hidden [&:not(:has(.modal-body))]:overflow-auto [&:not(:has(.modal-body))]:px-3 [&:not(:has(.modal-body))]:pt-0 [&:not(:has(.modal-body))]:pb-2.5"
    : seamless
      ? "modal-content flex-1 min-h-0 flex flex-col overflow-hidden [&:not(:has(.modal-body))]:overflow-auto [&:not(:has(.modal-body))]:px-6 [&:not(:has(.modal-body))]:pt-2 [&:not(:has(.modal-body))]:pb-3"
      : "modal-content flex-1 min-h-0 flex flex-col overflow-hidden [&:not(:has(.modal-body))]:overflow-auto [&:not(:has(.modal-body))]:px-5 [&:not(:has(.modal-body))]:py-[18px]";

  return (
    <>
      <span ref={portal.probeRef} style={{ display: "none" }} aria-hidden="true" />
      <BaseDialog.Root
        open
        modal={false}
        disablePointerDismissal
        onOpenChange={(_next, details) => {
          details.cancel();
        }}
      >
        <BaseDialog.Portal container={portal.container}>
          <div
            data-tone-portal-layer="true"
            {...portal.attrs}
            className={portal.className || undefined}
            style={{
              display: "contents",
              ...(portal.inlineVars as CSSProperties),
            }}
          >
            <BaseDialog.Viewport
              render={
                <m.div
                  initial={anchor ? false : { opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0, transition: TONE_EXIT_TRANSITION }}
                  transition={{ duration: 0.16, ease: TONE_EASE_OUT }}
                />
              }
              className={scrimClasses}
              style={zIndex > 50 ? { zIndex } : undefined}
              data-macos-no-drag="true"
              onMouseDown={(e) => {
                if (e.target === e.currentTarget) onClose?.();
              }}
            >
              <BaseDialog.Popup
                ref={setPanelRef}
                initialFocus={false}
                finalFocus={false}
                render={
                  <m.section
                    initial={anchor ? false : { opacity: 0, scale: 0.965, y: 8 }}
                    animate={{ opacity: 1, scale: 1, y: 0 }}
                    exit={
                      anchor
                        ? { opacity: 0, scale: 0.97, y: -4, transition: TONE_EXIT_TRANSITION }
                        : { opacity: 0, scale: 0.97, y: 6, transition: TONE_EXIT_TRANSITION }
                    }
                    transition={TONE_SPRING_FLUID}
                  />
                }
                tabIndex={-1}
                style={panelRadiusStyle}
                data-slot="dialog"
                data-tone-modal-stack="true"
                data-tone-glass-surface="true"
                data-tone-glass-tier="floating"
                className={panelClasses}
                aria-modal="true"
                aria-label={title}
              >
                <div className="relative z-10 flex min-h-0 flex-1 flex-col overflow-hidden rounded-[inherit]">
                  <ToneGlassSurfaceContext.Provider value={true}>
                    <ToneGlassTierContext.Provider value="floating">
                      <header
                        className={
                          anchor
                            ? "modal-head flex min-h-[36px] flex-none items-center justify-between px-3 pt-2 pb-1"
                            : seamless
                              ? "modal-head flex flex-none items-center justify-between px-6 pt-5 pb-2"
                              : isLargeModal
                                ? "modal-head flex h-[56px] flex-none items-center justify-between border-b border-[var(--tone-border)] px-6"
                                : "modal-head flex h-[52px] flex-none items-center justify-between border-b border-[var(--tone-border)] px-5"
                        }
                      >
                        <div className="flex min-w-0 items-center gap-2.5">
                          <BaseDialog.Title
                            className={
                              anchor
                                ? "m-0 truncate text-[length:var(--tone-text-caption)] leading-[1.3] font-semibold text-[var(--tone-ink)]"
                                : seamless
                                  ? "m-0 truncate font-sans text-[length:var(--tone-text-xl)] leading-[1.3] font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)]"
                                  : "m-0 truncate font-sans text-[length:var(--tone-text-lg)] leading-[1.3] font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)]"
                            }
                          >
                            {title}
                          </BaseDialog.Title>
                          {headerExtra && (
                            <div className="flex shrink-0 items-center gap-2">{headerExtra}</div>
                          )}
                        </div>
                        {onClose && (
                          <BaseDialog.Close
                            render={
                              <ToneButton
                                type="button"
                                variant="ghost"
                                size="icon-sm"
                                data-modal-close="true"
                                className="close-modal rounded-full text-[var(--tone-ink-secondary)] hover:enabled:text-[var(--tone-ink)]"
                                aria-label="关闭面板"
                                onClick={onClose}
                              />
                            }
                          >
                            <X
                              size={seamless ? 16 : 15}
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                              aria-hidden="true"
                            />
                          </BaseDialog.Close>
                        )}
                      </header>
                      <div className={contentWrapperClasses}>{children}</div>
                      {footer && (
                        <footer
                          className={
                            anchor
                              ? "modal-footer flex flex-none items-center justify-end gap-2 border-t border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-3 py-2 [&_button]:text-sm"
                              : seamless
                                ? "modal-footer flex flex-none items-center justify-end gap-2.5 bg-transparent px-6 pt-2 pb-5 max-[520px]:flex-wrap max-[520px]:px-4 max-[520px]:pb-4 [&_.save-note]:max-w-[58%] [&_.save-note]:flex-1 [&_.save-note]:text-xs [&_.save-note]:text-[var(--tone-ink-muted)] max-[520px]:[&_.save-note]:max-w-full max-[520px]:[&_.save-note]:basis-full"
                                : "modal-footer flex flex-none items-center justify-end gap-2 border-t border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-5 py-3.5 max-[520px]:flex-wrap max-[520px]:px-3 max-[520px]:py-2 [&_.save-note]:max-w-[58%] [&_.save-note]:flex-1 [&_.save-note]:text-xs [&_.save-note]:text-[var(--tone-ink-muted)] max-[520px]:[&_.save-note]:max-w-full max-[520px]:[&_.save-note]:basis-full [&_button]:text-sm"
                          }
                        >
                          {footer}
                        </footer>
                      )}
                    </ToneGlassTierContext.Provider>
                  </ToneGlassSurfaceContext.Provider>
                </div>
              </BaseDialog.Popup>
            </BaseDialog.Viewport>
          </div>
        </BaseDialog.Portal>
      </BaseDialog.Root>
    </>
  );
}
