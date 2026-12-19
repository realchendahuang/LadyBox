"use client";

import { Radio as BaseRadio } from "@base-ui/react/radio";
import { RadioGroup as BaseRadioGroup } from "@base-ui/react/radio-group";
import { motion } from "motion/react";
import * as React from "react";
import { resolveToneTransition, TONE_SPRING_SNAPPY } from "../../motion";
import { useToneFieldContext, useToneFormError } from "./field";
import { triggerToneHaptic, useToneLocale, useToneMotionMode } from "./portal";
import { type ToneLocale, toneCn, triggerToneSound } from "./utils";

export type ToneRadioGroupVariant = "list" | "cards";

export interface ToneRadioOption<T extends string = string> {
  value: T;
  label: React.ReactNode;
  description?: React.ReactNode;
  disabled?: boolean;
  trailing?: React.ReactNode;
}

export interface ToneRadioGroupProps<T extends string = string> {
  value?: T;
  defaultValue?: T;
  onValueChange?: (val: T) => void;
  options: ReadonlyArray<ToneRadioOption<T>>;
  variant?: ToneRadioGroupVariant;
  orientation?: "vertical" | "horizontal";
  ariaLabel?: string;
  "aria-label"?: string;
  locale?: ToneLocale;
  haptic?: boolean;
  sound?: boolean;
  id?: string;
  name?: string;
  disabled?: boolean;
  required?: boolean;
  error?: string | boolean | null;
  "aria-invalid"?: React.AriaAttributes["aria-invalid"];
  "aria-describedby"?: string;
  "aria-labelledby"?: string;
  className?: string;
}

