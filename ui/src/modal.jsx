import React, { useEffect, useLayoutEffect, useRef } from "react";
import { X } from "lucide-react";
import { MOTION_EASE, SPRING_MODAL, animatePopover, m } from "./motion";

export function Modal({ title, children, onClose, wide = false, compact = false, footer, anchor }) {
  const panel = useRef(),
    closeRef = useRef(onClose);
  closeRef.current = onClose;
  useLayoutEffect(() => {
    if (!anchor) return;
    const node = panel.current;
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
      const top = below + box.height <= window.innerHeight - 8
        ? below : Math.max(8, rect.top - box.height - 6);
      node.style.left = `${left}px`;
      node.style.top = `${top}px`;
    };
    position();
    animatePopover(node, { y: -4, scale: 0.97, duration: 0.16 });
    const observer = new ResizeObserver(position);
    observer.observe(node);
    window.addEventListener("resize", position);
    document.addEventListener("scroll", position, true);
    return () => {
      anchor.focus();
      anchor.removeAttribute("aria-expanded");
      observer.disconnect();
      window.removeEventListener("resize", position);
      document.removeEventListener("scroll", position, true);
    };
  }, [anchor]);
  useEffect(() => {
    const previous = anchor || document.activeElement;
    const first = panel.current.querySelector(
      "input:not([disabled]),button:not([disabled]),select:not([disabled])",
    );
    first?.focus();
    const key = (e) => {
      if (
        [...document.querySelectorAll('[role="dialog"]')].at(-1) !==
        panel.current
      )
        return;
      if (e.key === "Escape") {
        if (e.target.closest('[role="combobox"][aria-expanded="true"]')) return;
        e.preventDefault();
        e.stopPropagation();
        closeRef.current?.();
      }
      if (e.key === "Tab") {
        const nodes = [
          ...panel.current.querySelectorAll(
            'input:not([disabled]),button:not([disabled]),select:not([disabled]),textarea:not([disabled]),a[href],[tabindex]:not([tabindex="-1"])',
          ),
        ].filter((n) => n.offsetParent !== null);
        if (!nodes.length) return;
        const index = nodes.indexOf(document.activeElement);
        if (e.shiftKey && index <= 0) {
          e.preventDefault();
          nodes.at(-1).focus();
        } else if (!e.shiftKey && (index === nodes.length - 1 || index < 0)) {
          e.preventDefault();
          nodes[0].focus();
        }
      }
    };
    const closeEvent = () => {
      if (
        [...document.querySelectorAll('[role="dialog"]')].at(-1) ===
        panel.current
      )
        closeRef.current?.();
    };
    document.addEventListener("cage-close-modal", closeEvent);
    document.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("keydown", key, true);
      document.removeEventListener("cage-close-modal", closeEvent);
      previous?.focus?.();
    };
  }, []);
  return (
    <m.div
      className={`modal-scrim${anchor ? " anchored-modal-scrim" : ""}`}
      initial={anchor ? false : { opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ duration: 0.16, ease: MOTION_EASE }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose?.();
      }}
    >
      <m.section
        ref={panel}
        className={["modal", wide && "wide", compact && "compact"].filter(Boolean).join(" ")}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        initial={anchor ? false : { opacity: 0, scale: 0.965, y: 8 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        transition={SPRING_MODAL}
      >
        <header className="modal-head">
          <h2>{title}</h2>
          {onClose && (
            <button
              type="button"
              className="icon-button close-modal"
              aria-label="关闭面板"
              onClick={onClose}
            >
              <X size={15} aria-hidden="true" />
            </button>
          )}
        </header>
        {children}
        {footer && <footer className="modal-footer">{footer}</footer>}
      </m.section>
    </m.div>
  );
}
