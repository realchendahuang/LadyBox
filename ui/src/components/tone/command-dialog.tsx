"use client";

import { Dialog as BaseDialog } from "@base-ui/react/dialog";
import { CornerDownLeft } from "lucide-react";
import { LayoutGroup, motion } from "motion/react";
import * as React from "react";
import { resolveToneTransition, TONE_SPRING_SNAPPY } from "../../motion";
import { useNativeOverlayMask } from "../../stores/native-overlay";
import { ToneGlassSurfaceContext } from "./glass";
import { TONE_ICON_STROKE, ToneIconSearch } from "./icon";
import { ToneKbd } from "./kbd";
import {
  isImeComposing,
  TonePortal,
  useCageCloseModal,
  useIsomorphicLayoutEffect,
  useModalStack,
  useToneBasePortal,
  useToneLocale,
  useToneMotionMode,
} from "./portal";
import { type ToneLocale, toneCn } from "./utils";
import { useToneVisualViewport } from "./visual-viewport";

export interface ToneCommandItem {
  id: string;
  group: string;
  label: string;
  icon?: React.ReactNode;
  hint?: string;
  keywords?: string | ReadonlyArray<string>;
  shortcut?: string;
  disabled?: boolean;
  onSelect?: () => void;
}

function scoreCommandMatch(haystack: string, query: string): number {
  const h = haystack.toLowerCase();
  const q = query.toLowerCase();
  const exactIdx = h.indexOf(q);
  if (exactIdx === 0) return 1000;
  if (exactIdx > 0) return 600 - exactIdx;

  // Token-wise match
  const tokens = q.split(/\s+/).filter(Boolean);
  if (tokens.length > 1 && tokens.every((t) => h.includes(t))) {
    return 400;
  }

  // Subsequence fuzzy match
  let qi = 0;
  let consecutive = 0;
  let score = 0;
  for (let hi = 0; hi < h.length && qi < q.length; hi += 1) {
    if (h[hi] === q[qi]) {
      qi += 1;
      consecutive += 1;
      score += 10 + consecutive * 4;
    } else {
      consecutive = 0;
    }
  }
  return qi === q.length ? score : -1;
}

function renderCommandLabelMatch(label: string, query: string): React.ReactNode {
  const q = query.trim();
  if (!q) return label;
  const idx = label.toLowerCase().indexOf(q.toLowerCase());
  if (idx < 0) return label;
  return (
    <>
      {label.slice(0, idx)}
      <mark className="rounded-[2px] bg-[var(--tone-accent-soft)] px-0.5 text-[var(--tone-accent-ink)]">
        {label.slice(idx, idx + q.length)}
      </mark>
      {label.slice(idx + q.length)}
    </>
  );
}

export interface ToneCommandDialogProps {
  open: boolean;
  onClose: () => void;
  items: ToneCommandItem[];
  locale?: ToneLocale;
  triggerSource?: "keyboard" | "pointer";
  placeholder?: string;
  disableNativeOverlayMask?: boolean;
  className?: string;
}

