"use client";

import { AlertCircle, Eye, EyeOff, X } from "lucide-react";
import { AnimatePresence, motion, useAnimate } from "motion/react";
import * as React from "react";
import { resolveToneTransition, TONE_ERROR_SHAKE, TONE_EXIT_TRANSITION } from "../../motion";
import { useToneFieldContext, useToneFormError } from "./field";
import { mergeRefs, useIsomorphicLayoutEffect, useToneLocale, useToneMotionMode } from "./portal";
import { ToneCollapse } from "./presence";
import { toneCn } from "./utils";

export type ToneInputSize = "sm" | "md" | "lg";
export type ToneInputSurface = "default" | "subtle" | "ghost" | "glass";

export interface ToneInputProps extends Omit<React.InputHTMLAttributes<HTMLInputElement>, "size"> {
  size?: ToneInputSize;
  surface?: ToneInputSurface;
  htmlSize?: number;
  leadingIcon?: React.ReactNode;
  startAdornment?: React.ReactNode;
  trailing?: React.ReactNode;
  endAdornment?: React.ReactNode;
  clearable?: boolean;
  onClear?: () => void;
  togglePassword?: boolean;
  error?: string | boolean | null;
  locale?: "zh" | "en";
  wrapperClassName?: string;
}

export const ToneInput = React.forwardRef<HTMLInputElement, ToneInputProps>(function ToneInput(
  {
    size = "md",
    surface = "default",
    htmlSize,
    leadingIcon,
    startAdornment,
    trailing,
    endAdornment,
    clearable = false,
    onClear,
    togglePassword = false,
    error,
    locale: localeProp,
    wrapperClassName = "",
    className = "",
    style,
    type = "text",
    value,
    defaultValue,
    onChange,
    "aria-invalid": ariaInvalidProp,
    "aria-describedby": ariaDescribedbyProp,
    ...rest
  },
  ref,
) {
  const locale = useToneLocale(localeProp);
  const isZh = locale === "zh";
  const motionMode = useToneMotionMode();
  const reduced = motionMode !== "normal";
  const microTx = resolveToneTransition(TONE_EXIT_TRANSITION, motionMode);
  const fieldCtx = useToneFieldContext();
  const resolvedName = rest.name ?? fieldCtx?.name;
  const formError = useToneFormError(resolvedName);
  const [showPwd, setShowPwd] = React.useState(false);
  const [uncontrolledText, setUncontrolledText] = React.useState(
    defaultValue !== undefined ? String(defaultValue) : "",
  );
  const innerRef = React.useRef<HTMLInputElement | null>(null);
  const trailingRef = React.useRef<HTMLSpanElement | null>(null);
  const [measuredTrailingPx, setMeasuredTrailingPx] = React.useState<number | null>(null);
  const errorId = React.useId();

  const resolvedLeading = leadingIcon ?? startAdornment;
  const resolvedTrailing = trailing ?? endAdornment;
  const isControlled = value !== undefined;
  const currentValueStr = isControlled ? String(value) : uncontrolledText;
  const isAriaInvalid = ariaInvalidProp === true || ariaInvalidProp === "true";
  const effectiveDisabled = Boolean(rest.disabled ?? fieldCtx?.disabled);
  const effectiveRequired = Boolean(rest.required ?? fieldCtx?.required);
  const effectiveId = rest.id ?? fieldCtx?.controlId;
  const inheritedError = fieldCtx ? null : formError;
  const hasError =
    Boolean(error) || isAriaInvalid || Boolean(fieldCtx?.invalid) || Boolean(inheritedError);
  const errorMessage =
    typeof error === "string" && error.length > 0 ? error : error === false ? null : inheritedError;
  const showInlineError = Boolean(errorMessage && !fieldCtx?.errorMessage);
  const lastErrorRef = React.useRef<string | null>(errorMessage);
  if (errorMessage) lastErrorRef.current = errorMessage;
  const effectiveType = togglePassword ? (showPwd ? "text" : "password") : type;
  const canClear =
    clearable &&
    !effectiveDisabled &&
    currentValueStr.length > 0 &&
    (Boolean(onClear) || !isControlled);

  const describedBy =
    [
      ariaDescribedbyProp,
      fieldCtx?.descriptionId,
      fieldCtx?.errorId,
      errorMessage ? errorId : undefined,
    ]
      .filter(Boolean)
      .join(" ") || undefined;

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (!isControlled) setUncontrolledText(e.target.value);
    onChange?.(e);
  };

  const handleClear = () => {
    if (!isControlled && innerRef.current) {
      innerRef.current.value = "";
      setUncontrolledText("");
    }
    onClear?.();
    innerRef.current?.focus();
  };

  const trailingSlotCount =
    (canClear ? 1 : 0) + (togglePassword ? 1 : 0) + (resolvedTrailing ? 1 : 0);

  useIsomorphicLayoutEffect(() => {
    const el = trailingRef.current;
    if (!el || trailingSlotCount === 0) {
      setMeasuredTrailingPx(null);
      return;
    }
    const update = () => {
      const width = Math.ceil(el.getBoundingClientRect().width);
      setMeasuredTrailingPx(width > 0 ? width + 16 : null);
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [trailingSlotCount, canClear, togglePassword, Boolean(resolvedTrailing)]);

  const fallbackPaddingRightClass =
    trailingSlotCount === 0
      ? resolvedLeading
        ? "pr-3"
        : ""
      : resolvedTrailing && (canClear || togglePassword)
        ? "pr-24"
        : trailingSlotCount >= 2
          ? "pr-16"
          : resolvedTrailing
            ? "pr-14"
            : "pr-9";

  const prevErrorRef = React.useRef(hasError);
  const [shakeScope, animateShake] = useAnimate();
  React.useEffect(() => {
    const triggered = hasError && !prevErrorRef.current;
    prevErrorRef.current = hasError;
    if (!triggered || reduced || !shakeScope.current) return;
    const controls = animateShake(
      shakeScope.current,
      { x: TONE_ERROR_SHAKE.x },
      TONE_ERROR_SHAKE.transition,
    );
    return () => {
      controls.stop();
    };
  }, [hasError, reduced, shakeScope, animateShake]);

  const isGlassSurface = surface === "glass";
  const useGlassClearDrop = isGlassSurface && clearable && !togglePassword && !resolvedTrailing;
  const effectiveTrailingSlotCount = useGlassClearDrop ? 0 : trailingSlotCount;
  const dropSizeClass =
    size === "sm"
      ? "h-[var(--tone-control-h-sm)] w-[var(--tone-control-h-sm)]"
      : size === "lg"
        ? "h-[var(--tone-control-h-lg)] w-[var(--tone-control-h-lg)]"
        : "h-[var(--tone-control-h-md)] w-[var(--tone-control-h-md)]";

  return (
    <div data-tone-input-root="" className={toneCn("w-full min-w-0", wrapperClassName)}>
      <div
        ref={shakeScope}
        className={toneCn(
          "relative flex h-full items-center",
          isGlassSurface &&
            "tone-glass-lens overflow-visible rounded-[var(--tone-radius-md)] border transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)]",
          isGlassSurface && hasError && "border-[var(--tone-danger)]",
          useGlassClearDrop && canClear && "pr-11",
        )}
      >
        {resolvedLeading && (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute left-3.5 z-20 inline-flex items-center text-[var(--tone-ink-faint)]"
          >
            {resolvedLeading}
          </span>
        )}
        <input
          {...rest}
          ref={mergeRefs(innerRef, ref)}
          size={htmlSize}
          id={effectiveId}
          name={resolvedName}
          disabled={effectiveDisabled}
          required={effectiveRequired}
          type={effectiveType}
          value={value}
          defaultValue={defaultValue}
          onChange={handleChange}
          aria-invalid={hasError ? true : ariaInvalidProp}
          aria-describedby={describedBy}
          style={{
            fontFamily: "var(--tone-font-sans)",
            ...(measuredTrailingPx !== null && effectiveTrailingSlotCount > 0
              ? { paddingRight: `${measuredTrailingPx}px` }
              : {}),
            ...style,
          }}
          className={toneCn(
            "tone-input-focus relative z-10 w-full min-w-0 rounded-[var(--tone-radius-md)] border text-[16px] text-[var(--tone-ink)] transition-[border-color,box-shadow,background-color] duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)] outline-none",
            "placeholder:text-[var(--tone-ink-faint)] disabled:cursor-not-allowed disabled:opacity-50",
            size === "sm"
              ? "h-[var(--tone-control-h-sm)] sm:text-[length:var(--tone-text-sm)]"
              : size === "lg"
                ? "h-[var(--tone-control-h-lg)] sm:text-[length:var(--tone-text-base)]"
                : "h-[var(--tone-control-h-md)] sm:text-[length:var(--tone-text-caption)]",
            isGlassSurface
              ? "border-transparent bg-transparent shadow-none"
              : surface === "ghost"
                ? hasError
                  ? "border-[var(--tone-danger)] bg-transparent shadow-none focus:shadow-[var(--tone-shadow-danger-focus,var(--tone-shadow-focus))]"
                  : "border-transparent bg-transparent shadow-none hover:bg-[var(--tone-bg-hover)] focus:border-[var(--tone-control-accent,var(--tone-accent))] focus:bg-[var(--tone-bg-surface)] focus:shadow-[var(--tone-shadow-input-focus,var(--tone-shadow-focus))]"
                : surface === "subtle"
                  ? hasError
                    ? "border-[var(--tone-danger)] bg-[var(--tone-bg-subtle)] shadow-[var(--tone-input-trough,none)] focus:shadow-[var(--tone-shadow-danger-focus,var(--tone-shadow-focus))]"
                    : "border-transparent bg-[var(--tone-bg-subtle)] shadow-[var(--tone-input-trough,none)] hover:border-[var(--tone-border)] focus:border-[var(--tone-control-accent,var(--tone-accent))] focus:bg-[var(--tone-bg-surface)] focus:shadow-[var(--tone-shadow-input-focus,var(--tone-shadow-focus))]"
                  : hasError
                    ? "border-[var(--tone-danger)] bg-[var(--tone-bg-input)] shadow-[var(--tone-input-trough,none)] focus:shadow-[var(--tone-shadow-danger-focus,var(--tone-shadow-focus))]"
                    : "border-[var(--tone-border-control)] bg-[var(--tone-bg-input)] shadow-[var(--tone-input-trough,none)] hover:border-[var(--tone-border-hover)] focus:border-[var(--tone-control-accent,var(--tone-accent))] focus:shadow-[var(--tone-shadow-input-focus,var(--tone-shadow-focus))]",
            resolvedLeading ? "pl-9" : "px-3.5",
            effectiveTrailingSlotCount > 0 ? fallbackPaddingRightClass : "",
            className,
          )}
        />
        {useGlassClearDrop && (
          <button
            type="button"
            tabIndex={canClear ? 0 : -1}
            aria-hidden={!canClear}
            onClick={handleClear}
            aria-label={isZh ? "清除" : "Clear"}
            className={toneCn(
              "tone-focus absolute top-0 right-0 z-10 inline-flex cursor-pointer items-center justify-center rounded-[var(--tone-radius-sm)] text-[var(--tone-ink-muted)] transition-[opacity,transform,color] duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)] hover:text-[var(--tone-ink)]",
              dropSizeClass,
              canClear
                ? "scale-100 opacity-100"
                : reduced
                  ? "pointer-events-none opacity-0"
                  : "pointer-events-none scale-[0.85] opacity-0",
            )}
          >
            <X size={14} strokeWidth={1.5} absoluteStrokeWidth />
          </button>
        )}
        {(effectiveTrailingSlotCount > 0 || (clearable && !useGlassClearDrop)) && (
          <span
            ref={trailingRef}
            className="absolute right-2.5 z-10 inline-flex shrink-0 items-center gap-1.5"
          >
            <AnimatePresence initial={false}>
              {canClear && !useGlassClearDrop && (
                <motion.button
                  key="tone-input-clear"
                  type="button"
                  onClick={handleClear}
                  aria-label={isZh ? "清除" : "Clear"}
                  initial={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.85 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.85 }}
                  transition={microTx}
                  className="tone-focus tone-touch-target inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded-[var(--tone-radius-sm)] text-[var(--tone-ink-faint)] transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                >
                  <X size={13} strokeWidth={1.5} absoluteStrokeWidth />
                </motion.button>
              )}
            </AnimatePresence>
            {togglePassword && (
              <button
                type="button"
                onClick={() => setShowPwd((v) => !v)}
                aria-label={
                  showPwd
                    ? isZh
                      ? "隐藏密码"
                      : "Hide password"
                    : isZh
                      ? "显示密码"
                      : "Show password"
                }
                className="tone-focus tone-touch-target inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded-[var(--tone-radius-sm)] text-[var(--tone-ink-faint)] transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
              >
                <AnimatePresence mode="wait" initial={false}>
                  <motion.span
                    key={showPwd ? "hide" : "show"}
                    initial={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.85 }}
                    animate={{ opacity: 1, scale: 1 }}
                    exit={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.85 }}
                    transition={microTx}
                    className="inline-flex items-center justify-center"
                  >
                    {showPwd ? (
                      <EyeOff size={13} strokeWidth={1.5} absoluteStrokeWidth />
                    ) : (
                      <Eye size={13} strokeWidth={1.5} absoluteStrokeWidth />
                    )}
                  </motion.span>
                </AnimatePresence>
              </button>
            )}
            {resolvedTrailing}
          </span>
        )}
      </div>
      <ToneCollapse open={showInlineError} unmountOnExit>
        <p
          id={errorId}
          role="alert"
          className="flex items-center gap-1.5 pt-1 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-danger-ink)]"
        >
          <AlertCircle size={12} strokeWidth={1.5} absoluteStrokeWidth className="shrink-0" />
          <span>{errorMessage ?? lastErrorRef.current}</span>
        </p>
      </ToneCollapse>
    </div>
  );
});

export const Input = ToneInput;
export type InputProps = ToneInputProps;
