import { type CSSProperties, type RefObject, useLayoutEffect, useRef, useState } from "react";

export type SelectPopupStyle = CSSProperties & Record<string, string | number | undefined>;

const INHERITED_CSS_VARS = [
  "--ink",
  "--strong",
  "--paper",
  "--chrome",
  "--chrome-dark",
  "--line",
  "--hover",
  "--selected",
  "--focus",
  "--muted",
  "--control-cursor",
  "--ds-card-border",
  "--dh-bg-popover",
  "--dh-bg-hover",
  "--dh-border",
  "--dh-border-strong",
  "--dh-shadow-popover",
  "--dh-ink",
  "--dh-ink-muted",
  "--dh-ink-faint",
  "--dh-radius-xs",
  "--dh-radius-lg",
  "--dh-glass-bg",
  "--dh-glass-bg-elevated",
  "--dh-glass-blur",
  "--dh-glass-saturate",
  "--dh-glass-brightness",
  "--dh-glass-border",
  "--dh-glass-specular",
  "--dh-glass-specular-mid",
  "--dh-glass-specular-bottom",
  "--dh-glass-shadow",
  "--tone-bg-popover",
  "--tone-bg-hover",
  "--tone-border",
  "--tone-border-strong",
  "--tone-shadow-popover",
  "--tone-ink",
  "--tone-ink-muted",
  "--tone-ink-faint",
  "--tone-radius-xs",
  "--tone-radius-lg",
  "--tone-glass-bg",
  "--tone-glass-bg-elevated",
  "--tone-glass-fill",
  "--tone-glass-blur",
  "--tone-glass-saturate",
  "--tone-glass-brightness",
  "--tone-glass-contrast",
  "--tone-glass-border",
  "--tone-glass-specular",
  "--tone-glass-specular-mid",
  "--tone-glass-specular-bottom",
  "--tone-glass-prism-top",
  "--tone-glass-prism-mid",
  "--tone-glass-prism-bottom",
  "--tone-glass-caustic",
  "--tone-glass-floating-bg",
  "--tone-glass-floating-fill",
  "--tone-glass-floating-blur",
  "--tone-glass-floating-saturate",
  "--tone-glass-floating-border",
  "--tone-glass-floating-shadow",
  "--tone-glass-nested-bg",
  "--tone-glass-nested-fill",
  "--tone-glass-nested-border",
  "--tone-glass-nested-shadow",
  "--tone-glass-shadow",
] as const;

function isAnchorOutOfView(node: HTMLElement, rect: DOMRect): boolean {
  // Skip visibility clipping checks in non-layout environments (e.g., jsdom zero rects).
  if (rect.width === 0 && rect.height === 0) return false;
  if (
    rect.bottom <= 0 ||
    rect.top >= window.innerHeight ||
    rect.right <= 0 ||
    rect.left >= window.innerWidth
  ) {
    return true;
  }
  let ancestor = node.parentElement;
  while (ancestor && ancestor !== document.body && ancestor !== document.documentElement) {
    const overflow = getComputedStyle(ancestor);
    const clipsY = /auto|scroll|hidden|clip/.test(overflow.overflowY);
    const clipsX = /auto|scroll|hidden|clip/.test(overflow.overflowX);
    if (clipsY || clipsX) {
      const box = ancestor.getBoundingClientRect();
      if (box.width > 0 || box.height > 0) {
        if (clipsY && (rect.bottom <= box.top + 4 || rect.top >= box.bottom - 4)) return true;
        if (clipsX && (rect.right <= box.left + 4 || rect.left >= box.right - 4)) return true;
      }
    }
    ancestor = ancestor.parentElement;
  }
  return false;
}