export function ToneCommandDialog({
  open,
  onClose,
  items,
  locale: localeProp,
  triggerSource = "pointer",
  placeholder,
  disableNativeOverlayMask = false,
  className = "",
}: ToneCommandDialogProps) {
  useNativeOverlayMask(open && !disableNativeOverlayMask);

  const locale = useToneLocale(localeProp);
  const isZh = locale === "zh";
  const motionMode = useToneMotionMode();
  const reduced = motionMode !== "normal";
  const isInstant = triggerSource === "keyboard" || reduced;
  const activeIndicatorTx = resolveToneTransition(TONE_SPRING_SNAPPY, motionMode);
  const [query, setQuery] = React.useState("");
  const [activeIndex, setActiveIndex] = React.useState(0);
  const panelRef = React.useRef<HTMLDivElement | null>(null);
  const inputRef = React.useRef<HTMLInputElement | null>(null);
  const prevFocusRef = React.useRef<HTMLElement | null>(null);
  const itemRefs = React.useRef<Array<HTMLButtonElement | null>>([]);
  const portal = useToneBasePortal();
  const { isTop, zIndex } = useModalStack(open, onClose, "modal");

  useCageCloseModal(open, isTop, onClose);

  const grouped = React.useMemo(() => {
    const rawQuery = query.trim();
    let matched: ToneCommandItem[];
    if (!rawQuery) {
      matched = items;
    } else {
      const scored: Array<{ item: ToneCommandItem; score: number }> = [];
      for (const item of items) {
        const kwText =
          typeof item.keywords === "string" ? item.keywords : (item.keywords?.join(" ") ?? "");
        const haystack = `${item.label} ${item.group} ${item.hint ?? ""} ${kwText}`;
        const score = scoreCommandMatch(haystack, rawQuery);
        if (score >= 0) scored.push({ item, score });
      }
      scored.sort((a, b) => b.score - a.score);
      matched = scored.map((entry) => entry.item);
    }
    const map = new Map<string, ToneCommandItem[]>();
    for (const item of matched) {
      const bucket = map.get(item.group) ?? [];
      bucket.push(item);
      map.set(item.group, bucket);
    }
    const entries = Array.from(map.entries()).map(([group, groupItems]) => ({
      group,
      items: groupItems,
    }));
    const flat = entries.flatMap((entry) => entry.items);
    return { entries, flat };
  }, [items, query]);

  const currentItem = grouped.flat[activeIndex];
  const safeIndex =
    grouped.flat.length > 0 && currentItem && !currentItem.disabled
      ? activeIndex
      : grouped.flat.findIndex((item) => !item.disabled);

  useIsomorphicLayoutEffect(() => {
    if (!open || typeof document === "undefined") return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && !panelRef.current?.contains(active)) {
      prevFocusRef.current = active;
    }
    const rafId = window.requestAnimationFrame(() => {
      inputRef.current?.focus({ preventScroll: true });
    });
    return () => {
      window.cancelAnimationFrame(rafId);
      const prev = prevFocusRef.current;
      prevFocusRef.current = null;
      if (prev?.isConnected && typeof prev.focus === "function") {
        window.requestAnimationFrame(() => {
          prev.focus({ preventScroll: true });
        });
      }
    };
  }, [open]);

  React.useEffect(() => {
    if (!open) {
      setQuery("");
      setActiveIndex(0);
    }
  }, [open]);

  React.useEffect(() => {
    const firstEnabled = grouped.flat.findIndex((item) => !item.disabled);
    setActiveIndex(Math.max(firstEnabled, 0));
  }, [grouped.flat]);

  React.useEffect(() => {
    if (!open || safeIndex < 0) return;
    const node = itemRefs.current[safeIndex];
    if (node && typeof node.scrollIntoView === "function") {
      node.scrollIntoView({ block: "nearest" });
    }
  }, [open, safeIndex]);

  React.useEffect(() => {
    if (!open || !isTop) return;
    const moveActive = (delta: 1 | -1) => {
      const len = grouped.flat.length;
      if (len === 0) return;
      let next = safeIndex < 0 ? (delta > 0 ? -1 : 0) : safeIndex;
      for (let step = 0; step < len; step += 1) {
        next = (next + delta + len) % len;
        if (!grouped.flat[next]?.disabled) {
          setActiveIndex(next);
          return;
        }
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return;
      if (grouped.flat.length === 0) return;
      if (e.key === "ArrowDown") {
        e.preventDefault();
        moveActive(1);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        moveActive(-1);
      } else if (e.key === "Home") {
        e.preventDefault();
        const first = grouped.flat.findIndex((item) => !item.disabled);
        if (first >= 0) setActiveIndex(first);
      } else if (e.key === "End") {
        e.preventDefault();
        for (let i = grouped.flat.length - 1; i >= 0; i -= 1) {
          if (!grouped.flat[i]?.disabled) {
            setActiveIndex(i);
            break;
          }
        }
      } else if (e.key === "Enter") {
        const activeEl = typeof document !== "undefined" ? document.activeElement : null;
        if (
          activeEl instanceof HTMLButtonElement &&
          panelRef.current?.contains(activeEl) &&
          !activeEl.hasAttribute("data-tone-cmd-option")
        ) {
          return;
        }
        e.preventDefault();
        const focusedOptIdx =
          activeEl instanceof HTMLElement && activeEl.hasAttribute("data-tone-cmd-option")
            ? Number(activeEl.getAttribute("data-tone-cmd-index"))
            : Number.NaN;
        const targetIdx = Number.isFinite(focusedOptIdx) ? focusedOptIdx : safeIndex;
        const chosen = grouped.flat[targetIdx];
        if (chosen && !chosen.disabled) {
          chosen.onSelect?.();
          onClose();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, isTop, onClose, grouped.flat, safeIndex]);

  const cmdId = React.useId();
  useToneVisualViewport({ enabled: open });
  const listboxId = `${cmdId}-listbox`;
  const activeOptionId = safeIndex >= 0 ? `${cmdId}-opt-${safeIndex}` : undefined;
  const resolvedPlaceholder = placeholder ?? (isZh ? "搜索指令..." : "Search commands...");
  const indexMap = new Map<string, number>();
  grouped.flat.forEach((item, idx) => {
    indexMap.set(item.id, idx);
  });

  const commandBody = (
    <div className="relative z-10 overflow-hidden rounded-[inherit]">
      <ToneGlassSurfaceContext.Provider value={true}>
        <div className="flex items-center gap-2.5 border-b border-[var(--tone-border-subtle)] px-4 py-3">
          <ToneIconSearch
            size={15}
            active={query.length > 0}
            className="text-[var(--tone-ink-muted)]"
          />
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded={open}
            aria-autocomplete="list"
            aria-controls={listboxId}
            aria-activedescendant={activeOptionId}
            aria-label={resolvedPlaceholder}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={resolvedPlaceholder}
            className="tone-focus w-full min-w-0 bg-transparent text-[16px] text-[var(--tone-ink)] outline-none placeholder:text-[var(--tone-ink-faint)] sm:text-[length:var(--tone-text-caption)]"
          />
          <ToneKbd>ESC</ToneKbd>
        </div>

        <LayoutGroup id={cmdId}>
          <div
            id={listboxId}
            role="listbox"
            aria-label={isZh ? "指令列表" : "Command list"}
            className="tone-scrollbar max-h-[min(18rem,calc(100dvh-9rem-var(--tone-keyboard-inset,0px)))] overflow-y-auto p-1.5"
          >
            {grouped.entries.length === 0 ? (
              <div className="py-10 text-center text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                {isZh ? "未找到匹配的指令" : "No matching commands"}
              </div>
            ) : (
              grouped.entries.map((entry) => (
                // biome-ignore lint/a11y/useSemanticElements: ARIA listbox option group
                <div
                  key={entry.group}
                  role="group"
                  aria-label={entry.group}
                  className="mb-1.5 last:mb-0"
                >
                  <div className="px-2.5 py-1 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink-faint)]">
                    {entry.group}
                  </div>
                  {entry.items.map((item) => {
                    const flatIdx = indexMap.get(item.id) ?? -1;
                    const active = flatIdx === safeIndex;
                    return (
                      <button
                        key={item.id}
                        id={flatIdx >= 0 ? `${cmdId}-opt-${flatIdx}` : undefined}
                        ref={(el) => {
                          if (flatIdx >= 0) itemRefs.current[flatIdx] = el;
                        }}
                        type="button"
                        role="option"
                        tabIndex={-1}
                        disabled={item.disabled}
                        aria-selected={active}
                        aria-disabled={item.disabled || undefined}
                        data-tone-cmd-option=""
                        data-tone-cmd-index={flatIdx}
                        onMouseDown={(e) => e.preventDefault()}
                        onMouseEnter={() => {
                          if (!item.disabled && flatIdx >= 0) setActiveIndex(flatIdx);
                        }}
                        onClick={() => {
                          if (item.disabled) return;
                          item.onSelect?.();
                          onClose();
                        }}
                        className={toneCn(
                          "tone-focus relative flex w-full items-center justify-between gap-2 rounded-[var(--tone-radius-md)] px-3 py-2 text-left text-[length:var(--tone-text-caption)] transition-colors",
                          active ? "text-[var(--tone-ink)]" : "text-[var(--tone-ink-secondary)]",
                          item.disabled ? "cursor-not-allowed opacity-45" : "cursor-pointer",
                        )}
                      >
                        {active && (
                          <motion.span
                            layoutId={`${cmdId}-active`}
                            transition={activeIndicatorTx}
                            className="pointer-events-none absolute inset-0 rounded-[var(--tone-radius-md)] bg-[var(--tone-control-track,var(--tone-bg-hover))]"
                          />
                        )}
                        <span className="relative z-10 flex min-w-0 flex-1 items-center gap-2">
                          {item.icon && (
                            <span className="inline-flex shrink-0 text-[var(--tone-ink-muted)]">
                              {item.icon}
                            </span>
                          )}
                          <span className="truncate font-medium">
                            {renderCommandLabelMatch(item.label, query)}
                          </span>
                        </span>
                        <span className="relative z-10 flex min-w-0 shrink items-center gap-2">
                          {item.hint && (
                            <span
                              style={{ fontFamily: "var(--tone-font-mono)" }}
                              className="tone-tabular max-w-[180px] truncate text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]"
                            >
                              {item.hint}
                            </span>
                          )}
                          {item.shortcut && (
                            <span className="shrink-0">
                              <ToneKbd>{item.shortcut}</ToneKbd>
                            </span>
                          )}
                        </span>
                      </button>
                    );
                  })}
                </div>
              ))
            )}
          </div>
        </LayoutGroup>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--tone-border-subtle)] px-4 py-2.5 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
          <span className="inline-flex items-center gap-2.5">
            <span className="inline-flex items-center gap-1">
              <ToneKbd>↑↓</ToneKbd>
              <span>{isZh ? "选择" : "Move"}</span>
            </span>
            <span className="inline-flex items-center gap-1">
              <ToneKbd>
                <CornerDownLeft size={10} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              </ToneKbd>
              <span>{isZh ? "执行" : "Run"}</span>
            </span>
          </span>
          <span className="tone-tabular text-[length:var(--tone-text-sm)]">
            {grouped.flat.length} {isZh ? "项" : "items"}
          </span>
        </div>
      </ToneGlassSurfaceContext.Provider>
    </div>
  );

  if (portal.isInline) {
    return (
      <TonePortal>
        {open && (
          // biome-ignore lint/a11y/useKeyWithClickEvents: Escape dismissal is handled globally via useDialogA11y
          <div
            role="dialog"
            aria-modal="true"
            data-tone-modal-stack="true"
            aria-label={isZh ? "指令面板" : "Command palette"}
            onClick={onClose}
            style={{
              backgroundColor: "var(--tone-scrim)",
              fontFamily: "var(--tone-font-sans)",
              zIndex,
            }}
            className="tone-modal-scrim fixed inset-0 flex items-start justify-center p-4 pt-[max(1rem,var(--tone-safe-top,0px))] pb-[max(1rem,var(--tone-keyboard-inset,0px))] antialiased sm:pt-24"
          >
            {/* biome-ignore lint/a11y/noStaticElementInteractions: stops pointer clicks from closing backdrop */}
            {/* biome-ignore lint/a11y/useKeyWithClickEvents: panel does not trigger click action, only stops backdrop propagation */}
            <div
              ref={panelRef}
              tabIndex={-1}
              data-tone-glass-surface="true"
              onClick={(e) => e.stopPropagation()}
              className={toneCn(
                "tone-glass-floating tone-focus relative w-full max-w-lg overflow-visible rounded-[var(--tone-radius-xl)] border text-[var(--tone-ink)] outline-none",
                className,
              )}
            >
              {commandBody}
            </div>
          </div>
        )}
      </TonePortal>
    );
  }

  return (
    <>
      <span ref={portal.probeRef} style={{ display: "none" }} aria-hidden="true" />
      <BaseDialog.Root
        open={open}
        modal={isTop}
        disablePointerDismissal={!isTop}
        onOpenChange={(nextOpen, details) => {
          if (!nextOpen) {
            if (!isTop && (details.reason === "escape-key" || details.reason === "outside-press")) {
              details.cancel();
              return;
            }
            onClose();
          }
        }}
      >
        <BaseDialog.Portal container={portal.container}>
          <div
            data-tone-portal-layer="true"
            {...portal.attrs}
            className={portal.className || undefined}
            style={{
              display: "contents",
              ...(portal.inlineVars as React.CSSProperties),
            }}
          >
            <BaseDialog.Backdrop
              style={{
                backgroundColor: "var(--tone-scrim)",
                zIndex,
              }}
              className={toneCn(
                "tone-modal-scrim fixed inset-0",
                !isInstant && "tone-scrim-motion",
              )}
            />
            <BaseDialog.Viewport
              style={{
                fontFamily: "var(--tone-font-sans)",
                zIndex,
              }}
              className="pointer-events-none fixed inset-0 flex items-start justify-center p-4 pt-[max(1rem,var(--tone-safe-top,0px))] pb-[max(1rem,var(--tone-keyboard-inset,0px))] antialiased sm:pt-24"
            >
              <BaseDialog.Popup
                ref={panelRef}
                initialFocus={inputRef}
                finalFocus={prevFocusRef}
                data-tone-modal-stack="true"
                data-tone-glass-surface="true"
                className={toneCn(
                  "tone-glass-floating tone-focus pointer-events-auto relative w-full max-w-lg overflow-visible rounded-[var(--tone-radius-xl)] border text-[var(--tone-ink)] outline-none",
                  !isInstant && "tone-dialog-motion",
                  className,
                )}
              >
                <BaseDialog.Title className="sr-only">
                  {isZh ? "指令面板" : "Command palette"}
                </BaseDialog.Title>
                {commandBody}
              </BaseDialog.Popup>
            </BaseDialog.Viewport>
          </div>
        </BaseDialog.Portal>
      </BaseDialog.Root>
    </>
  );
}

export const CommandDialog = ToneCommandDialog;
export type CommandItem = ToneCommandItem;
export type CommandDialogProps = ToneCommandDialogProps;
