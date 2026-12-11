"use client";

import { NumberField as BaseNumberField } from "@base-ui/react/number-field";
import { AlertCircle, ChevronDown, ChevronUp, Minus, MoveHorizontal, Plus } from "lucide-react";
import * as React from "react";
import { useToneFieldContext, useToneFormError } from "./field";
import { TONE_ICON_STROKE } from "./icon";
import { triggerToneHaptic, useToneLocale } from "./portal";
import { ToneCollapse } from "./presence";
import { type ToneLocale, toneCn } from "./utils";

export interface ToneNumberFieldProps {
  value?: number | null;
  defaultValue?: number;
  onValueChange?: (value: number | null) => void;
  min?: number;
  max?: number;
  step?: number;
  smallStep?: number;
  largeStep?: number;
  label?: string;
  placeholder?: string;
  prefix?: React.ReactNode;
  suffix?: React.ReactNode;
  format?: Intl.NumberFormatOptions;
  size?: "sm" | "md" | "lg";
  /** Stepper button layout: `"split"` (− left / + right), `"stacked"` (right ↑/↓ chevrons), or `"inline"` (borderless readout with circular micro-steppers). */
  layout?: "split" | "stacked" | "inline";
  /** Text alignment inside the numeric input (defaults to `"center"` for `split`, `"left"` for `stacked`). */
  align?: "left" | "center" | "right";
  disabled?: boolean;
  readOnly?: boolean;
  required?: boolean;
  allowWheelScrub?: boolean;
  /** Enable horizontal pointer-drag scrubbing on the field label (default `true` when `label` is set). */
  scrub?: boolean;
  error?: string | boolean | null;
  id?: string;
  name?: string;
  locale?: ToneLocale;
  "aria-label"?: string;
  "aria-invalid"?: React.AriaAttributes["aria-invalid"];
  "aria-describedby"?: string;
  "aria-labelledby"?: string;
  className?: string;
}

/**
 * Accessible numeric stepper input backed by `@base-ui/react/number-field` with tabular numerals and tactile step buttons.
 */
