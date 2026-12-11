"use client";

import {
  GripHorizontal,
  GripVertical,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
} from "lucide-react";
import * as React from "react";
import { ToneGlass } from "./glass";
import { TONE_ICON_STROKE } from "./icon";
import { triggerToneHaptic, useToneLocale } from "./portal";
import { type ToneLocale, toneCn } from "./utils";

export type ToneSplitPaneCollapsed = "first" | "second" | "third" | null;

export interface ToneSplitPaneProps {
  first: React.ReactNode;
  second: React.ReactNode;
  /** Optional third pane enabling a 3-column workbench layout */
  third?: React.ReactNode;
  direction?: "horizontal" | "vertical";
  /** Automatically stack vertically when container width falls below this threshold (px) */
  stackBelow?: number;
  /** Ratio of first pane (0.1..0.9, default 0.42 for 2-pane or 0.24 for 3-pane) */
  defaultRatio?: number;
  ratio?: number;
  onRatioChange?: (ratio: number) => void;
  /** Ratio of third pane when `third` is provided (0.1..0.5, default 0.26) */
  defaultThirdRatio?: number;
  thirdRatio?: number;
  onThirdRatioChange?: (ratio: number) => void;
  /** Persist pane ratios across reloads via localStorage */
  storageKey?: string;
  minFirstPx?: number;
  minSecondPx?: number;
  minThirdPx?: number;
  /** Allow collapsing first pane (`true`/`"first"`), second (`"second"`), or both edges (`"both"`) */
  collapsible?: boolean | "first" | "second" | "both";
  collapsed?: ToneSplitPaneCollapsed;
  onCollapsedChange?: (collapsed: ToneSplitPaneCollapsed) => void;
  /** Labels shown on the floating overlay glass restore pill */
  firstLabel?: string;
  secondLabel?: string;
  thirdLabel?: string;
  locale?: ToneLocale;
  className?: string;
  firstClassName?: string;
  secondClassName?: string;
  thirdClassName?: string;
}

