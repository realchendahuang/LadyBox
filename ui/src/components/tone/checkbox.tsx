"use client";

import { Checkbox as BaseCheckbox } from "@base-ui/react/checkbox";
import { motion } from "motion/react";
import * as React from "react";
import { resolveToneTransition, TONE_SPRING_SNAPPY } from "../../motion";
import { useToneFieldContext, useToneFormError } from "./field";
import { TONE_ICON_STROKE } from "./icon";
import { triggerToneHaptic, useToneLocale, useToneMotionMode } from "./portal";
import { type ToneLocale, toneCn, triggerToneSound } from "./utils";

export type ToneCheckboxSize = "sm" | "md" | "lg";

const BOX_SIZE_CLASSES: Record<ToneCheckboxSize, string> = {
  sm: "h-4 w-4 rounded-[5px]",
  md: "h-[18px] w-[18px] rounded-[6px]",
  lg: "h-5 w-5 rounded-[6px]",
};

const ICON_SIZES: Record<ToneCheckboxSize, number> = {
  sm: 11,
  md: 12,
  lg: 14,
};

export interface ToneCheckboxIndicatorProps {
  checked?: boolean | "indeterminate";
  size?: ToneCheckboxSize;
  invalid?: boolean;
  className?: string;
}

export function ToneCheckboxIndicator({
  checked = false,
  size = "md",
  invalid = false,
  className = "",
}: ToneCheckboxIndicatorProps) {
  const motionMode = useToneMotionMode();
  const reduced = motionMode !== "normal";
  const isActive = checked === true || checked === "indeterminate";
  const iconSize = ICON_SIZES[size];
  const transition = resolveToneTransition(TONE_SPRING_SNAPPY, motionMode);

  return (
    <span
      data-slot="checkbox-indicator"
      data-state={checked === "indeterminate" ? "indeterminate" : checked ? "checked" : "unchecked"}
      className={toneCn(
        "inline-flex shrink-0 items-center justify-center border transition-[background-color,border-color,color,box-shadow] duration-[var(--tone-dur-micro)]",
        BOX_SIZE_CLASSES[size],
        isActive
          ? invalid
            ? "border-[var(--tone-danger-solid)] bg-[var(--tone-danger-solid)] text-[var(--tone-ink-on-danger)]"
            : "border-[var(--tone-accent)] bg-[var(--tone-accent)] text-[var(--tone-ink-on-accent)]"
          : invalid
            ? "border-[var(--tone-danger)] bg-[var(--tone-bg-input)] text-transparent"
            : "border-[var(--tone-border-control)] bg-[var(--tone-bg-input)] text-transparent shadow-[var(--tone-input-trough)] hover:border-[var(--tone-border-hover)]",
        className,
      )}
    >
      {checked === "indeterminate" ? (
        <svg width={iconSize} height={iconSize} viewBox="0 0 12 12" fill="none" aria-hidden="true">
          <motion.path
            d="M2.5 6H9.5"
            stroke="currentColor"
            strokeWidth={TONE_ICON_STROKE}
            strokeLinecap="round"
            initial={reduced ? false : { pathLength: 0 }}
            animate={{ pathLength: 1 }}
            transition={transition}
          />
        </svg>
      ) : checked ? (
        <svg width={iconSize} height={iconSize} viewBox="0 0 12 12" fill="none" aria-hidden="true">
          <motion.path
            d="M2.25 6.3L4.8 8.85L9.75 3.4"
            stroke="currentColor"
            strokeWidth={TONE_ICON_STROKE}
            strokeLinecap="round"
            strokeLinejoin="round"
            initial={reduced ? false : { pathLength: 0 }}
            animate={{ pathLength: 1 }}
            transition={transition}
          />
        </svg>
      ) : null}
    </span>
  );
}

export interface ToneCheckboxProps {
  checked?: boolean | "indeterminate";
  defaultChecked?: boolean | "indeterminate";
  onCheckedChange?: (checked: boolean) => void;
  label?: React.ReactNode;
  description?: React.ReactNode;
  size?: ToneCheckboxSize;
  disabled?: boolean;
  haptic?: boolean;
  sound?: boolean;
  ariaLabel?: string;
  "aria-label"?: string;
  id?: string;
  name?: string;
  value?: string;
  required?: boolean;
  locale?: ToneLocale;
  "aria-invalid"?: React.AriaAttributes["aria-invalid"];
  "aria-describedby"?: string;
  "aria-labelledby"?: string;
  className?: string;
}

