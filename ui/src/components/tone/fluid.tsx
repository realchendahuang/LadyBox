"use client";

import { AlertCircle, Check, ChevronDown, ChevronUp, Loader2 } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import * as React from "react";
import {
  resolveToneTransition,
  TONE_DURATIONS,
  TONE_EASE_OUT,
  TONE_EXIT_TRANSITION,
  TONE_SPRING_FLUID,
  TONE_SPRING_SNAPPY,
} from "../../motion";
import { ToneGlass } from "./glass";
import { TONE_ICON_STROKE } from "./icon";
import { TonePortal, triggerToneHaptic, useToneLocale, useToneMotionMode } from "./portal";
import { type ToneLocale, toneCn, triggerToneSound } from "./utils";

export type ToneDynamicPillStatus = "idle" | "loading" | "success" | "error";
export type ToneDynamicPillPosition = "top" | "bottom" | "inline";

export interface ToneDynamicPillQueueItem {
  id: string;
  status: ToneDynamicPillStatus;
  label: React.ReactNode;
  detail?: React.ReactNode;
  progress?: number;
  expandedContent?: React.ReactNode;
  action?: React.ReactNode;
}

export interface ToneDynamicPillProps {
  /** Operational state reflected by the leading glyph and micro-acoustic cue */
  status: ToneDynamicPillStatus;
  /** Compact primary label shown in the capsule bar */
  label: React.ReactNode;
  /** Optional concise secondary metadata or metric shown inline or in expanded view */
  detail?: React.ReactNode;
  /** Optional custom icon for `idle` status */
  icon?: React.ReactNode;
  /** Optional multi-task queue; displays task counter, prev/next switchers, and full list when expanded */
  queue?: ReadonlyArray<ToneDynamicPillQueueItem>;
  /** Controlled active queue item id */
  activeQueueId?: string;
  /** Called when the user switches the active item in `queue` */
  onActiveQueueChange?: (id: string) => void;
  /** Optional progress percentage (0–100) rendered as a 2px hairline indicator */
  progress?: number;
  /** Auto-dismiss delay in ms when `status` is `"success"` or `"idle"` and neither expanded nor hovered */
  autoDismissMs?: number;
  /** Called when auto-dismiss triggers */
  onDismiss?: () => void;
  /** Controlled expanded state */
  expanded?: boolean;
  /** Uncontrolled initial expanded state */
  defaultExpanded?: boolean;
  /** Called when the user toggles expanded detail panel */
  onExpandedChange?: (expanded: boolean) => void;
  /** Rich detail surface revealed seamlessly when expanded */
  expandedContent?: React.ReactNode;
  /** Optional compact trailing action inside the capsule */
  action?: React.ReactNode;
  /** Anchoring mode: `"inline"` (default), viewport `"top"`, or viewport `"bottom"` */
  position?: ToneDynamicPillPosition;
  /** Optional continuous overlay glass clarity/frost calibration (0 = clear .. 100 = tinted) */
  frost?: number;
  /** Optional adaptive glass polarity override (`"auto" | "light" | "dark"`) */
  glassTone?: "auto" | "light" | "dark";
  locale?: ToneLocale;
  className?: string;
}