// Both desktop and mobile mount the list outside scroll/overflow containers.
export function useSelectPopup(
  visible: boolean,
  control: RefObject<HTMLElement | null>,
  list: RefObject<HTMLElement | null>,
  count: number,
  onDismiss?: () => void,
): SelectPopupStyle {
  const [position, setPosition] = useState<SelectPopupStyle | null>(null);
  const dismissRef = useRef(onDismiss);
  dismissRef.current = onDismiss;

  useLayoutEffect(() => {
    if (!visible) return undefined;
    void count;
    const place = (fromScroll = false) => {
      const controlNode = control.current;
      const listNode = list.current;
      if (!controlNode || !listNode) return;
      if (!controlNode.isConnected) {
        dismissRef.current?.();
        return;
      }
      const rect = controlNode.getBoundingClientRect();
      if (fromScroll && isAnchorOutOfView(controlNode, rect)) {
        dismissRef.current?.();
        return;
      }
      const style = getComputedStyle(controlNode);
      const gap = 4;
      const margin = 8;
      // Avoid overlapping modal footers / dialog bottom edges when opened near the bottom of a dialog.
      const dialog = controlNode.closest<HTMLElement>('[role="dialog"]');
      const dialogFooter = dialog?.querySelector<HTMLElement>(".modal-footer, footer");
      const dialogRect = dialog?.getBoundingClientRect();
      const footerRect = dialogFooter?.getBoundingClientRect();
      const bottomLimit =
        footerRect && footerRect.height > 0 && footerRect.top > rect.top
          ? Math.min(window.innerHeight - margin, footerRect.top - 4)
          : dialogRect && dialogRect.height > 0
            ? Math.min(window.innerHeight - margin, dialogRect.bottom - margin)
            : window.innerHeight - margin;
      const topLimit =
        dialogRect && dialogRect.height > 0 ? Math.max(margin, dialogRect.top + margin) : margin;
      const below = bottomLimit - rect.bottom - gap;
      const above = rect.top - topLimit - gap;
      const desiredHeight = Math.min(listNode.scrollHeight + 8, 224);
      const upward = below < desiredHeight && above > below;
      const maxHeight = Math.max(40, Math.min(260, upward ? above : below));
      const availableWidth = Math.max(80, window.innerWidth - margin * 2);
      const rightRoom = Math.max(rect.width, window.innerWidth - rect.left - margin);
      // Full-width form controls align strictly to trigger bounds; narrow filter triggers widen within available right room.
      const naturalWidth =
        rect.width < 220
          ? Math.min(280, rightRoom, Math.max(rect.width, listNode.scrollWidth + 12))
          : rect.width;
      const width = Math.min(naturalWidth, availableWidth);
      const height = Math.min(listNode.scrollHeight + 8, maxHeight);
      const next: SelectPopupStyle = {
        position: "fixed",
        zIndex: 10000,
        boxSizing: "border-box",
        margin: 0,
        left: Math.max(margin, Math.min(rect.left, window.innerWidth - width - margin)),
        top: upward ? Math.max(topLimit, rect.top - gap - height) : rect.bottom + gap,
        width,
        maxHeight,
        fontFamily: style.fontFamily,
        fontSize: style.fontSize,
        lineHeight: style.lineHeight,
      };
      for (const key of INHERITED_CSS_VARS) {
        next[key] = style.getPropertyValue(key);
      }
      setPosition(next);
    };
    const scroll = (event: Event) => {
      if (event.target instanceof Node && !list.current?.contains(event.target)) {
        place(true);
      } else if (!(event.target instanceof Node)) {
        place(true);
      }
    };
    place(false);
    const observer =
      typeof ResizeObserver !== "undefined" && control.current
        ? new ResizeObserver(() => place(false))
        : null;
    if (observer && control.current) observer.observe(control.current);
    const onResize = () => place(false);
    window.addEventListener("resize", onResize);
    document.addEventListener("scroll", scroll, true);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", onResize);
      document.removeEventListener("scroll", scroll, true);
    };
  }, [visible, control, list, count]);
  return position || { visibility: "hidden" };
}
