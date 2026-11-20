import { useEffect } from "react";

const HINT_CLASS =
  "icon-hint fixed z-[2147483647] max-w-[min(280px,calc(100vw-16px))] px-2.5 py-[5px] border border-ds-card-border rounded-sm bg-paper text-ink shadow-popover text-xs leading-[1.4] whitespace-pre-line break-words pointer-events-none [&[hidden]]:hidden";

// One delegated hint covers both workbench surfaces, including controls rendered later.
export function IconHints(): null {
  useEffect(() => {
    const hint = document.createElement("div");
    hint.className = HINT_CLASS;
    hint.setAttribute("role", "tooltip");
    hint.hidden = true;
    document.body.append(hint);
    let current: HTMLElement | null = null;
    let savedTitle: string | null = null;
    let temporaryLabel = false;
    let hovering: HTMLElement | null = null;
    let focused: HTMLElement | null = null;
    let touchTimer: ReturnType<typeof setTimeout> | undefined;
    let longPressed: HTMLElement | null = null;
    let keyboardTabFocus = false;

    function candidate(node: EventTarget | null): HTMLElement | null {
      const element =
        node instanceof Element
          ? node.closest(
              'button, a[href], [role="button"], [role="img"][aria-label], svg[aria-label]',
            )
          : null;
      if (!(element instanceof HTMLElement || element instanceof SVGElement)) return null;
      if (element.closest(".icon-hint")) return null;
      if (element.getAttribute("aria-expanded") === "true") return null;
      const isImage = element.matches('[role="img"], svg');
      if (isImage && element.closest('button, a[href], [role="button"]')) return null;
      if (!isImage) {
        const clone = element.cloneNode(true) as Element;
        for (const child of clone.querySelectorAll(
          'svg, img, [aria-hidden="true"], .sr-only, .visually-hidden',
        )) {
          child.remove();
        }
        if ((clone.textContent ?? "").trim()) return null;
        if (!element.querySelector('svg, img, [aria-hidden="true"]')) return null;
      }
      const label =
        element.getAttribute("title") ||
        element.getAttribute("aria-label") ||
        element.querySelector("img[alt]")?.getAttribute("alt");
      return label?.trim() ? (element as HTMLElement) : null;
    }

    function hide() {
      if (current && savedTitle !== null && !current.hasAttribute("title")) {
        current.setAttribute("title", savedTitle);
      }
      if (current && temporaryLabel && current.getAttribute("aria-label") === savedTitle) {
        current.removeAttribute("aria-label");
      }
      current = null;
      savedTitle = null;
      temporaryLabel = false;
      hint.hidden = true;
    }

    function show(element: HTMLElement | null) {
      if (!element?.isConnected) {
        hide();
        return;
      }
      if (current === element) return;
      hide();
      current = element;
      savedTitle = element.getAttribute("title");
      hint.textContent =
        savedTitle ||
        element.getAttribute("aria-label") ||
        element.querySelector("img[alt]")?.getAttribute("alt") ||
        "";
      if (savedTitle !== null) {
        if (!element.hasAttribute("aria-label")) {
          element.setAttribute("aria-label", savedTitle);
          temporaryLabel = true;
        }
        element.removeAttribute("title");
      }
      (element.closest("dialog[open]") || document.body).append(hint);
      hint.hidden = false;
      const box = element.getBoundingClientRect();
      const tip = hint.getBoundingClientRect();
      const left = Math.max(
        6,
        Math.min(window.innerWidth - tip.width - 6, box.left + (box.width - tip.width) / 2),
      );
      const top =
        box.bottom + 6 + tip.height <= window.innerHeight
          ? box.bottom + 6
          : Math.max(6, box.top - tip.height - 6);
      hint.style.left = `${left}px`;
      hint.style.top = `${top}px`;
    }

    function over(event: PointerEvent) {
      if (event.pointerType === "touch") return;
      hovering = candidate(event.target);
      if (hovering) show(hovering);
    }

    function out(event: PointerEvent) {
      const related = event.relatedTarget instanceof Node ? event.relatedTarget : null;
      if (event.pointerType === "touch" || !hovering || hovering.contains(related)) return;
      hovering = null;
      if (focused) show(focused);
      else hide();
    }

    function focus(event: FocusEvent) {
      const element = candidate(event.target);
      if (!element) return;
      if (element.classList.contains("modal-close") && !keyboardTabFocus) return;
      focused = element;
      show(focused);
    }

    function blur(event: FocusEvent) {
      if (focused === event.target) {
        focused = null;
        if (hovering) show(hovering);
        else hide();
      }
    }

    function down(event: PointerEvent) {
      keyboardTabFocus = false;
      if (event.pointerType !== "touch") {
        hovering = null;
        focused = null;
        hide();
        return;
      }
      clearTimeout(touchTimer);
      longPressed = null;
      hide();
      const element = candidate(event.target);
      if (element) {
        touchTimer = setTimeout(() => {
          longPressed = element;
          show(element);
        }, 500);
      }
    }

    function up() {
      clearTimeout(touchTimer);
    }

    function move(event: PointerEvent) {
      if (event.pointerType === "touch") clearTimeout(touchTimer);
    }

    function click(event: MouseEvent) {
      const target = event.target instanceof Node ? event.target : null;
      if (longPressed?.contains(target)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        longPressed = null;
        return;
      }
      longPressed = null;
      hovering = null;
      focused = null;
      hide();
    }

    function contextMenu(event: MouseEvent) {
      const target = event.target instanceof Node ? event.target : null;
      if (longPressed?.contains(target)) event.preventDefault();
    }

    function key(event: KeyboardEvent) {
      if (event.key === "Escape") {
        keyboardTabFocus = false;
        hovering = null;
        focused = null;
        hide();
      } else if (event.key === "Tab" || event.key.startsWith("Arrow")) {
        keyboardTabFocus = true;
      } else {
        keyboardTabFocus = false;
      }
    }

    function dismiss() {
      clearTimeout(touchTimer);
      hide();
    }

    document.addEventListener("pointerover", over, true);
    document.addEventListener("pointerout", out, true);
    document.addEventListener("focusin", focus, true);
    document.addEventListener("focusout", blur, true);
    document.addEventListener("pointerdown", down, true);
    document.addEventListener("pointerup", up, true);
    document.addEventListener("pointermove", move, true);
    document.addEventListener("pointercancel", dismiss, true);
    document.addEventListener("keydown", key, true);
    document.addEventListener("click", click, true);
    document.addEventListener("contextmenu", contextMenu, true);
    document.addEventListener("scroll", dismiss, true);
    window.addEventListener("resize", dismiss);
    return () => {
      dismiss();
      document.removeEventListener("pointerover", over, true);
      document.removeEventListener("pointerout", out, true);
      document.removeEventListener("focusin", focus, true);
      document.removeEventListener("focusout", blur, true);
      document.removeEventListener("pointerdown", down, true);
      document.removeEventListener("pointerup", up, true);
      document.removeEventListener("pointermove", move, true);
      document.removeEventListener("pointercancel", dismiss, true);
      document.removeEventListener("keydown", key, true);
      document.removeEventListener("click", click, true);
      document.removeEventListener("contextmenu", contextMenu, true);
      document.removeEventListener("scroll", dismiss, true);
      window.removeEventListener("resize", dismiss);
      hint.remove();
    };
  }, []);
  return null;
}