function renderPillStatusGlyph(
  status: ToneDynamicPillStatus,
  icon?: React.ReactNode,
  compact = false,
) {
  if (status === "loading") {
    return (
      <Loader2
        size={compact ? 12 : 14}
        strokeWidth={TONE_ICON_STROKE}
        absoluteStrokeWidth
        className="tone-spinner text-[var(--tone-accent-ink)]"
      />
    );
  }
  if (status === "success") {
    return (
      <span
        className={toneCn(
          "inline-flex items-center justify-center rounded-full bg-[var(--tone-success-soft)] text-[var(--tone-success-ink)]",
          compact ? "h-4 w-4" : "h-4.5 w-4.5",
        )}
      >
        <Check size={compact ? 10 : 11} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
      </span>
    );
  }
  if (status === "error") {
    return (
      <span
        className={toneCn(
          "inline-flex items-center justify-center rounded-full bg-[var(--tone-danger-soft)] text-[var(--tone-danger-ink)]",
          compact ? "h-4 w-4" : "h-4.5 w-4.5",
        )}
      >
        <AlertCircle size={compact ? 10 : 12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
      </span>
    );
  }
  if (icon) {
    return <span className="text-[var(--tone-ink-secondary)]">{icon}</span>;
  }
  return <span className="h-2 w-2 rounded-full bg-[var(--tone-ink-muted)]" />;
}

export function ToneDynamicPill({
  status,
  label,
  detail,
  icon,
  queue,
  activeQueueId: controlledQueueId,
  onActiveQueueChange,
  progress,
  autoDismissMs,
  onDismiss,
  expanded: controlledExpanded,
  defaultExpanded = false,
  onExpandedChange,
  expandedContent,
  action,
  position = "inline",
  frost,
  glassTone = "auto",
  locale,
  className = "",
}: ToneDynamicPillProps) {
  const activeLocale = useToneLocale(locale);
  const isZh = activeLocale === "zh";
  const mode = useToneMotionMode();
  const reduced = mode !== "normal";
  const pillSnappyTransition = resolveToneTransition(TONE_SPRING_SNAPPY, mode);
  const pillFluidTransition = resolveToneTransition(TONE_SPRING_FLUID, mode);
  const pillExitTransition = resolveToneTransition(TONE_EXIT_TRANSITION, mode);
  const pillProgressTransition = resolveToneTransition(
    { duration: TONE_DURATIONS.surface, ease: TONE_EASE_OUT },
    mode,
  );

  const [uncontrolledExpanded, setUncontrolledExpanded] = React.useState(defaultExpanded);
  const [uncontrolledQueueIndex, setUncontrolledQueueIndex] = React.useState(0);
  const [isHovered, setIsHovered] = React.useState(false);
  const [dismissed, setDismissed] = React.useState(false);

  const hasQueue = Boolean(queue && queue.length > 0);
  const queueLength = queue?.length ?? 0;

  const activeQueueIndex = React.useMemo(() => {
    if (!queue || queue.length === 0) return -1;
    if (controlledQueueId !== undefined) {
      const idx = queue.findIndex((item) => item.id === controlledQueueId);
      return Math.max(idx, 0);
    }
    return Math.max(0, Math.min(queue.length - 1, uncontrolledQueueIndex));
  }, [queue, controlledQueueId, uncontrolledQueueIndex]);

  const activeItem = activeQueueIndex >= 0 && queue ? queue[activeQueueIndex] : null;

  const effectiveStatus = activeItem ? activeItem.status : status;
  const effectiveLabel = activeItem ? activeItem.label : label;
  const effectiveDetail = activeItem ? activeItem.detail : detail;
  const effectiveProgress = activeItem ? activeItem.progress : progress;
  const effectiveExpandedContent = activeItem ? activeItem.expandedContent : expandedContent;
  const effectiveAction = activeItem ? activeItem.action : action;

  const clampedProgress = React.useMemo(() => {
    if (effectiveProgress === undefined || !Number.isFinite(effectiveProgress)) return null;
    return Math.max(0, Math.min(100, Math.round(effectiveProgress)));
  }, [effectiveProgress]);

  const isExpanded = controlledExpanded ?? uncontrolledExpanded;
  const canExpand = Boolean(effectiveExpandedContent || effectiveDetail || queueLength > 1);

  const setExpanded = React.useCallback(
    (next: boolean) => {
      if (controlledExpanded === undefined) {
        setUncontrolledExpanded(next);
      }
      onExpandedChange?.(next);
    },
    [controlledExpanded, onExpandedChange],
  );

  const selectQueueIndex = React.useCallback(
    (nextIndex: number) => {
      if (!queue || queue.length === 0) return;
      const wrapped = ((nextIndex % queue.length) + queue.length) % queue.length;
      if (controlledQueueId === undefined) {
        setUncontrolledQueueIndex(wrapped);
      }
      const nextItem = queue[wrapped];
      if (nextItem) {
        triggerToneHaptic("selection");
        triggerToneSound("tick");
        onActiveQueueChange?.(nextItem.id);
      }
    },
    [queue, controlledQueueId, onActiveQueueChange],
  );

  const activeSignature = `${effectiveStatus}::${activeItem?.id ?? "single"}::${queueLength}`;
  React.useEffect(() => {
    void activeSignature;
    void label;
    void status;
    setDismissed(false);
  }, [activeSignature, label, status]);

  const prevStatusRef = React.useRef<ToneDynamicPillStatus>(effectiveStatus);
  React.useEffect(() => {
    if (prevStatusRef.current === effectiveStatus) return;
    prevStatusRef.current = effectiveStatus;
    if (effectiveStatus === "loading") {
      triggerToneHaptic("selection");
      triggerToneSound("tick");
    } else if (effectiveStatus === "success") {
      triggerToneHaptic("success");
      triggerToneSound("confirm");
    } else if (effectiveStatus === "error") {
      triggerToneHaptic("error");
      triggerToneSound("error");
    } else {
      triggerToneSound("pop");
    }
  }, [effectiveStatus]);

  const onDismissRef = React.useRef(onDismiss);
  onDismissRef.current = onDismiss;

  React.useEffect(() => {
    if (dismissed) return;
    if (!autoDismissMs || autoDismissMs <= 0) return;
    if (effectiveStatus !== "success" && effectiveStatus !== "idle") return;
    if (isExpanded || isHovered) return;

    const timer = window.setTimeout(() => {
      setDismissed(true);
      onDismissRef.current?.();
    }, autoDismissMs);

    return () => window.clearTimeout(timer);
  }, [dismissed, autoDismissMs, effectiveStatus, isExpanded, isHovered]);

  React.useEffect(() => {
    if (!isExpanded) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setExpanded(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isExpanded, setExpanded]);

  const statusGlyph = (
    <AnimatePresence mode="wait" initial={false}>
      <motion.span
        key={effectiveStatus}
        initial={
          mode === "instant" ? false : reduced ? { opacity: 0 } : { opacity: 0, scale: 0.72 }
        }
        animate={{ opacity: 1, scale: 1 }}
        exit={
          reduced
            ? { opacity: 0, transition: pillExitTransition }
            : { opacity: 0, scale: 0.72, transition: pillExitTransition }
        }
        transition={pillSnappyTransition}
        className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full"
      >
        {renderPillStatusGlyph(effectiveStatus, activeItem ? undefined : icon)}
      </motion.span>
    </AnimatePresence>
  );

  const toggleExpand = () => {
    if (!canExpand) return;
    triggerToneHaptic("selection");
    triggerToneSound("pop");
    setExpanded(!isExpanded);
  };

  const progressColor =
    effectiveStatus === "error"
      ? "var(--tone-danger)"
      : effectiveStatus === "success"
        ? "var(--tone-success)"
        : "var(--tone-accent)";

  const pillNode = (
    <AnimatePresence initial={false}>
      {!dismissed && (
        <motion.div
          key="tone-dynamic-pill"
          layout={!reduced}
          initial={
            mode === "instant"
              ? false
              : reduced
                ? { opacity: 0 }
                : { opacity: 0, scale: 0.94, y: position === "top" ? -6 : 6 }
          }
          animate={{ opacity: 1, scale: 1, y: 0 }}
          exit={
            reduced
              ? { opacity: 0, transition: pillExitTransition }
              : {
                  opacity: 0,
                  scale: 0.94,
                  y: position === "top" ? -6 : 6,
                  transition: pillExitTransition,
                }
          }
          transition={pillFluidTransition}
          style={{
            borderRadius: isExpanded ? 22 : 16,
          }}
          onMouseEnter={() => setIsHovered(true)}
          onMouseLeave={() => setIsHovered(false)}
          className={toneCn(
            "inline-block max-w-full",
            isExpanded ? "w-full max-w-[380px]" : "w-fit",
            className,
          )}
        >
          <ToneGlass
            preset="pill"
            interactive={!reduced}
            frost={frost}
            tone={glassTone}
            className={toneCn(
              "relative",
              isExpanded ? "rounded-[var(--tone-radius-xl)]" : "rounded-[var(--tone-radius-lg)]",
            )}
          >
            <div
              className={toneCn(
                "overflow-hidden",
                isExpanded ? "rounded-[var(--tone-radius-xl)]" : "rounded-[var(--tone-radius-lg)]",
              )}
            >
              <div
                role="status"
                aria-live="polite"
                className={toneCn(
                  "flex items-center gap-2",
                  isExpanded ? "px-4 py-3" : "px-3.5 py-2",
                )}
              >
                <button
                  type="button"
                  disabled={!canExpand}
                  aria-expanded={canExpand ? isExpanded : undefined}
                  aria-label={
                    canExpand
                      ? isExpanded
                        ? isZh
                          ? "收起状态详情"
                          : "Collapse status details"
                        : isZh
                          ? "展开状态详情"
                          : "Expand status details"
                      : undefined
                  }
                  onClick={toggleExpand}
                  className={toneCn(
                    "tone-focus flex min-w-0 flex-1 items-center gap-2 text-left",
                    canExpand ? "cursor-pointer" : "cursor-default",
                  )}
                >
                  {statusGlyph}
                  <span
                    style={{ fontSize: "var(--tone-text-sm)" }}
                    className="truncate font-medium tracking-[-0.01em] text-[var(--tone-ink)]"
                  >
                    {effectiveLabel}
                  </span>
                  {effectiveDetail && !isExpanded && (
                    <span
                      style={{ fontSize: "var(--tone-text-sm)" }}
                      className="tone-tabular hidden truncate text-[var(--tone-ink-muted)] sm:inline"
                    >
                      {effectiveDetail}
                    </span>
                  )}
                  {clampedProgress !== null && !isExpanded && (
                    <span
                      style={{
                        fontFamily: "var(--tone-font-mono)",
                        fontSize: "var(--tone-text-sm)",
                      }}
                      className="tone-tabular shrink-0 text-[var(--tone-ink-muted)]"
                    >
                      {clampedProgress}%
                    </span>
                  )}
                  {canExpand && (
                    <ChevronDown
                      size={13}
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                      className={toneCn(
                        "ml-auto shrink-0 text-[var(--tone-ink-faint)] transition-transform duration-[var(--tone-dur-control)] ease-[var(--tone-ease-out)]",
                        isExpanded && "rotate-180",
                      )}
                    />
                  )}
                </button>

                {hasQueue && queueLength > 1 && (
                  // biome-ignore lint/a11y/noStaticElementInteractions: stops button clicks inside queue controls from bubbling out
                  // biome-ignore lint/a11y/useKeyWithClickEvents: inner buttons handle keyboard activation
                  <div
                    className="flex shrink-0 items-center gap-0.5 border-l border-[var(--tone-border-subtle)] pl-1.5"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <span
                      style={{
                        fontFamily: "var(--tone-font-mono)",
                        fontSize: "var(--tone-text-sm)",
                      }}
                      className="tone-tabular inline-flex items-center rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-subtle)] px-1.5 py-0.5 font-medium text-[var(--tone-ink-secondary)]"
                    >
                      {activeQueueIndex + 1}/{queueLength}
                    </span>
                    <button
                      type="button"
                      onClick={() => selectQueueIndex(activeQueueIndex - 1)}
                      aria-label={isZh ? "上一个任务" : "Previous task"}
                      className="tone-focus inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded-[var(--tone-radius-sm)] text-[var(--tone-ink-muted)] transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                    >
                      <ChevronUp size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                    </button>
                    <button
                      type="button"
                      onClick={() => selectQueueIndex(activeQueueIndex + 1)}
                      aria-label={isZh ? "下一个任务" : "Next task"}
                      className="tone-focus inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded-[var(--tone-radius-sm)] text-[var(--tone-ink-muted)] transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                    >
                      <ChevronDown size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                    </button>
                  </div>
                )}

                {effectiveAction && (
                  // biome-ignore lint/a11y/noStaticElementInteractions: stops action slot clicks from bubbling out of pill
                  // biome-ignore lint/a11y/useKeyWithClickEvents: consumer action element handles keyboard activation
                  <div className="shrink-0" onClick={(e) => e.stopPropagation()}>
                    {effectiveAction}
                  </div>
                )}
              </div>

              {clampedProgress !== null && !isExpanded && (
                <div
                  aria-hidden="true"
                  className="h-[2px] w-full overflow-hidden bg-[var(--tone-border-subtle)]"
                >
                  <motion.div
                    initial={false}
                    animate={{ scaleX: clampedProgress / 100 }}
                    transition={pillProgressTransition}
                    style={{ backgroundColor: progressColor, transformOrigin: "left center" }}
                    className="h-full w-full"
                  />
                </div>
              )}

              <AnimatePresence initial={false}>
                {isExpanded && canExpand && (
                  <motion.div
                    key="expanded-body"
                    initial={
                      mode === "instant"
                        ? false
                        : reduced
                          ? { opacity: 0 }
                          : { opacity: 0, height: 0 }
                    }
                    animate={{ opacity: 1, height: "auto" }}
                    exit={
                      reduced
                        ? { opacity: 0, transition: pillExitTransition }
                        : {
                            opacity: 0,
                            height: 0,
                            transition: pillExitTransition,
                          }
                    }
                    transition={pillFluidTransition}
                    className="overflow-hidden"
                  >
                    <div className="space-y-2.5 border-t border-[var(--tone-border-subtle)] px-4 pt-3 pb-3.5">
                      {(effectiveDetail || clampedProgress !== null) && (
                        <div className="space-y-1.5">
                          <div className="flex items-center justify-between gap-2">
                            {effectiveDetail && (
                              <div
                                style={{ fontSize: "var(--tone-text-sm)" }}
                                className="tone-tabular truncate text-[var(--tone-ink-muted)]"
                              >
                                {effectiveDetail}
                              </div>
                            )}
                            {clampedProgress !== null && (
                              <span
                                style={{
                                  fontFamily: "var(--tone-font-mono)",
                                  fontSize: "var(--tone-text-sm)",
                                }}
                                className="tone-tabular ml-auto shrink-0 font-medium text-[var(--tone-ink-secondary)]"
                              >
                                {clampedProgress}%
                              </span>
                            )}
                          </div>
                          {clampedProgress !== null && (
                            <div
                              role="progressbar"
                              aria-valuenow={clampedProgress}
                              aria-valuemin={0}
                              aria-valuemax={100}
                              className="h-[2px] w-full overflow-hidden rounded-full bg-[var(--tone-border-subtle)]"
                            >
                              <motion.div
                                initial={false}
                                animate={{ scaleX: clampedProgress / 100 }}
                                transition={pillProgressTransition}
                                style={{
                                  backgroundColor: progressColor,
                                  transformOrigin: "left center",
                                }}
                                className="h-full w-full rounded-full"
                              />
                            </div>
                          )}
                        </div>
                      )}

                      {effectiveExpandedContent && (
                        <div
                          style={{ fontSize: "var(--tone-text-sm)" }}
                          className="text-[var(--tone-ink-secondary)]"
                        >
                          {effectiveExpandedContent}
                        </div>
                      )}

                      {hasQueue && queue && queue.length > 1 && (
                        <div className="space-y-1 border-t border-[var(--tone-border-subtle)] pt-2.5">
                          <div
                            style={{ fontSize: "var(--tone-text-sm)" }}
                            className="font-medium text-[var(--tone-ink-faint)]"
                          >
                            {isZh ? `任务队列 (${queue.length})` : `Task Queue (${queue.length})`}
                          </div>
                          <div className="tone-scrollbar max-h-44 space-y-1 overflow-y-auto pr-0.5">
                            {queue.map((item, idx) => {
                              const isCurrent = idx === activeQueueIndex;
                              const itemPct =
                                item.progress !== undefined && Number.isFinite(item.progress)
                                  ? Math.max(0, Math.min(100, Math.round(item.progress)))
                                  : null;
                              return (
                                <button
                                  key={item.id}
                                  type="button"
                                  onClick={() => selectQueueIndex(idx)}
                                  className={toneCn(
                                    "tone-focus flex w-full cursor-pointer items-center gap-2 rounded-[var(--tone-radius-md)] border px-2 py-1.5 text-left transition-colors duration-[var(--tone-dur-micro)]",
                                    isCurrent
                                      ? "border-[var(--tone-border)] bg-[var(--tone-bg-selected)]"
                                      : "border-transparent hover:bg-[var(--tone-bg-hover)]",
                                  )}
                                >
                                  <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center">
                                    {renderPillStatusGlyph(item.status, undefined, true)}
                                  </span>
                                  <span className="min-w-0 flex-1">
                                    <span
                                      style={{ fontSize: "var(--tone-text-sm)" }}
                                      className="block truncate font-medium text-[var(--tone-ink)]"
                                    >
                                      {item.label}
                                    </span>
                                    {item.detail && (
                                      <span
                                        style={{ fontSize: "var(--tone-text-sm)" }}
                                        className="tone-tabular block truncate text-[var(--tone-ink-muted)]"
                                      >
                                        {item.detail}
                                      </span>
                                    )}
                                  </span>
                                  {itemPct !== null && (
                                    <span
                                      style={{
                                        fontFamily: "var(--tone-font-mono)",
                                        fontSize: "var(--tone-text-sm)",
                                      }}
                                      className="tone-tabular shrink-0 text-[var(--tone-ink-faint)]"
                                    >
                                      {itemPct}%
                                    </span>
                                  )}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      )}
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
          </ToneGlass>
        </motion.div>
      )}
    </AnimatePresence>
  );

  if (position === "inline") {
    return pillNode;
  }

  return (
    <TonePortal viewport>
      <div
        className={toneCn(
          "pointer-events-none fixed inset-x-0 z-[var(--tone-z-toast)] flex justify-center px-4",
          position === "top"
            ? "top-[max(14px,env(safe-area-inset-top))]"
            : "bottom-[max(16px,env(safe-area-inset-bottom))]",
        )}
      >
        <div className="pointer-events-auto">{pillNode}</div>
      </div>
    </TonePortal>
  );
}

export const DynamicPill = ToneDynamicPill;
export type DynamicPillStatus = ToneDynamicPillStatus;
export type DynamicPillPosition = ToneDynamicPillPosition;
export type DynamicPillQueueItem = ToneDynamicPillQueueItem;
export type DynamicPillProps = ToneDynamicPillProps;