export const ToneNumberField = React.forwardRef<HTMLInputElement, ToneNumberFieldProps>(
  function ToneNumberField(
    {
      value,
      defaultValue,
      onValueChange,
      min,
      max,
      step = 1,
      smallStep,
      largeStep,
      label,
      placeholder,
      prefix,
      suffix,
      format,
      size = "md",
      layout = "split",
      align,
      disabled,
      readOnly = false,
      required,
      allowWheelScrub = false,
      scrub = true,
      error,
      id: idProp,
      name,
      locale: localeProp,
      "aria-label": ariaLabelProp,
      "aria-invalid": ariaInvalidProp,
      "aria-describedby": ariaDescribedbyProp,
      "aria-labelledby": ariaLabelledbyProp,
      className = "",
    },
    forwardedRef,
  ) {
    const locale = useToneLocale(localeProp);
    const isZh = locale === "zh";
    const fieldCtx = useToneFieldContext();
    const resolvedName = name ?? fieldCtx?.name;
    const formError = useToneFormError(resolvedName);
    const autoId = React.useId();
    const id = idProp ?? fieldCtx?.controlId ?? autoId;
    const errorId = `${id}-error`;

    const effectiveDisabled = Boolean(disabled ?? fieldCtx?.disabled);
    const effectiveRequired = Boolean(required ?? fieldCtx?.required);
    const inheritedError = fieldCtx ? null : formError;
    const isAriaInvalid = ariaInvalidProp === true || ariaInvalidProp === "true";
    const hasError =
      Boolean(error) || isAriaInvalid || Boolean(fieldCtx?.invalid) || Boolean(inheritedError);
    const errorMessage =
      typeof error === "string" && error.length > 0
        ? error
        : error === false
          ? null
          : inheritedError;
    const showInlineError = Boolean(errorMessage && !fieldCtx?.errorMessage);
    const lastErrorRef = React.useRef<string | null>(errorMessage);
    if (errorMessage) lastErrorRef.current = errorMessage;
    const describedBy =
      [
        ariaDescribedbyProp,
        fieldCtx?.descriptionId,
        fieldCtx?.errorId,
        errorMessage ? errorId : undefined,
      ]
        .filter(Boolean)
        .join(" ") || undefined;

    const heightClass =
      size === "sm"
        ? "h-[var(--tone-control-h-sm)]"
        : size === "lg"
          ? "h-[var(--tone-control-h-lg)]"
          : "h-[var(--tone-control-h-md)]";
    const btnWidthClass = size === "sm" ? "w-8" : "w-9";
    const resolvedAlign = align ?? (layout === "split" ? "center" : "left");
    const alignClass =
      resolvedAlign === "right"
        ? "text-right"
        : resolvedAlign === "left"
          ? "text-left"
          : "text-center";
    const isInline = layout === "inline";
    const inlineBtnSize = size === "sm" ? "h-6 w-6" : size === "lg" ? "h-8 w-8" : "h-7 w-7";

    return (
      <div className={toneCn("min-w-0", className)}>
        <BaseNumberField.Root
          id={id}
          name={resolvedName}
          value={value}
          defaultValue={defaultValue}
          min={min}
          max={max}
          step={step}
          smallStep={smallStep}
          largeStep={largeStep}
          format={format}
          disabled={effectiveDisabled}
          readOnly={readOnly}
          required={effectiveRequired}
          allowWheelScrub={allowWheelScrub}
          onValueChange={(next, details) => {
            if (details.reason === "increment-press" || details.reason === "decrement-press") {
              triggerToneHaptic("selection");
            }
            onValueChange?.(next);
          }}
          className="flex min-w-0 flex-col gap-1.5"
        >
          {label &&
            (scrub && !effectiveDisabled && !readOnly ? (
              <BaseNumberField.ScrubArea className="inline-flex w-fit cursor-ew-resize items-center gap-1.5 select-none">
                <label
                  htmlFor={id}
                  style={{ fontFamily: "var(--tone-font-sans)" }}
                  className="cursor-ew-resize text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink)]"
                >
                  {label}
                  {effectiveRequired && (
                    <span aria-hidden="true" className="ml-0.5 text-[var(--tone-danger)]">
                      *
                    </span>
                  )}
                </label>
                <MoveHorizontal
                  size={12}
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                  aria-hidden="true"
                  className="text-[var(--tone-ink-faint)] opacity-70"
                />
                <BaseNumberField.ScrubAreaCursor className="tone-glass-floating pointer-events-none flex h-6 w-6 items-center justify-center rounded-full border text-[var(--tone-ink)]">
                  <MoveHorizontal size={13} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                </BaseNumberField.ScrubAreaCursor>
              </BaseNumberField.ScrubArea>
            ) : (
              <label
                htmlFor={id}
                style={{ fontFamily: "var(--tone-font-sans)" }}
                className="text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink)]"
              >
                {label}
                {effectiveRequired && (
                  <span aria-hidden="true" className="ml-0.5 text-[var(--tone-danger)]">
                    *
                  </span>
                )}
              </label>
            ))}
          {isInline ? (
            <BaseNumberField.Group
              className={toneCn(
                "inline-flex w-full min-w-0 items-center justify-between gap-2",
                effectiveDisabled && "cursor-not-allowed opacity-50",
              )}
            >
              <div className="flex min-w-0 items-baseline gap-0.5">
                {prefix && (
                  <span className="shrink-0 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-faint)] select-none">
                    {prefix}
                  </span>
                )}
                <BaseNumberField.Input
                  ref={forwardedRef}
                  placeholder={placeholder}
                  aria-label={ariaLabelProp}
                  aria-labelledby={ariaLabelledbyProp}
                  aria-describedby={describedBy}
                  aria-invalid={hasError ? true : ariaInvalidProp}
                  style={{ fontFamily: "var(--tone-font-sans)" }}
                  className={toneCn(
                    "tone-tabular tone-focus min-w-0 rounded-[var(--tone-radius-sm)] bg-transparent font-normal tracking-[-0.025em] text-[var(--tone-ink)] outline-none placeholder:text-[var(--tone-ink-faint)]",
                    size === "sm"
                      ? "w-10 text-[length:var(--tone-text-lg)]"
                      : size === "lg"
                        ? "w-16 text-[length:var(--tone-text-2xl)]"
                        : "w-12 text-[length:var(--tone-text-xl-plus)]",
                    alignClass,
                  )}
                />
                {suffix && (
                  <span className="shrink-0 text-[length:var(--tone-text-lg)] font-light text-[var(--tone-ink-secondary)] select-none">
                    {suffix}
                  </span>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <BaseNumberField.Decrement
                  aria-label={isZh ? "减少数值" : "Decrease value"}
                  className={toneCn(
                    "tone-pressable tone-press-icon tone-focus inline-flex shrink-0 cursor-pointer items-center justify-center rounded-[var(--tone-radius-md)] border border-[var(--tone-border-control)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink-secondary)] hover:border-[var(--tone-border-hover)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)] disabled:cursor-not-allowed disabled:opacity-40",
                    inlineBtnSize,
                  )}
                >
                  <Minus size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                </BaseNumberField.Decrement>
                <BaseNumberField.Increment
                  aria-label={isZh ? "增加数值" : "Increase value"}
                  className={toneCn(
                    "tone-pressable tone-press-icon tone-focus inline-flex shrink-0 cursor-pointer items-center justify-center rounded-[var(--tone-radius-md)] border border-[var(--tone-border-control)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink-secondary)] hover:border-[var(--tone-border-hover)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)] disabled:cursor-not-allowed disabled:opacity-40",
                    inlineBtnSize,
                  )}
                >
                  <Plus size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                </BaseNumberField.Increment>
              </div>
            </BaseNumberField.Group>
          ) : (
            <BaseNumberField.Group
              className={toneCn(
                "inline-flex w-full min-w-0 items-stretch overflow-hidden rounded-[var(--tone-radius-md)] border bg-[var(--tone-bg-surface)] transition-[border-color,box-shadow] duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)] focus-within:border-[var(--tone-accent)] focus-within:shadow-[var(--tone-shadow-focus)]",
                heightClass,
                hasError
                  ? "border-[var(--tone-danger)]"
                  : "border-[var(--tone-border-control)] hover:border-[var(--tone-border-hover)]",
                effectiveDisabled && "cursor-not-allowed opacity-50",
              )}
            >
              {layout === "split" && (
                <BaseNumberField.Decrement
                  aria-label={isZh ? "减少数值" : "Decrease value"}
                  className={toneCn(
                    "tone-pressable tone-press-icon tone-focus inline-flex shrink-0 cursor-pointer items-center justify-center border-r border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)] active:bg-[var(--tone-bg-active)] disabled:cursor-not-allowed disabled:opacity-40",
                    btnWidthClass,
                  )}
                >
                  <Minus size={13} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                </BaseNumberField.Decrement>
              )}
              <div className="flex min-w-0 flex-1 items-center gap-1 px-2.5">
                {prefix && (
                  <span className="shrink-0 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-faint)] select-none">
                    {prefix}
                  </span>
                )}
                <BaseNumberField.Input
                  ref={forwardedRef}
                  placeholder={placeholder}
                  aria-label={ariaLabelProp}
                  aria-labelledby={ariaLabelledbyProp}
                  aria-describedby={describedBy}
                  aria-invalid={hasError ? true : ariaInvalidProp}
                  style={{ fontFamily: "var(--tone-font-sans)" }}
                  className={toneCn(
                    "tone-tabular w-full min-w-0 bg-transparent text-[16px] font-medium text-[var(--tone-ink)] outline-none placeholder:text-[var(--tone-ink-faint)] sm:text-[length:var(--tone-text-caption)]",
                    alignClass,
                  )}
                />
                {suffix && (
                  <span className="shrink-0 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-faint)] select-none">
                    {suffix}
                  </span>
                )}
              </div>
              {layout === "stacked" ? (
                <div className="flex w-7 shrink-0 flex-col divide-y divide-[var(--tone-border)] border-l border-[var(--tone-border)] bg-[var(--tone-bg-subtle)]">
                  <BaseNumberField.Increment
                    aria-label={isZh ? "增加数值" : "Increase value"}
                    className="tone-pressable tone-press-icon tone-focus flex flex-1 cursor-pointer items-center justify-center text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)] active:bg-[var(--tone-bg-active)] disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <ChevronUp size={11} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                  </BaseNumberField.Increment>
                  <BaseNumberField.Decrement
                    aria-label={isZh ? "减少数值" : "Decrease value"}
                    className="tone-pressable tone-press-icon tone-focus flex flex-1 cursor-pointer items-center justify-center text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)] active:bg-[var(--tone-bg-active)] disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <ChevronDown size={11} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                  </BaseNumberField.Decrement>
                </div>
              ) : (
                <BaseNumberField.Increment
                  aria-label={isZh ? "增加数值" : "Increase value"}
                  className={toneCn(
                    "tone-pressable tone-press-icon tone-focus inline-flex shrink-0 cursor-pointer items-center justify-center border-l border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)] active:bg-[var(--tone-bg-active)] disabled:cursor-not-allowed disabled:opacity-40",
                    btnWidthClass,
                  )}
                >
                  <Plus size={13} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                </BaseNumberField.Increment>
              )}
            </BaseNumberField.Group>
          )}
        </BaseNumberField.Root>
        <ToneCollapse open={showInlineError} unmountOnExit>
          <p
            id={errorId}
            role="alert"
            className="flex items-center gap-1.5 pt-1.5 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-danger-ink)]"
          >
            <AlertCircle size={12} strokeWidth={1.5} absoluteStrokeWidth className="shrink-0" />
            <span>{errorMessage ?? lastErrorRef.current}</span>
          </p>
        </ToneCollapse>
      </div>
    );
  },
);

ToneNumberField.displayName = "ToneNumberField";

export const NumberField = ToneNumberField;
export type NumberFieldProps = ToneNumberFieldProps;