function readStoredSplitRatios(key?: string): { r1?: number; r3?: number } | null {
  if (!key || typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(`tone-split:${key}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { r1?: number; r3?: number };
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export function ToneSplitPane({
  first,
  second,
  third,
  direction = "horizontal",
  stackBelow = 600,
  defaultRatio,
  ratio: controlledRatio,
  onRatioChange,
  defaultThirdRatio = 0.26,
  thirdRatio: controlledThirdRatio,
  onThirdRatioChange,
  storageKey,
  minFirstPx = 150,
  minSecondPx = 150,
  minThirdPx = 160,
  collapsible = false,
  collapsed: controlledCollapsed,
  onCollapsedChange,
  firstLabel,
  secondLabel,
  thirdLabel,
  locale: localeProp,
  className = "",
  firstClassName = "",
  secondClassName = "",
  thirdClassName = "",
}: ToneSplitPaneProps) {
  const isZh = useToneLocale(localeProp) === "zh";
  const hasThird = third !== undefined && third !== null;
  const resolvedDefaultRatio = defaultRatio ?? (hasThird ? 0.24 : 0.42);

  const containerRef = React.useRef<HTMLDivElement | null>(null);
  const [internalRatio, setInternalRatio] = React.useState<number>(resolvedDefaultRatio);
  const [internalThirdRatio, setInternalThirdRatio] = React.useState<number>(defaultThirdRatio);
  const [internalCollapsed, setInternalCollapsed] = React.useState<ToneSplitPaneCollapsed>(null);
  const [narrowStack, setNarrowStack] = React.useState(false);
  const [activeDivider, setActiveDivider] = React.useState<"primary" | "secondary" | null>(null);

  React.useEffect(() => {
    const stored = readStoredSplitRatios(storageKey);
    if (!stored) return;
    if (controlledRatio === undefined && typeof stored.r1 === "number") {
      setInternalRatio(stored.r1);
    }
    if (controlledThirdRatio === undefined && typeof stored.r3 === "number") {
      setInternalThirdRatio(stored.r3);
    }
  }, [storageKey, controlledRatio, controlledThirdRatio]);

  const ratio = controlledRatio ?? internalRatio;
  const thirdRatio = controlledThirdRatio ?? internalThirdRatio;
  const collapsed = controlledCollapsed !== undefined ? controlledCollapsed : internalCollapsed;
  const effectiveDir: "horizontal" | "vertical" =
    direction === "horizontal" && narrowStack ? "vertical" : direction;
  const isHoriz = effectiveDir === "horizontal";

  const persistRatios = React.useCallback(
    (r1: number, r3: number) => {
      if (!storageKey || typeof window === "undefined") return;
      try {
        window.localStorage.setItem(`tone-split:${storageKey}`, JSON.stringify({ r1, r3 }));
      } catch {
        // Ignore storage quota failures
      }
    },
    [storageKey],
  );

  const setRatio = React.useCallback(
    (next: number) => {
      const containerSize = isHoriz
        ? (containerRef.current?.clientWidth ?? 0)
        : (containerRef.current?.clientHeight ?? 0);
      const minR1 = containerSize > 0 ? Math.min(0.4, minFirstPx / containerSize) : 0.1;
      const minR2 = containerSize > 0 ? Math.min(0.4, minSecondPx / containerSize) : 0.1;
      const reservedThird = hasThird && collapsed !== "third" ? thirdRatio : 0;
      const maxR1 = Math.max(minR1, Math.min(0.9, 1 - reservedThird - minR2));
      const clamped = Math.max(minR1, Math.min(maxR1, next));
      if (controlledRatio === undefined) setInternalRatio(clamped);
      persistRatios(clamped, thirdRatio);
      onRatioChange?.(clamped);
    },
    [
      collapsed,
      controlledRatio,
      hasThird,
      isHoriz,
      minFirstPx,
      minSecondPx,
      onRatioChange,
      persistRatios,
      thirdRatio,
    ],
  );

  const setThirdRatio = React.useCallback(
    (next: number) => {
      const containerSize = isHoriz
        ? (containerRef.current?.clientWidth ?? 0)
        : (containerRef.current?.clientHeight ?? 0);
      const minR3 = containerSize > 0 ? Math.min(0.4, minThirdPx / containerSize) : 0.12;
      const minR2 = containerSize > 0 ? Math.min(0.4, minSecondPx / containerSize) : 0.12;
      const reservedFirst = collapsed !== "first" ? ratio : 0;
      const maxR3 = Math.max(minR3, Math.min(0.5, 1 - reservedFirst - minR2));
      const clamped = Math.max(minR3, Math.min(maxR3, next));
      if (controlledThirdRatio === undefined) setInternalThirdRatio(clamped);
      persistRatios(ratio, clamped);
      onThirdRatioChange?.(clamped);
    },
    [
      collapsed,
      controlledThirdRatio,
      isHoriz,
      minSecondPx,
      minThirdPx,
      onThirdRatioChange,
      persistRatios,
      ratio,
    ],
  );

  const setCollapsed = React.useCallback(
    (next: ToneSplitPaneCollapsed) => {
      if (controlledCollapsed === undefined) setInternalCollapsed(next);
      onCollapsedChange?.(next);
      triggerToneHaptic("selection");
    },
    [controlledCollapsed, onCollapsedChange],
  );

  React.useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? 800;
      setNarrowStack(width > 0 && width < stackBelow);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [stackBelow]);

  const canCollapseFirst =
    collapsible === true || collapsible === "first" || collapsible === "both";
  const canCollapseSecond = collapsible === "second" || collapsible === "both";
  const canCollapseThird =
    hasThird && (collapsible === true || collapsible === "both" || collapsible === "second");

  const firstPct =
    collapsed === "first"
      ? 0
      : !hasThird && collapsed === "second"
        ? 100
        : Math.round(ratio * 1000) / 10;
  const thirdPct = !hasThird ? 0 : collapsed === "third" ? 0 : Math.round(thirdRatio * 1000) / 10;
  const secondPct = Math.max(0, Math.round((100 - firstPct - thirdPct) * 10) / 10);

  const dragStateRef = React.useRef<{
    which: "primary" | "secondary";
    pointerId: number;
    startPos: number;
    startRatio: number;
    containerSize: number;
  } | null>(null);

  const handleDividerPointerDown = (
    which: "primary" | "secondary",
    e: React.PointerEvent<HTMLDivElement>,
  ) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const rect = containerRef.current?.getBoundingClientRect();
    const size = isHoriz ? (rect?.width ?? 0) : (rect?.height ?? 0);
    if (size <= 0) return;
    e.preventDefault();
    setActiveDivider(which);
    dragStateRef.current = {
      which,
      pointerId: e.pointerId,
      startPos: isHoriz ? e.clientX : e.clientY,
      startRatio: which === "primary" ? ratio : thirdRatio,
      containerSize: size,
    };
    try {
      e.currentTarget.setPointerCapture?.(e.pointerId);
    } catch {
      // Ignore synthetic pointer events
    }
  };

  const handleDividerPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const state = dragStateRef.current;
    if (!state || state.pointerId !== e.pointerId || state.containerSize <= 0) return;
    const pos = isHoriz ? e.clientX : e.clientY;
    const delta = (pos - state.startPos) / state.containerSize;
    if (state.which === "primary") {
      setRatio(state.startRatio + delta);
    } else {
      setThirdRatio(state.startRatio - delta);
    }
  };

  const releaseDividerDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragStateRef.current?.pointerId !== e.pointerId) return;
    dragStateRef.current = null;
    setActiveDivider(null);
    try {
      if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
        e.currentTarget.releasePointerCapture?.(e.pointerId);
      }
    } catch {
      // Ignore synthetic pointer events
    }
  };

  const handleDividerKeyDown = (
    which: "primary" | "secondary",
    e: React.KeyboardEvent<HTMLDivElement>,
  ) => {
    const step = e.shiftKey ? 0.08 : 0.03;
    const decKey = isHoriz ? "ArrowLeft" : "ArrowUp";
    const incKey = isHoriz ? "ArrowRight" : "ArrowDown";
    if (e.key === decKey) {
      e.preventDefault();
      if (which === "primary") setRatio(ratio - step);
      else setThirdRatio(thirdRatio + step);
    } else if (e.key === incKey) {
      e.preventDefault();
      if (which === "primary") setRatio(ratio + step);
      else setThirdRatio(thirdRatio - step);
    } else if (e.key === "Home") {
      e.preventDefault();
      if (which === "primary") setRatio(0.15);
      else setThirdRatio(0.45);
    } else if (e.key === "End") {
      e.preventDefault();
      if (which === "primary") setRatio(0.8);
      else setThirdRatio(0.15);
    } else if (e.key === "Enter") {
      e.preventDefault();
      setCollapsed(null);
      if (which === "primary") setRatio(resolvedDefaultRatio);
      else setThirdRatio(defaultThirdRatio);
    }
  };

  const renderDivider = (which: "primary" | "secondary") => {
    const isPrimary = which === "primary";
    const isActive = activeDivider === which;
    const showFirstBtn = isPrimary && canCollapseFirst;
    const showSecondBtn = isPrimary && !hasThird && canCollapseSecond;
    const showThirdBtn = !isPrimary && canCollapseThird;
    const currentPct = isPrimary ? Math.round(firstPct) : Math.round(100 - thirdPct);

    return (
      // biome-ignore lint/a11y/useSemanticElements: interactive WAI-ARIA window splitter with nested collapse controls cannot use void <hr>
      <div
        role="separator"
        tabIndex={0}
        aria-orientation={isHoriz ? "vertical" : "horizontal"}
        aria-label={isZh ? "调整分栏宽度" : "Resize split pane"}
        aria-valuemin={10}
        aria-valuemax={90}
        aria-valuenow={currentPct}
        data-separator={isActive ? "active" : "idle"}
        onPointerDown={(e) => handleDividerPointerDown(which, e)}
        onPointerMove={handleDividerPointerMove}
        onPointerUp={releaseDividerDrag}
        onPointerCancel={releaseDividerDrag}
        onLostPointerCapture={() => {
          dragStateRef.current = null;
          setActiveDivider(null);
        }}
        onKeyDown={(e) => handleDividerKeyDown(which, e)}
        onDoubleClick={() => {
          setCollapsed(null);
          if (isPrimary) setRatio(resolvedDefaultRatio);
          else setThirdRatio(defaultThirdRatio);
        }}
        className={toneCn(
          "tone-focus group relative z-10 flex shrink-0 touch-none items-center justify-center bg-[var(--tone-border)] transition-colors data-[separator=active]:bg-[var(--tone-accent)]",
          isHoriz ? "w-px cursor-col-resize" : "h-px cursor-row-resize",
        )}
      >
        <span
          className={
            isHoriz
              ? "absolute inset-y-0 -right-1.5 -left-1.5"
              : "absolute inset-x-0 -top-1.5 -bottom-1.5"
          }
          aria-hidden="true"
        />
        <span
          className={toneCn(
            "pointer-events-none absolute bg-transparent transition-colors group-hover:bg-[var(--tone-border-hover)] group-data-[separator=active]:bg-[var(--tone-accent)]",
            isHoriz ? "inset-y-0 w-[3px]" : "inset-x-0 h-[3px]",
          )}
          aria-hidden="true"
        />
        <span
          className={toneCn(
            "pointer-events-none relative z-10 flex items-center justify-center rounded-full border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink-faint)] opacity-80 shadow-[var(--tone-shadow-xs)] transition-opacity group-hover:opacity-100 group-data-[separator=active]:border-[var(--tone-accent)] group-data-[separator=active]:text-[var(--tone-accent-ink)] group-data-[separator=active]:opacity-100",
            isHoriz ? "h-7 w-3.5" : "h-3.5 w-7",
          )}
        >
          {isHoriz ? (
            <GripVertical size={10} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          ) : (
            <GripHorizontal size={10} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          )}
        </span>

        {(showFirstBtn || showSecondBtn || showThirdBtn) && (
          <div
            onPointerDown={(e) => e.stopPropagation()}
            className="tone-hover-reveal absolute top-2 z-20 flex flex-col gap-1"
          >
            {showFirstBtn && (
              <button
                type="button"
                aria-label={
                  collapsed === "first"
                    ? isZh
                      ? "展开左侧面板"
                      : "Restore first pane"
                    : isZh
                      ? "折叠左侧面板"
                      : "Collapse first pane"
                }
                onClick={(e) => {
                  e.stopPropagation();
                  setCollapsed(collapsed === "first" ? null : "first");
                }}
                className="tone-focus tone-touch-target flex h-5 w-5 cursor-pointer items-center justify-center rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink-muted)] shadow-[var(--tone-shadow-xs)] hover:border-[var(--tone-border-hover)] hover:text-[var(--tone-ink)]"
              >
                {collapsed === "first" ? (
                  <PanelLeftOpen size={11} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                ) : (
                  <PanelLeftClose size={11} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                )}
              </button>
            )}
            {(showSecondBtn || showThirdBtn) && (
              <button
                type="button"
                aria-label={
                  collapsed === (hasThird ? "third" : "second")
                    ? isZh
                      ? "展开右侧面板"
                      : "Restore trailing pane"
                    : isZh
                      ? "折叠右侧面板"
                      : "Collapse trailing pane"
                }
                onClick={(e) => {
                  e.stopPropagation();
                  const target: ToneSplitPaneCollapsed = hasThird ? "third" : "second";
                  setCollapsed(collapsed === target ? null : target);
                }}
                className="tone-focus tone-touch-target flex h-5 w-5 cursor-pointer items-center justify-center rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink-muted)] shadow-[var(--tone-shadow-xs)] hover:border-[var(--tone-border-hover)] hover:text-[var(--tone-ink)]"
              >
                {collapsed === (hasThird ? "third" : "second") ? (
                  <PanelRightOpen size={11} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                ) : (
                  <PanelRightClose size={11} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                )}
              </button>
            )}
          </div>
        )}
      </div>
    );
  };

  const restoreLabel =
    collapsed === "first"
      ? (firstLabel ?? (isZh ? "展开左侧栏" : "Show left pane"))
      : collapsed === "third"
        ? (thirdLabel ?? (isZh ? "展开右侧栏" : "Show inspector"))
        : (secondLabel ?? (isZh ? "展开右侧栏" : "Show right pane"));

  return (
    <div
      ref={containerRef}
      className={toneCn(
        "relative flex min-h-0 min-w-0 overflow-hidden rounded-[var(--tone-radius-xl)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]",
        isHoriz ? "flex-row" : "flex-col",
        activeDivider !== null && "select-none",
        className,
      )}
    >
      {collapsed !== "first" && (
        <div
          style={{
            flexBasis: `${firstPct}%`,
            flexGrow: !hasThird && collapsed === "second" ? 1 : 0,
            flexShrink: 1,
            ...(isHoriz ? { minWidth: `${minFirstPx}px` } : { minHeight: `${minFirstPx}px` }),
          }}
          className={toneCn("tone-scrollbar min-h-0 min-w-0 overflow-auto", firstClassName)}
        >
          {first}
        </div>
      )}

      {collapsed !== "first" && (hasThird || collapsed !== "second") && renderDivider("primary")}

      {(hasThird || collapsed !== "second") && (
        <div
          style={{
            flexBasis: `${secondPct}%`,
            flexGrow: 1,
            flexShrink: 1,
            ...(isHoriz ? { minWidth: `${minSecondPx}px` } : { minHeight: `${minSecondPx}px` }),
          }}
          className={toneCn("tone-scrollbar min-h-0 min-w-0 overflow-auto", secondClassName)}
        >
          {second}
        </div>
      )}

      {hasThird && collapsed !== "third" && (
        <>
          {renderDivider("secondary")}
          <div
            style={{
              flexBasis: `${thirdPct}%`,
              flexGrow: 0,
              flexShrink: 1,
              ...(isHoriz ? { minWidth: `${minThirdPx}px` } : { minHeight: `${minThirdPx}px` }),
            }}
            className={toneCn("tone-scrollbar min-h-0 min-w-0 overflow-auto", thirdClassName)}
          >
            {third}
          </div>
        </>
      )}

      {collapsed !== null && (
        <div
          className={toneCn(
            "pointer-events-none absolute z-30",
            isHoriz
              ? collapsed === "first"
                ? "top-3 left-3"
                : "top-3 right-3"
              : collapsed === "first"
                ? "top-3 left-1/2 -translate-x-1/2"
                : "bottom-3 left-1/2 -translate-x-1/2",
          )}
        >
          <ToneGlass
            preset="clear"
            interactive
            className="pointer-events-auto inline-flex items-center"
          >
            <button
              type="button"
              onClick={() => setCollapsed(null)}
              style={{ fontSize: "var(--tone-text-sm)" }}
              className="tone-focus inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-[var(--tone-radius-sm)] px-2.5 font-medium text-[var(--tone-ink)] transition-colors hover:bg-[var(--tone-bg-hover)]"
            >
              {collapsed === "first" ? (
                <PanelLeftOpen size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              ) : (
                <PanelRightOpen size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              )}
              <span>{restoreLabel}</span>
            </button>
          </ToneGlass>
        </div>
      )}
    </div>
  );
}

export const SplitPane = ToneSplitPane;
export type SplitPaneCollapsed = ToneSplitPaneCollapsed;
export type SplitPaneProps = ToneSplitPaneProps;
