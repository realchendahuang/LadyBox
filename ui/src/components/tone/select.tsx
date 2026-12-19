"use client";

import { Select as BaseSelect } from "@base-ui/react/select";
import { Check, ChevronDown } from "lucide-react";
import * as React from "react";
import { useNativeOverlayMask } from "../../stores/native-overlay";
import { useToneFieldContext, useToneFormError } from "./field";
import { ToneGlassSurfaceContext } from "./glass";
import { TONE_ICON_STROKE } from "./icon";
import { triggerToneHaptic, useToneBasePortal, useToneIsMobile, useToneLocale } from "./portal";
import { ToneSheet } from "./sheet";
import { type ToneLocale, toneCn, triggerToneSound } from "./utils";

export type ToneSelectSize = "sm" | "md" | "lg";

export interface ToneSelectOption {
  value: string;
  label: string;
  description?: string;
  disabled?: boolean;
  group?: string;
}

export interface ToneSelectProps {
  value?: string;
  defaultValue?: string;
  onValueChange?: (val: string) => void;
  options: ReadonlyArray<ToneSelectOption>;
  displayLabel?: React.ReactNode;
  placeholder?: string;
  disabled?: boolean;
  size?: ToneSelectSize;
  ariaLabel?: string;
  "aria-label"?: string;
  mobileSheet?: boolean;
  mobileTitle?: string;
  forceMobileSheet?: boolean;
  id?: string;
  name?: string;
  required?: boolean;
  error?: string | boolean | null;
  locale?: ToneLocale;
  "aria-invalid"?: React.AriaAttributes["aria-invalid"];
  "aria-describedby"?: string;
  "aria-labelledby"?: string;
  surface?: "glass" | "solid";
  disableNativeOverlayMask?: boolean;
  haptic?: boolean;
  sound?: boolean;
  className?: string;
  triggerClassName?: string;
  popupClassName?: string;
}

const TRIGGER_SIZE_CLASSES: Record<ToneSelectSize, string> = {
  sm: "h-control-sm min-h-control-sm px-2.5 text-[16px] sm:text-[length:var(--tone-text-sm)]",
  md: "h-control-md min-h-control-md px-3 text-[16px] sm:text-[length:var(--tone-text-caption)]",
  lg: "h-control-lg min-h-control-lg px-3.5 text-[16px] sm:text-[length:var(--tone-text-base)]",
};

interface OptionGroupBucket {
  group: string | null;
  items: ToneSelectOption[];
}

function groupSelectOptions(options: ReadonlyArray<ToneSelectOption>): OptionGroupBucket[] {
  const buckets: OptionGroupBucket[] = [];
  for (const option of options) {
    const groupKey = option.group ?? null;
    const prev = buckets.at(-1);
    if (prev && prev.group === groupKey) {
      prev.items.push(option);
    } else {
      buckets.push({ group: groupKey, items: [option] });
    }
  }
  return buckets;
}

