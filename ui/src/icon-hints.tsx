import { useEffect } from "react";
import { rectsIntersect } from "./native-browser";
import { getActiveNativeBrowserBounds } from "./stores/native-overlay";

const HINT_CLASS =
  "icon-hint tone-glass-floating fixed z-[var(--tone-z-tooltip)] inline-flex items-center gap-1.5 max-w-[min(280px,calc(100vw-16px))] px-2.5 py-[5px] border rounded-[var(--tone-radius-md)] text-[var(--tone-ink)] text-[length:var(--tone-text-xs)] leading-[1.4] whitespace-pre-line break-words pointer-events-none opacity-0 translate-y-[2px] transition-[opacity,transform] duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)] motion-reduce:transition-none data-[visible=true]:opacity-100 data-[visible=true]:translate-y-0 [&[hidden]]:hidden";

const KBD_CLASS =
  "inline-flex items-center shrink-0 px-1 py-px rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] font-mono tone-tabular text-[length:var(--tone-text-xs)] leading-[1.2] text-[var(--tone-ink-secondary)]";

const INITIAL_HOVER_DELAY_MS = 360;
const CONTINUOUS_HOVER_DELAY_MS = 120;
const CONTINUOUS_WINDOW_MS = 450;

const PAREN_SHORTCUT_RE =
  /^(.*?)\s*[（(]\s*((?:[⌘⌃⌥⇧]+[^\s()（）]+)|(?:(?:(?:Ctrl|Alt|Shift|Meta|Cmd)\+)+(?:[A-Za-z0-9,./;[\]\\`\-=]+|Esc|Enter|Tab|Space|F\d+)))\s*[）)]$/;

const TRAILING_SHORTCUT_RE =
  /^(.*?)\s+((?:[⌘⌃⌥⇧]+[^\s()（）]+)|(?:(?:(?:Ctrl|Alt|Shift|Meta|Cmd)\+)+(?:[A-Za-z0-9,./;[\]\\`\-=]+|Esc|Enter|Tab|Space|F\d+)))$/;

function splitLabelAndShortcut(
  rawLabel: string,
  explicitShortcut?: string | null,
): { text: string; shortcut: string | null } {
  const trimmed = rawLabel.trim();
  const explicit = explicitShortcut?.trim();
  if (explicit) return { text: trimmed, shortcut: explicit };
  const parenMatch = PAREN_SHORTCUT_RE.exec(trimmed);
  if (parenMatch?.[1] && parenMatch[2]) {
    return { text: parenMatch[1].trim(), shortcut: parenMatch[2].trim() };
  }
  const trailingMatch = TRAILING_SHORTCUT_RE.exec(trimmed);
  if (trailingMatch?.[1] && trailingMatch[2]) {
    return { text: trailingMatch[1].trim(), shortcut: trailingMatch[2].trim() };
  }
  return { text: trimmed, shortcut: null };
}

// One delegated hint covers both workbench surfaces, including controls rendered later.
export function IconHints(): null {
  useEffect(() => {
    const hint = document.createElement("div");
    hint.className = HINT_CLASS;
    hint.dataset.toneGlassSurface = "true";
    hint.dataset.toneGlassTier = "floating";
    hint.setAttribute("role", "tooltip");
    hint.hidden = true;
    document.body.append(hint);

    let current: HTMLElement | null = null;
    let savedTitle: string | null = null;
    let temporaryLabel = false;
    let hovering: HTMLElement | null = null;
    let focused: HTMLElement | null = null;
    let hoverTimer: ReturnType<typeof setTimeout> | undefined;
    let revealRaf: number | undefined;
    let touchTimer: ReturnType<typeof setTimeout> | undefined;
    let longPressed: HTMLElement | null = null;
    let keyboardTabFocus = false;
    let lastVisibleAt = 0;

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

    function clearHoverTimer() {
      if (hoverTimer !== undefined) {
        clearTimeout(hoverTimer);
        hoverTimer = undefined;
      }
    }

    function clearRevealRaf() {
      if (revealRaf !== undefined) {
        cancelAnimationFrame(revealRaf);
        revealRaf = undefined;
      }
    }

    function hide() {
      clearRevealRaf();
      if (current) {
        lastVisibleAt = Date.now();
      }
      if (current && savedTitle !== null && !current.hasAttribute("title")) {
        current.setAttribute("title", savedTitle);
      }
      if (current && temporaryLabel && current.getAttribute("aria-label") === savedTitle) {
        current.removeAttribute("aria-label");
      }
      current = null;
      savedTitle = null;
      temporaryLabel = false;
      delete hint.dataset.visible;
      hint.hidden = true;
    }

    function renderHintContent(rawText: string, explicitShortcut: string | null) {
      const { text, shortcut } = splitLabelAndShortcut(rawText, explicitShortcut);
      hint.replaceChildren();
      const labelSpan = document.createElement("span");
      labelSpan.textContent = text;
      hint.append(labelSpan);
      if (shortcut) {
        const kbd = document.createElement("kbd");
        kbd.className = KBD_CLASS;
        kbd.textContent = shortcut;
        hint.append(kbd);
      }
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
      const rawText =
        savedTitle ||
        element.getAttribute("aria-label") ||
        element.querySelector("img[alt]")?.getAttribute("alt") ||
        "";
      renderHintContent(rawText, element.getAttribute("data-shortcut"));
      if (savedTitle !== null) {
        if (!element.hasAttribute("aria-label")) {
          element.setAttribute("aria-label", savedTitle);
          temporaryLabel = true;
        }
        element.removeAttribute("title");
      }
      (element.closest("dialog[open]") || document.body).append(hint);
      delete hint.dataset.visible;
      hint.hidden = false;
      const box = element.getBoundingClientRect();
      const tip = hint.getBoundingClientRect();
      let left = Math.max(
        6,
        Math.min(window.innerWidth - tip.width - 6, box.left + (box.width - tip.width) / 2),
      );
      let top =
        box.bottom + 6 + tip.height <= window.innerHeight
          ? box.bottom + 6
          : Math.max(6, box.top - tip.height - 6);

      // Avoid placing tooltips over an active Electron WebContentsView, which renders above DOM.
      const nativeBounds = getActiveNativeBrowserBounds();
      if (nativeBounds && tip.width > 0 && tip.height > 0) {
        const overlapsNative = (x: number, y: number) =>
          rectsIntersect({ x, y, width: tip.width, height: tip.height }, nativeBounds, 2);
        if (overlapsNative(left, top)) {
          const aboveTop = box.top - tip.height - 6;
          if (aboveTop >= 4 && !overlapsNative(left, aboveTop)) {
            top = aboveTop;
          } else {
            const leftOfNative = nativeBounds.x - tip.width - 8;
            if (leftOfNative >= 6 && !overlapsNative(leftOfNative, top)) {
              left = leftOfNative;
            } else {
              const aboveNative = nativeBounds.y - tip.height - 4;
              if (aboveNative >= 4 && !overlapsNative(left, aboveNative)) {
                top = aboveNative;
              }
            }
          }
        }
      }
      hint.style.left = `${left}px`;
      hint.style.top = `${top}px`;

      // Trigger crisp 100ms fade-in on the next frame (skipped automatically under reduced motion).
      revealRaf = requestAnimationFrame(() => {
        revealRaf = undefined;
        if (current === element && !hint.hidden) {
          hint.dataset.visible = "true";
        }
      });
    }

    function scheduleHoverShow(target: HTMLElement) {
      clearHoverTimer();
      const isContinuous =
        current !== null ||
        (lastVisibleAt > 0 && Date.now() - lastVisibleAt <= CONTINUOUS_WINDOW_MS);
      const delay = isContinuous ? CONTINUOUS_HOVER_DELAY_MS : INITIAL_HOVER_DELAY_MS;
      hoverTimer = setTimeout(() => {
        hoverTimer = undefined;
        if (hovering === target) {
          show(target);
        }
      }, delay);
    }

    function over(event: PointerEvent) {
      if (event.pointerType === "touch") return;
      const next = candidate(event.target);
      if (next === hovering) return;
      hovering = next;
      if (hovering) {
        scheduleHoverShow(hovering);
      } else {
        clearHoverTimer();
      }
    }

    function out(event: PointerEvent) {
      const related = event.relatedTarget instanceof Node ? event.relatedTarget : null;
      if (event.pointerType === "touch" || !hovering || hovering.contains(related)) return;
      hovering = null;
      clearHoverTimer();
      if (focused) show(focused);
      else hide();
    }

    function focus(event: FocusEvent) {
      const element = candidate(event.target);
      if (!element) return;
      if (!keyboardTabFocus) return;
      clearHoverTimer();
      focused = element;
      show(focused);
    }

    function blur(event: FocusEvent) {
      if (focused === event.target) {
        focused = null;
        if (hovering) scheduleHoverShow(hovering);
        else hide();
      }
    }

    function down(event: PointerEvent) {
      keyboardTabFocus = false;
      clearHoverTimer();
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
      clearHoverTimer();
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
        clearHoverTimer();
        hide();
      } else if (event.key === "Tab" || event.key.startsWith("Arrow")) {
        keyboardTabFocus = true;
      } else {
        keyboardTabFocus = false;
      }
    }

    function dismiss() {
      clearHoverTimer();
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