function ToneRadioGroupInner<T extends string = string>(
  {
    value: controlledValue,
    defaultValue,
    onValueChange,
    options,
    variant = "list",
    orientation = "vertical",
    ariaLabel,
    "aria-label": ariaLabelKebab,
    locale: localeProp,
    haptic = true,
    sound = true,
    id: idProp,
    name: nameProp,
    disabled: disabledProp,
    required: requiredProp,
    error,
    "aria-invalid": ariaInvalidProp,
    "aria-describedby": ariaDescribedbyProp,
    "aria-labelledby": ariaLabelledbyProp,
    className = "",
  }: ToneRadioGroupProps<T>,
  forwardedRef: React.ForwardedRef<HTMLDivElement>,
) {
  const isZh = useToneLocale(localeProp) === "zh";
  const motionMode = useToneMotionMode();
  const reduced = motionMode !== "normal";
  const dotTransition = resolveToneTransition(TONE_SPRING_SNAPPY, motionMode);

  const fieldCtx = useToneFieldContext();
  const resolvedName = nameProp ?? fieldCtx?.name;
  const formError = useToneFormError(resolvedName);
  const autoId = React.useId();
  const groupId = idProp ?? fieldCtx?.controlId ?? autoId;
  const effectiveDisabled = Boolean(disabledProp ?? fieldCtx?.disabled);
  const effectiveRequired = Boolean(requiredProp ?? fieldCtx?.required);
  const isAriaInvalid = ariaInvalidProp === true || ariaInvalidProp === "true";
  const inheritedError = fieldCtx ? null : formError;
  const hasError =
    Boolean(error) || isAriaInvalid || Boolean(fieldCtx?.invalid) || Boolean(inheritedError);
  const describedBy =
    [ariaDescribedbyProp, fieldCtx?.descriptionId, fieldCtx?.errorId].filter(Boolean).join(" ") ||
    undefined;

  const explicitAriaLabel = ariaLabelKebab ?? ariaLabel;
  const resolvedLabelledBy =
    ariaLabelledbyProp ?? (!explicitAriaLabel ? fieldCtx?.labelId : undefined);
  const resolvedAriaLabel =
    explicitAriaLabel ??
    (resolvedLabelledBy || fieldCtx?.hasLabel ? undefined : isZh ? "单选组" : "Radio group");

  const isControlled = controlledValue !== undefined;
  const [uncontrolledValue, setUncontrolledValue] = React.useState<T | undefined>(defaultValue);
  const currentValue = isControlled ? controlledValue : uncontrolledValue;

  const handleValueChange = React.useCallback(
    (nextVal: unknown) => {
      if (effectiveDisabled || typeof nextVal !== "string") return;
      const typed = nextVal as T;
      if (typed !== currentValue) {
        if (haptic) triggerToneHaptic("selection");
        if (sound) triggerToneSound("tick");
      }
      if (!isControlled) setUncontrolledValue(typed);
      onValueChange?.(typed);
    },
    [currentValue, effectiveDisabled, haptic, isControlled, onValueChange, sound],
  );

  return (
    <BaseRadioGroup<T>
      ref={forwardedRef}
      id={groupId}
      name={resolvedName}
      value={currentValue}
      onValueChange={handleValueChange}
      disabled={effectiveDisabled}
      required={effectiveRequired}
      data-slot="radio-group"
      data-variant={variant}
      data-orientation={orientation}
      aria-label={resolvedAriaLabel}
      aria-labelledby={resolvedLabelledBy}
      aria-describedby={describedBy}
      aria-invalid={hasError || undefined}
      style={{ fontFamily: "var(--tone-font-sans)" }}
      className={toneCn(
        orientation === "horizontal" ? "flex flex-wrap gap-3" : "flex flex-col gap-2",
        className,
      )}
    >
      {options.map((opt) => {
        const optionId = `${groupId}-${opt.value}`;
        const itemDisabled = effectiveDisabled || Boolean(opt.disabled);
        const isSelected = currentValue === opt.value;

        return (
          <label
            key={opt.value}
            htmlFor={optionId}
            data-slot="radio-item"
            data-state={isSelected ? "checked" : "unchecked"}
            className={toneCn(
              "inline-flex items-start gap-2.5 transition-[background-color,border-color] duration-[var(--tone-dur-micro)] select-none",
              variant === "cards" && "rounded-[var(--tone-radius-lg)] border px-3.5 py-2.5",
              variant === "cards" &&
                (isSelected
                  ? "border-[var(--tone-border-control)] bg-[var(--tone-bg-surface)]"
                  : "border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] hover:border-[var(--tone-border-strong)]"),
              variant === "cards" &&
                hasError &&
                !isSelected &&
                "border-[var(--tone-danger-border)]",
              itemDisabled
                ? "cursor-not-allowed opacity-55"
                : "cursor-[var(--control-cursor,pointer)]",
            )}
          >
            <span className="mt-[2px] inline-flex shrink-0">
              <BaseRadio.Root
                id={optionId}
                value={opt.value}
                disabled={itemDisabled}
                className={toneCn(
                  "tone-focus tone-touch-target inline-flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full border transition-[border-color,background-color,box-shadow] duration-[var(--tone-dur-micro)] outline-none",
                  isSelected
                    ? hasError
                      ? "border-[var(--tone-danger-solid)] bg-[var(--tone-danger-solid)]"
                      : "border-[var(--tone-accent)] bg-[var(--tone-accent)]"
                    : hasError
                      ? "border-[var(--tone-danger)] bg-[var(--tone-bg-input)]"
                      : "border-[var(--tone-border-control)] bg-[var(--tone-bg-input)] shadow-[var(--tone-input-trough)] hover:border-[var(--tone-border-hover)]",
                )}
              >
                <BaseRadio.Indicator className="inline-flex items-center justify-center">
                  <motion.span
                    initial={reduced ? false : { scale: 0.4, opacity: 0 }}
                    animate={{ scale: 1, opacity: 1 }}
                    transition={dotTransition}
                    className="block h-[7px] w-[7px] rounded-full bg-[var(--tone-ink-on-accent)]"
                  />
                </BaseRadio.Indicator>
              </BaseRadio.Root>
            </span>
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span
                className={toneCn(
                  "text-[length:var(--tone-text-caption)] leading-snug text-[var(--tone-ink)]",
                  opt.description ? "font-medium" : "font-normal",
                )}
              >
                {opt.label}
              </span>
              {opt.description && (
                <span className="text-[length:var(--tone-text-sm)] leading-snug text-[var(--tone-ink-muted)]">
                  {opt.description}
                </span>
              )}
            </span>
            {opt.trailing && <span className="shrink-0 self-center">{opt.trailing}</span>}
          </label>
        );
      })}
    </BaseRadioGroup>
  );
}

export const ToneRadioGroup = React.forwardRef(ToneRadioGroupInner) as <T extends string = string>(
  props: ToneRadioGroupProps<T> & { ref?: React.Ref<HTMLDivElement> },
) => React.ReactElement;

export const RadioGroup = ToneRadioGroup;
export type RadioOption<T extends string = string> = ToneRadioOption<T>;
export type RadioGroupProps<T extends string = string> = ToneRadioGroupProps<T>;
