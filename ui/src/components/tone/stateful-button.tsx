"use client";

import { Loader2, X } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import {
  resolveToneTransition,
  TONE_DURATIONS,
  TONE_EASE_OUT,
  TONE_ENTER_TRANSITION,
  TONE_ERROR_SHAKE,
  TONE_EXIT_TRANSITION,
  TONE_PRESS,
  TONE_SPRING_SNAPPY,
} from "../../motion";
import { useToneGlassContext } from "./glass";
import { TONE_ICON_STROKE, ToneIconCheck } from "./icon";
import { useToneLocale, useToneMotionMode } from "./portal";
import { ToneTextMorph } from "./presence";
import { type ToneLocale, toneCn } from "./utils";

export type ToneStatefulButtonStatus = "idle" | "loading" | "success" | "error";

export interface ToneStatefulButtonProps {
  status?: ToneStatefulButtonStatus;
  idleLabel: string;
  loadingLabel?: string;
  successLabel?: string;
  errorLabel?: string;
  onClick?: () => void;
  variant?: "primary" | "outline" | "secondary";
  size?: "sm" | "md";
  locale?: ToneLocale;
  className?: string;
}

export function ToneStatefulButton({
  status = "idle",
  idleLabel,
  loadingLabel,
  successLabel,
  errorLabel,
  onClick,
  variant = "primary",
  size = "md",
  locale: localeProp,
  className = "",
}: ToneStatefulButtonProps) {
  const locale = useToneLocale(localeProp);
  const isZh = locale === "zh";
  const motionMode = useToneMotionMode();
  const reduced = motionMode !== "normal";
  const springTx = resolveToneTransition(TONE_SPRING_SNAPPY, motionMode);
  const enterTx = resolveToneTransition(TONE_ENTER_TRANSITION, motionMode);
  const exitTx = resolveToneTransition(TONE_EXIT_TRANSITION, motionMode);
  const shakeTx = resolveToneTransition(TONE_ERROR_SHAKE.transition, motionMode);
  const label =
    status === "loading"
      ? (loadingLabel ?? idleLabel)
      : status === "success"
        ? (successLabel ?? (isZh ? "已完成" : "Done"))
        : status === "error"
          ? (errorLabel ?? (isZh ? "重试" : "Retry"))
          : idleLabel;

  const glassCtx = useToneGlassContext();
  const isFloatingSecondary =
    glassCtx.isInsideFloating && (variant === "outline" || variant === "secondary");

  const variantCls = {
    primary:
      status === "error"
        ? "tone-bevel-cta border-transparent bg-[var(--tone-danger-solid)] text-[var(--tone-ink-on-danger)] shadow-[var(--tone-bevel-primary,var(--tone-shadow-sm))] hover:bg-[var(--tone-danger-solid-hover,var(--tone-danger-solid))]"
        : "tone-bevel-cta border-transparent bg-[var(--tone-primary)] text-[var(--tone-ink-on-primary)] shadow-[var(--tone-bevel-primary,var(--tone-shadow-sm))] hover:bg-[var(--tone-primary-hover)] active:bg-[var(--tone-primary-active)]",
    outline: isFloatingSecondary
      ? "border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink)] hover:bg-[var(--tone-bg-hover)]"
      : "border-[var(--tone-border-control)] bg-transparent text-[var(--tone-ink)] hover:border-[var(--tone-border-hover)] hover:bg-[var(--tone-bg-hover)]",
    secondary: isFloatingSecondary
      ? "border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink)] hover:bg-[var(--tone-bg-hover)]"
      : "border-[var(--tone-border-control)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink)] shadow-[var(--tone-shadow-xs)] hover:border-[var(--tone-border-hover)] hover:bg-[var(--tone-bg-subtle)]",
  }[variant];

  const sizeCls =
    size === "sm"
      ? "h-[var(--tone-control-h-sm)] px-3.5 text-[length:var(--tone-text-sm)]"
      : "h-[var(--tone-control-h-md)] px-4 text-[length:var(--tone-text-caption)]";

  const iconMotion = reduced
    ? {
        initial: { opacity: 0 },
        animate: { opacity: 1 },
        exit: { opacity: 0, transition: exitTx },
        transition: enterTx,
      }
    : {
        initial: { opacity: 0, scale: 0.65 },
        animate: { opacity: 1, scale: 1 },
        exit: { opacity: 0, scale: 0.65, transition: exitTx },
        transition: enterTx,
      };

  return (
    <motion.button
      type="button"
      layout={!reduced}
      animate={!reduced && status === "error" ? { x: TONE_ERROR_SHAKE.x } : { x: 0 }}
      whileTap={
        !reduced && status !== "loading"
          ? {
              scale: TONE_PRESS.control,
              transition: { duration: TONE_DURATIONS.instant, ease: TONE_EASE_OUT },
            }
          : undefined
      }
      transition={{
        layout: springTx,
        x: shakeTx,
        scale: springTx,
      }}
      disabled={status === "loading"}
      onClick={onClick}
      style={{ fontFamily: "var(--tone-font-sans)" }}
      className={toneCn(
        "tone-focus relative inline-flex cursor-pointer items-center justify-center gap-2 overflow-visible rounded-[var(--tone-radius-md)] border font-medium transition-[background-color,border-color,color,box-shadow,opacity] duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)] disabled:cursor-wait",
        variantCls,
        sizeCls,
        className,
      )}
    >
      <AnimatePresence mode="popLayout" initial={false}>
        {status === "loading" && (
          <motion.span
            key="spin"
            {...iconMotion}
            className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center"
          >
            <Loader2
              size={14}
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
              className="tone-spinner"
            />
          </motion.span>
        )}
        {status === "success" && (
          <motion.span
            key="ok"
            {...iconMotion}
            className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center"
          >
            <ToneIconCheck size={14} active />
          </motion.span>
        )}
        {status === "error" && (
          <motion.span
            key="err"
            {...iconMotion}
            className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center"
          >
            <X size={14} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          </motion.span>
        )}
      </AnimatePresence>
      <motion.span
        layout={reduced ? false : "position"}
        transition={springTx}
        className="inline-flex items-center"
      >
        <ToneTextMorph text={label} />
      </motion.span>
    </motion.button>
  );
}

export const StatefulButton = ToneStatefulButton;