export const ToneSelect = React.forwardRef<HTMLButtonElement, ToneSelectProps>(function ToneSelect(
  {
    value: controlledValue,
    defaultValue = "",
    onValueChange,
    options,
    displayLabel,
    placeholder,
    disabled: disabledProp,
    size = "md",
    ariaLabel,
    "aria-label": ariaLabelKebab,
    mobileSheet = true,
    mobileTitle,
    forceMobileSheet = false,
    id: idProp,
    name: nameProp,
    required: requiredProp,
    error,
    locale: localeProp,
    "aria-invalid": ariaInvalidProp,
    "aria-describedby": ariaDescribedbyProp,
    "aria-labelledby": ariaLabelledbyProp,
    surface = "glass",
    disableNativeOverlayMask = false,
    haptic = true,
    sound = true,
    className = "",
    triggerClassName = "",
    popupClassName = "",
  },
  forwardedRef,
) {
  const locale = useToneLocale(localeProp);
  const isZh = locale === "zh";
  const isMobile = useToneIsMobile();
  const useSheet = forceMobileSheet || (mobileSheet && isMobile);
  const insideGlass = React.useContext(ToneGlassSurfaceContext);
  const isSolid = surface === "solid" || insideGlass;

  const fieldCtx = useToneFieldContext();
  const resolvedName = nameProp ?? fieldCtx?.name;
  const formError = useToneFormError(resolvedName);
  const autoId = React.useId();
  const selectId = idProp ?? fieldCtx?.controlId ?? autoId;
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
    (resolvedLabelledBy || fieldCtx?.hasLabel ? undefined : isZh ? "选择选项" : "Select option");
  const resolvedPlaceholder = placeholder ?? (isZh ? "请选择" : "Select…");

  const isControlled = controlledValue !== undefined;
  const [uncontrolledValue, setUncontrolledValue] = React.useState(defaultValue);
  const currentValue = isControlled ? controlledValue : uncontrolledValue;
  const [open, setOpen] = React.useState(false);

  useNativeOverlayMask(open && !useSheet && !disableNativeOverlayMask);
  const portal = useToneBasePortal();

  const selectedOption = options.find((opt) => opt.value === currentValue);
  const grouped = React.useMemo(() => groupSelectOptions(options), [options]);

  const commitValue = React.useCallback(
    (nextVal: string) => {
      if (effectiveDisabled) return;
      if (nextVal !== currentValue) {
        if (haptic) triggerToneHaptic("selection");
        if (sound) triggerToneSound("tick");
      }
      if (!isControlled) setUncontrolledValue(nextVal);
      onValueChange?.(nextVal);
    },
    [currentValue, effectiveDisabled, haptic, isControlled, onValueChange, sound],
  );

  const triggerClass = toneCn(
    "tone-focus tone-select-trigger group/select inline-flex w-full min-w-0 items-center justify-between gap-2 rounded-[var(--tone-radius-md)] border bg-[var(--tone-bg-input)] leading-[1.35] font-normal text-[var(--tone-ink)] shadow-[var(--tone-input-trough)] transition-[border-color,background-color,color,box-shadow] duration-[var(--tone-dur-micro)] select-none",
    TRIGGER_SIZE_CLASSES[size],
    hasError
      ? "border-[var(--tone-danger-border)] focus-visible:border-[var(--tone-danger)]"
      : "border-[var(--tone-border-control-soft)] hover:enabled:border-[var(--tone-border-control)] data-[popup-open]:border-[var(--tone-control-accent)] data-[popup-open]:shadow-[var(--tone-shadow-input-focus)]",
    effectiveDisabled ? "cursor-not-allowed opacity-50" : "cursor-[var(--control-cursor,pointer)]",
    className,
    triggerClassName,
  );

  const renderedValue =
    displayLabel !== undefined
      ? displayLabel
      : selectedOption
        ? selectedOption.label
        : resolvedPlaceholder;
  const hasDisplayValue = displayLabel !== undefined || Boolean(selectedOption);

  if (useSheet) {
    return (
      <>
        <button
          ref={forwardedRef}
          id={selectId}
          type="button"
          role="combobox"
          data-slot="select-trigger"
          data-popup-open={open ? "" : undefined}
          disabled={effectiveDisabled}
          aria-expanded={open}
          aria-haspopup="listbox"
          aria-label={resolvedAriaLabel}
          aria-labelledby={resolvedLabelledBy}
          aria-describedby={describedBy}
          aria-invalid={hasError || undefined}
          aria-required={effectiveRequired || undefined}
          onClick={() => setOpen(true)}
          style={{ fontFamily: "var(--tone-font-sans)" }}
          className={triggerClass}
        >
          <span
            className={toneCn(
              "min-w-0 truncate text-left",
              !hasDisplayValue && "text-[var(--tone-ink-faint)]",
            )}
          >
            {renderedValue}
          </span>
          <ChevronDown
            size={14}
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
            aria-hidden="true"
            className={toneCn(
              "shrink-0 text-[var(--tone-ink-muted)] transition-transform duration-[var(--tone-dur-control)] motion-reduce:transition-none",
              open && "rotate-180",
            )}
          />
        </button>
        {resolvedName && <input type="hidden" name={resolvedName} value={currentValue} />}
        <ToneSheet
          side="bottom"
          open={open}
          onClose={() => setOpen(false)}
          title={mobileTitle ?? explicitAriaLabel ?? resolvedPlaceholder}
          disableNativeOverlayMask={disableNativeOverlayMask}
          locale={locale}
        >
          <div role="listbox" aria-label={resolvedAriaLabel} className="grid gap-1 py-1">
            {grouped.map((bucket) => (
              <React.Fragment
                key={bucket.group ?? `ungrouped-${bucket.items[0]?.value ?? "empty"}`}
              >
                {bucket.group && (
                  <div className="px-3 pt-2 pb-1 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
                    {bucket.group}
                  </div>
                )}
                {bucket.items.map((opt) => {
                  const isSelected = opt.value === currentValue;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      disabled={opt.disabled}
                      onClick={() => {
                        commitValue(opt.value);
                        setOpen(false);
                      }}
                      className={toneCn(
                        "tone-focus tone-touch-target flex w-full items-center justify-between gap-2 rounded-[var(--tone-radius-md)] px-3 py-2 text-left text-[length:var(--tone-text-base)] transition-colors duration-[var(--tone-dur-instant)]",
                        isSelected
                          ? "bg-[var(--tone-bg-selected)] font-medium text-[var(--tone-ink)]"
                          : "text-[var(--tone-ink)] hover:bg-[var(--tone-bg-hover)]",
                        opt.disabled &&
                          "cursor-not-allowed text-[var(--tone-ink-disabled)] opacity-50",
                      )}
                    >
                      <span className="min-w-0">
                        <span className="block truncate">{opt.label}</span>
                        {opt.description && (
                          <span className="block truncate text-[length:var(--tone-text-sm)] font-normal text-[var(--tone-ink-muted)]">
                            {opt.description}
                          </span>
                        )}
                      </span>
                      {isSelected && (
                        <Check
                          size={15}
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                          className="shrink-0 text-[var(--tone-accent)]"
                          aria-hidden="true"
                        />
                      )}
                    </button>
                  );
                })}
              </React.Fragment>
            ))}
          </div>
        </ToneSheet>
      </>
    );
  }

  return (
    <>
      <span ref={portal.probeRef} style={{ display: "none" }} aria-hidden="true" />
      <BaseSelect.Root<string>
        id={selectId}
        name={resolvedName}
        required={effectiveRequired}
        disabled={effectiveDisabled}
        value={currentValue}
        open={open}
        onOpenChange={(nextOpen) => setOpen(nextOpen)}
        onValueChange={(nextVal) => {
          if (typeof nextVal === "string") {
            commitValue(nextVal);
          }
        }}
        modal={false}
      >
        <BaseSelect.Trigger
          ref={forwardedRef}
          data-slot="select-trigger"
          aria-label={resolvedAriaLabel}
          aria-labelledby={resolvedLabelledBy}
          aria-describedby={describedBy}
          aria-invalid={hasError || undefined}
          style={{ fontFamily: "var(--tone-font-sans)" }}
          className={triggerClass}
        >
          <BaseSelect.Value
            className={toneCn(
              "min-w-0 truncate text-left",
              !hasDisplayValue && "text-[var(--tone-ink-faint)]",
            )}
          >
            {renderedValue}
          </BaseSelect.Value>
          <BaseSelect.Icon className="inline-flex shrink-0 text-[var(--tone-ink-muted)] transition-transform duration-[var(--tone-dur-control)] group-data-[popup-open]/select:rotate-180 motion-reduce:transition-none">
            <ChevronDown
              size={14}
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
              aria-hidden="true"
            />
          </BaseSelect.Icon>
        </BaseSelect.Trigger>
        <BaseSelect.Portal container={portal.container}>
          <div
            data-tone-portal-layer="true"
            {...portal.attrs}
            className={portal.className || undefined}
            style={{
              display: "contents",
              ...(portal.inlineVars as React.CSSProperties),
            }}
          >
            <BaseSelect.Positioner
              side="bottom"
              align="start"
              sideOffset={4}
              alignItemWithTrigger={false}
              collisionPadding={8}
              style={{ zIndex: "var(--tone-z-popover, 60)" }}
            >
              <BaseSelect.Popup
                data-slot="select-content"
                data-tone-surface={isSolid ? "solid" : undefined}
                data-tone-glass-surface={!isSolid ? "true" : undefined}
                data-tone-glass-tier={!isSolid ? "floating" : undefined}
                style={{
                  fontFamily: "var(--tone-font-sans)",
                  minWidth: "var(--anchor-width)",
                }}
                className={toneCn(
                  "tone-popup-motion tone-focus tone-scrollbar max-h-[min(15rem,40vh)] overflow-y-auto overscroll-contain rounded-[var(--tone-radius-xl)] border p-1.5 text-[var(--tone-ink)] outline-none",
                  isSolid
                    ? "border-[var(--tone-border)] bg-[var(--tone-bg-elevated)] shadow-[var(--tone-shadow-popover)]"
                    : "tone-glass-floating",
                  popupClassName,
                )}
              >
                <div className="relative z-10 grid gap-0.5">
                  <ToneGlassSurfaceContext.Provider value={!isSolid}>
                    <BaseSelect.List>
                      {grouped.map((bucket) => {
                        const renderItems = bucket.items.map((opt) => (
                          <BaseSelect.Item
                            key={opt.value}
                            value={opt.value}
                            disabled={opt.disabled}
                            data-slot="select-item"
                            className="tone-focus flex min-h-[30px] cursor-[var(--control-cursor,pointer)] items-center justify-between gap-2 rounded-[var(--tone-radius-md)] px-2.5 py-1 text-left text-[length:var(--tone-text-caption)] leading-[1.4] font-normal text-[var(--tone-ink)] transition-colors duration-[var(--tone-dur-instant)] select-none data-[disabled]:cursor-not-allowed data-[disabled]:text-[var(--tone-ink-disabled)] data-[disabled]:opacity-50 data-[highlighted]:bg-[var(--tone-bg-hover)] data-[selected]:font-medium"
                          >
                            <span className="min-w-0">
                              <BaseSelect.ItemText className="block truncate">
                                {opt.label}
                              </BaseSelect.ItemText>
                              {opt.description && (
                                <span className="block truncate text-[length:var(--tone-text-xs)] font-normal text-[var(--tone-ink-muted)]">
                                  {opt.description}
                                </span>
                              )}
                            </span>
                            <BaseSelect.ItemIndicator className="inline-flex shrink-0 text-[var(--tone-accent)]">
                              <Check
                                size={13}
                                strokeWidth={TONE_ICON_STROKE}
                                absoluteStrokeWidth
                                aria-hidden="true"
                              />
                            </BaseSelect.ItemIndicator>
                          </BaseSelect.Item>
                        ));
                        if (!bucket.group) {
                          return (
                            <React.Fragment key={`ungrouped-${bucket.items[0]?.value ?? "empty"}`}>
                              {renderItems}
                            </React.Fragment>
                          );
                        }
                        return (
                          <BaseSelect.Group key={bucket.group}>
                            <BaseSelect.GroupLabel className="px-2.5 pt-1.5 pb-0.5 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
                              {bucket.group}
                            </BaseSelect.GroupLabel>
                            {renderItems}
                          </BaseSelect.Group>
                        );
                      })}
                    </BaseSelect.List>
                  </ToneGlassSurfaceContext.Provider>
                </div>
              </BaseSelect.Popup>
            </BaseSelect.Positioner>
          </div>
        </BaseSelect.Portal>
      </BaseSelect.Root>
    </>
  );
});

ToneSelect.displayName = "ToneSelect";

export const Select = ToneSelect;
export type SelectProps = ToneSelectProps;
export type SelectOption = ToneSelectOption;
