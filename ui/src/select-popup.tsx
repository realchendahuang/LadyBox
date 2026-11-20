import { type CSSProperties, type RefObject, useLayoutEffect, useState } from "react";

export type SelectPopupStyle = CSSProperties & Record<string, string | number | undefined>;

const INHERITED_CSS_VARS = [
  "--ink",
  "--strong",
  "--paper",
  "--line",
  "--hover",
  "--selected",
  "--focus",
  "--muted",
  "--control-cursor",
] as const;

// Both desktop and mobile mount the list outside scroll/overflow containers.
export function useSelectPopup(
  visible: boolean,
  control: RefObject<HTMLElement | null>,
  list: RefObject<HTMLElement | null>,
  count: number,
): SelectPopupStyle {
  const [position, setPosition] = useState<SelectPopupStyle | null>(null);
  useLayoutEffect(() => {
    if (!visible) return undefined;
    void count;
    const place = () => {
      const controlNode = control.current;
      const listNode = list.current;
      if (!controlNode || !listNode) return;
      const rect = controlNode.getBoundingClientRect();
      const style = getComputedStyle(controlNode);
      const gap = 4;
      const margin = 8;
      const below = window.innerHeight - rect.bottom - gap - margin;
      const above = rect.top - gap - margin;
      const upward = below < Math.min(listNode.scrollHeight + 8, 224) && above > below;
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
        top: upward ? Math.max(margin, rect.top - gap - height) : rect.bottom + gap,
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
        place();
      } else if (!(event.target instanceof Node)) {
        place();
      }
    };
    place();
    const observer =
      typeof ResizeObserver !== "undefined" && control.current ? new ResizeObserver(place) : null;
    if (observer && control.current) observer.observe(control.current);
    window.addEventListener("resize", place);
    document.addEventListener("scroll", scroll, true);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", place);
      document.removeEventListener("scroll", scroll, true);
    };
  }, [visible, control, list, count]);
  return position || { visibility: "hidden" };
}
