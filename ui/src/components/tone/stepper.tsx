"use client";

import { AlertCircle } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import * as React from "react";
import {
  resolveToneTransition,
  TONE_DURATIONS,
  TONE_EASE_DRAWER,
  TONE_INSTANT_TRANSITION,
  TONE_SPRING_SNAPPY,
} from "../../motion";
import { TONE_ICON_STROKE, ToneIconCheck } from "./icon";
import { useToneMotionMode } from "./portal";
import { toneCn } from "./utils";

export type ToneStepperStepStatus = "pending" | "active" | "done" | "error";

export interface ToneStepperStep {
  id: string;
  label: string;
  meta?: string;
  description?: React.ReactNode;
  status?: ToneStepperStepStatus;
  disabled?: boolean;
}

export interface ToneStepperProps {
  steps: ReadonlyArray<ToneStepperStep>;
  currentIndex: number;
  orientation?: "horizontal" | "vertical";
  onStepClick?: (index: number) => void;
  className?: string;
}

export function ToneStepper({
  steps,
  currentIndex,
  orientation = "horizontal",
  onStepClick,
  className = "",
}: ToneStepperProps) {
  const motionMode = useToneMotionMode();
  const reduced = motionMode !== "normal";
  const badgeSpringTx = resolveToneTransition(TONE_SPRING_SNAPPY, motionMode);
  const connectorTx = resolveToneTransition(
    { duration: TONE_DURATIONS.sheet, ease: TONE_EASE_DRAWER },
    motionMode,
    TONE_INSTANT_TRANSITION,
  );

  const resolveStatus = (step: ToneStepperStep, idx: number): ToneStepperStepStatus => {
    if (step.status) return step.status;
    if (idx < currentIndex) return "done";
    if (idx === currentIndex) return "active";
    return "pending";
  };

  const renderBadge = (status: ToneStepperStepStatus, idx: number) => (
    <motion.span
      layout={!reduced}
      animate={reduced ? undefined : { scale: status === "active" ? 1.05 : 1 }}
      transition={badgeSpringTx}
      className={toneCn(
        "tone-tabular flex h-6 w-6 shrink-0 items-center justify-center rounded-full border text-[length:var(--tone-text-xs)] font-semibold transition-colors",
        status === "done"
          ? "border-[var(--tone-primary)] bg-[var(--tone-primary)] text-[var(--tone-ink-on-primary)]"
          : status === "active"
            ? "border-[var(--tone-primary)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink)] shadow-[0_0_0_3px_var(--tone-bg-selected)]"
            : status === "error"
              ? "border-[var(--tone-danger)] bg-[var(--tone-danger-soft)] text-[var(--tone-danger-ink)]"
              : "border-[var(--tone-border-strong)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink-muted)]",
      )}
    >
      <AnimatePresence initial={false} mode="popLayout">
        {status === "done" ? (
          <motion.span
            key="done"
            initial={reduced ? false : { opacity: 0, scale: 0.6 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.6 }}
            transition={badgeSpringTx}
            className="inline-flex items-center justify-center"
          >
            <ToneIconCheck size={12} strokeWidth={1.75} active />
          </motion.span>
        ) : status === "error" ? (
          <motion.span
            key="error"
            initial={reduced ? false : { opacity: 0, scale: 0.6 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.6 }}
            transition={badgeSpringTx}
            className="inline-flex items-center justify-center"
          >
            <AlertCircle size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          </motion.span>
        ) : (
          <motion.span
            key="index"
            initial={reduced ? false : { opacity: 0, scale: 0.6 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.6 }}
            transition={badgeSpringTx}
            className="inline-flex items-center justify-center"
          >
            {idx + 1}
          </motion.span>
        )}
      </AnimatePresence>
    </motion.span>
  );

  if (orientation === "vertical") {
    return (
      <ol className={toneCn("m-0 flex list-none flex-col p-0", className)}>
        {steps.map((step, idx) => {
          const status = resolveStatus(step, idx);
          const clickable = Boolean(onStepClick) && !step.disabled;
          const isLast = idx === steps.length - 1;
          return (
            <li key={step.id} className="relative flex gap-3 pb-5 last:pb-0">
              <div className="flex flex-col items-center">
                <button
                  type="button"
                  disabled={!clickable}
                  aria-current={status === "active" ? "step" : undefined}
                  onClick={() => clickable && onStepClick?.(idx)}
                  className={toneCn(
                    "tone-focus rounded-full",
                    clickable ? "cursor-pointer" : "cursor-default",
                    step.disabled && "opacity-45",
                  )}
                >
                  {renderBadge(status, idx)}
                </button>
                {!isLast && (
                  <div className="mt-1.5 w-[1.5px] flex-1 overflow-hidden rounded-full bg-[var(--tone-border)]">
                    <motion.div
                      initial={false}
                      animate={{ scaleY: idx < currentIndex ? 1 : 0 }}
                      transition={connectorTx}
                      style={{ originY: 0 }}
                      className="h-full w-full bg-[var(--tone-primary)]"
                    />
                  </div>
                )}
              </div>
              <div className="min-w-0 flex-1 pt-0.5">
                <div className="flex items-baseline justify-between gap-2">
                  <button
                    type="button"
                    disabled={!clickable}
                    onClick={() => clickable && onStepClick?.(idx)}
                    className={toneCn(
                      "tone-focus text-left text-[length:var(--tone-text-caption)] font-medium",
                      status === "error"
                        ? "text-[var(--tone-danger-ink)]"
                        : status === "active" || status === "done"
                          ? "text-[var(--tone-ink)]"
                          : "text-[var(--tone-ink-muted)]",
                      clickable ? "cursor-pointer hover:underline" : "cursor-default",
                    )}
                  >
                    {step.label}
                  </button>
                  {step.meta && (
                    <span className="tone-tabular shrink-0 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-faint)]">
                      {step.meta}
                    </span>
                  )}
                </div>
                {step.description && (
                  <div className="mt-1 text-[length:var(--tone-text-caption)] leading-relaxed text-[var(--tone-ink-muted)]">
                    {step.description}
                  </div>
                )}
              </div>
            </li>
          );
        })}
      </ol>
    );
  }

  return (
    <div
      className={toneCn(
        "tone-no-scrollbar flex w-full max-w-full items-start overflow-x-auto pb-0.5",
        className,
      )}
    >
      {steps.map((step, idx) => {
        const status = resolveStatus(step, idx);
        const clickable = Boolean(onStepClick) && !step.disabled;
        return (
          <React.Fragment key={step.id}>
            <button
              type="button"
              disabled={!clickable}
              aria-current={status === "active" ? "step" : undefined}
              onClick={() => clickable && onStepClick?.(idx)}
              className={toneCn(
                "tone-focus group flex shrink-0 items-start gap-2 rounded-[var(--tone-radius-md)] text-left",
                clickable ? "cursor-pointer" : "cursor-default",
                step.disabled && "opacity-45",
              )}
            >
              {renderBadge(status, idx)}
              <span className="min-w-0 pt-0.5">
                <span className="flex items-baseline gap-1.5">
                  <span
                    className={toneCn(
                      "block truncate text-[length:var(--tone-text-caption)] font-medium",
                      status === "error"
                        ? "text-[var(--tone-danger-ink)]"
                        : status === "active" || status === "done"
                          ? "text-[var(--tone-ink)]"
                          : "text-[var(--tone-ink-muted)]",
                    )}
                  >
                    {step.label}
                  </span>
                  {step.meta && (
                    <span className="tone-tabular shrink-0 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-faint)]">
                      {step.meta}
                    </span>
                  )}
                </span>
                {step.description && (
                  <span className="mt-0.5 block text-[length:var(--tone-text-caption)] leading-snug text-[var(--tone-ink-muted)]">
                    {step.description}
                  </span>
                )}
              </span>
            </button>
            {idx < steps.length - 1 && (
              <div className="mx-2.5 mt-3 h-[1.5px] min-w-[20px] flex-1 overflow-hidden rounded-full bg-[var(--tone-border)]">
                <motion.div
                  initial={false}
                  animate={{ scaleX: idx < currentIndex ? 1 : 0 }}
                  transition={connectorTx}
                  style={{ originX: 0 }}
                  className="h-full w-full bg-[var(--tone-primary)]"
                />
              </div>
            )}
          </React.Fragment>
        );
      })}
    </div>
  );
}

export const Stepper = ToneStepper;
export type StepperStep = ToneStepperStep;
export type StepperStepStatus = ToneStepperStepStatus;
export type StepperProps = ToneStepperProps;