export const ToneCheckbox = React.forwardRef<HTMLElement, ToneCheckboxProps>(function ToneCheckbox(
  {
    checked: controlledChecked,
    defaultChecked = false,
    onCheckedChange,
    label,
    description,
    size = "md",
    disabled: disabledProp,
    haptic = true,
    sound = true,
    ariaLabel,
    "aria-label": ariaLabelKebab,
    id: idProp,
    name: nameProp,
    value,
    required: requiredProp,
    locale: localeProp,
    "aria-invalid": ariaInvalidProp,
    "aria-describedby": ariaDescribedbyProp,
    "aria-labelledby": ariaLabelledbyProp,
    className = "",
  },
  forwardedRef,
) {
  const isZh = useToneLocale(localeProp) === "zh";
  const fieldCtx = useToneFieldContext();
  const explicitAriaLabel = ariaLabelKebab ?? ariaLabel;
  const resolvedLabelledBy =
    ariaLabelledbyProp ?? (!label && !explicitAriaLabel ? fieldCtx?.labelId : undefined);
  const resolvedAriaLabel =
    explicitAriaLabel ??
    (typeof label === "string"
      ? label
      : resolvedLabelledBy || fieldCtx?.hasLabel
        ? undefined
        : isZh
          ? "复选框"
          : "Checkbox");
  const resolvedName = nameProp ?? fieldCtx?.name;
  const formError = useToneFormError(resolvedName);
  const autoId = React.useId();
  const checkboxId = idProp ?? fieldCtx?.controlId ?? autoId;
  const effectiveDisabled = Boolean(disabledProp ?? fieldCtx?.disabled);
  const effectiveRequired = Boolean(requiredProp ?? fieldCtx?.required);
  const isAriaInvalid = ariaInvalidProp === true || ariaInvalidProp === "true";
  const hasError = isAriaInvalid || Boolean(fieldCtx?.invalid) || Boolean(!fieldCtx && formError);
  const describedBy =
    [ariaDescribedbyProp, fieldCtx?.descriptionId, fieldCtx?.errorId].filter(Boolean).join(" ") ||
    undefined;

  const isControlled = controlledChecked !== undefined;
  const [uncontrolledState, setUncontrolledState] = React.useState<boolean | "indeterminate">(
    defaultChecked,
  );
  const state = isControlled ? controlledChecked : uncontrolledState;
  const isIndeterminate = state === "indeterminate";
  const isChecked = state === true;

  const handleChange = React.useCallback(
    (next: boolean) => {
      if (effectiveDisabled) return;
      if (haptic) triggerToneHaptic("selection");
      if (sound) triggerToneSound(next ? "toggle-on" : "toggle-off");
      if (!isControlled) setUncontrolledState(next);
      onCheckedChange?.(next);
    },
    [effectiveDisabled, haptic, isControlled, onCheckedChange, sound],
  );

  const control = (
    <BaseCheckbox.Root
      ref={forwardedRef}
      id={checkboxId}
      name={resolvedName}
      value={value}
      required={effectiveRequired}
      disabled={effectiveDisabled}
      checked={isChecked}
      indeterminate={isIndeterminate}
      onCheckedChange={handleChange}
      data-slot="checkbox"
      data-state={isIndeterminate ? "indeterminate" : isChecked ? "checked" : "unchecked"}
      aria-label={resolvedAriaLabel}
      aria-labelledby={resolvedLabelledBy}
      aria-describedby={describedBy}
      aria-invalid={hasError || undefined}
      className={toneCn(
        "tone-focus tone-touch-target inline-flex shrink-0 items-center justify-center rounded-[6px] outline-none select-none",
        effectiveDisabled
          ? label
            ? "cursor-not-allowed"
            : "cursor-not-allowed opacity-55"
          : "cursor-[var(--control-cursor,pointer)]",
        !label && className,
      )}
    >
      <ToneCheckboxIndicator checked={state} size={size} invalid={hasError} />
    </BaseCheckbox.Root>
  );

  if (!label) return control;

  return (
    <label
      htmlFor={checkboxId}
      data-multiline={description ? "true" : undefined}
      className={toneCn(
        "tone-control-row inline-flex items-start gap-2.5 select-none",
        effectiveDisabled
          ? "cursor-not-allowed opacity-55"
          : "cursor-[var(--control-cursor,pointer)]",
        className,
      )}
    >
      <span className="tone-control-row-leading mt-[2px] inline-flex shrink-0">{control}</span>
      <span className="tone-control-row-body flex min-w-0 flex-col gap-0.5">
        <span
          className={toneCn(
            "text-[length:var(--tone-text-caption)] leading-snug text-[var(--tone-ink)]",
            description ? "font-medium" : "font-normal",
          )}
        >
          {label}
        </span>
        {description && (
          <span className="text-[length:var(--tone-text-sm)] leading-snug text-[var(--tone-ink-muted)]">
            {description}
          </span>
        )}
      </span>
    </label>
  );
});

ToneCheckbox.displayName = "ToneCheckbox";

export const Checkbox = ToneCheckbox;
export const CheckboxIndicator = ToneCheckboxIndicator;
export type CheckboxProps = ToneCheckboxProps;
export type CheckboxIndicatorProps = ToneCheckboxIndicatorProps;
