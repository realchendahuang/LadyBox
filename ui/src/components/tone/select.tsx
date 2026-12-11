"use client";

import { Select as BaseSelect } from "@base-ui/react/select";
import { AlertCircle, Check, ChevronDown } from "lucide-react";
import * as React from "react";
import { useNativeOverlayMask } from "../../stores/native-overlay";
import { useToneFieldContext, useToneFormError } from "./field";
import { ToneGlassSurfaceContext, useToneGlassContext } from "./glass";
import { mergeRefs, useToneBasePortal, useToneIsMobile, useToneLocale } from "./portal";
import { ToneCollapse } from "./presence";
import { ToneSheet } from "./sheet";
import { toneCn } from "./utils";

export interface ToneSelectOption {
  value: string;
  label: string;
  group?: string;
  icon?: React.ReactNode;
  description?: string;
  disabled?: boolean;
}

export interface ToneSelectProps {
  value?: string;
  defaultValue?: string;
  onValueChange?: (val: string) => void;
  options: ReadonlyArray<ToneSelectOption>;
  placeholder?: string;
  disabled?: boolean;
  size?: "sm" | "md" | "lg";
  surface?: "default" | "subtle" | "ghost";
  ariaLabel?: string;
  "aria-label"?: string;
  mobileSheet?: boolean;
  mobileTitle?: string;
  forceMobileSheet?: boolean;
  disableNativeOverlayMask?: boolean;
  id?: string;
  name?: string;
  required?: boolean;
  error?: string | boolean | null;
  locale?: "zh" | "en";
  "aria-invalid"?: React.AriaAttributes["aria-invalid"];
  "aria-describedby"?: string;
  "aria-labelledby"?: string;
  "aria-required"?: React.AriaAttributes["aria-required"];
  className?: string;
}

export const ToneSelect = React.forwardRef<HTMLButtonElement, ToneSelectProps>(function ToneSelect(
  {
    value: controlledValue,
    defaultValue = "",
    onValueChange,
    options,
    placeholder,
    disabled: disabledProp,
    size = "md",
    surface = "default",
    ariaLabel,
    "aria-label": ariaLabelKebab,
    mobileSheet = true,
    mobileTitle,
    forceMobileSheet = false,
    disableNativeOverlayMask = false,
    id: idProp,
    name,
    required: requiredProp,
    error,
    locale: localeProp,
    "aria-invalid": ariaInvalidProp,
    "aria-describedby": ariaDescribedbyProp,
    "aria-labelledby": ariaLabelledbyProp,
    "aria-required": ariaRequiredProp,
    className = "",
  },
  forwardedRef,
) {
  const locale = useToneLocale(localeProp);
  const isZh = locale === "zh";
  const fieldCtx = useToneFieldContext();
  const resolvedName = name ?? fieldCtx?.name;
  const formError = useToneFormError(resolvedName);
  const effectiveId = idProp ?? fieldCtx?.controlId;
  const effectiveDisabled = Boolean(disabledProp ?? fieldCtx?.disabled);
  const effectiveRequired = Boolean(requiredProp ?? fieldCtx?.required);
  const inheritedError = fieldCtx ? null : formError;
  const resolvedPlaceholder = placeholder ?? (isZh ? "请选择..." : "Select...");
  const explicitAriaLabel = ariaLabelKebab ?? ariaLabel;
  const resolvedLabelledBy =
    ariaLabelledbyProp ?? (!explicitAriaLabel ? fieldCtx?.labelId : undefined);
  const resolvedAriaLabel =
    explicitAriaLabel ??
    (resolvedLabelledBy || fieldCtx?.hasLabel ? undefined : isZh ? "选择选项" : "Select option");

  const [uncontrolledValue, setUncontrolledValue] = React.useState(defaultValue);
  const isControlled = controlledValue !== undefined;
  const value = isControlled ? controlledValue : uncontrolledValue;
  const handleSelectValue = React.useCallback(
    (next: string) => {
      if (!isControlled) setUncontrolledValue(next);
      onValueChange?.(next);
    },
    [isControlled, onValueChange],
  );

  const [open, setOpen] = React.useState(false);
  const triggerRef = React.useRef<HTMLButtonElement | null>(null);
  const listboxId = React.useId();
  const errorId = React.useId();
  const isMobile = useToneIsMobile();
  const useSheet = forceMobileSheet || (isMobile && mobileSheet);
  const portal = useToneBasePortal(triggerRef);

  useNativeOverlayMask(open && !useSheet && !disableNativeOverlayMask);

  const isAriaInvalid = ariaInvalidProp === true || ariaInvalidProp === "true";
  const hasError =
    Boolean(error) || isAriaInvalid || Boolean(fieldCtx?.invalid) || Boolean(inheritedError);
  const errorMessage =
    typeof error === "string" && error.length > 0 ? error : error === false ? null : inheritedError;
  const showInlineError = Boolean(errorMessage && !fieldCtx?.errorMessage);
  const lastErrorRef = React.useRef<string | null>(errorMessage ?? null);
  if (showInlineError && errorMessage) {
    lastErrorRef.current = errorMessage;
  }
  const renderedError = showInlineError ? errorMessage : lastErrorRef.current;
  const describedBy =
    [
      ariaDescribedbyProp,
      fieldCtx?.descriptionId,
      fieldCtx?.errorId,
      errorMessage ? errorId : undefined,
    ]
      .filter(Boolean)
      .join(" ") || undefined;

  const closeMenu = React.useCallback(() => setOpen(false), []);
  const selected = options.find((o) => o.value === value);

  const groups = React.useMemo(() => {
    const map = new Map<string, ToneSelectOption[]>();
    for (const opt of options) {
      const g = opt.group ?? "";
      const list = map.get(g) ?? [];
      list.push(opt);
      map.set(g, list);
    }
    return Array.from(map.entries());
  }, [options]);

  const glassCtx = useToneGlassContext();
  const useGlassTrigger = surface === "default";
  const isFloatingTrigger = useGlassTrigger && glassCtx.isInsideFloating;
  const sheetTitle = mobileTitle ?? ariaLabel ?? resolvedPlaceholder;
  const triggerClassName = toneCn(
    "tone-focus relative flex w-full items-center justify-between gap-2 overflow-visible border px-4 transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)]",
    surface === "ghost"
      ? hasError
        ? "border-[var(--tone-danger)] bg-transparent shadow-none"
        : "border-transparent bg-transparent shadow-none hover:bg-[var(--tone-bg-hover)]"
      : surface === "subtle"
        ? hasError
          ? "border-[var(--tone-danger)] bg-[var(--tone-bg-subtle)]"
          : "border-transparent bg-[var(--tone-bg-subtle)] hover:border-[var(--tone-border)]"
        : isFloatingTrigger
          ? hasError
            ? "border-[var(--tone-danger)] bg-[var(--tone-bg-subtle)]"
            : "border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] hover:bg-[var(--tone-bg-hover)]"
          : hasError
            ? "tone-glass-lens border-[var(--tone-danger)]"
            : "tone-glass-lens hover:border-[var(--tone-border-hover)]",
    size === "sm"
      ? "h-[var(--tone-control-h-sm)] rounded-[var(--tone-radius-md)] text-[length:var(--tone-text-sm)]"
      : size === "lg"
        ? "h-[var(--tone-control-h-lg)] rounded-[var(--tone-radius-md)] text-[length:var(--tone-text-base)]"
        : "h-[var(--tone-control-h-md)] rounded-[var(--tone-radius-md)] text-[length:var(--tone-text-caption)]",
    effectiveDisabled ? "cursor-not-allowed opacity-50" : "cursor-pointer",
  );

  const triggerInner = (
    <>
      <span
        className={toneCn(
          "flex min-w-0 items-center gap-2 truncate",
          selected ? "text-[var(--tone-ink)]" : "text-[var(--tone-ink-faint)]",
        )}
      >
        {selected?.icon && <span className="inline-flex shrink-0">{selected.icon}</span>}
        <span className="truncate">{selected ? selected.label : resolvedPlaceholder}</span>
      </span>
      <ChevronDown
        size={14}
        strokeWidth={1.5}
        absoluteStrokeWidth
        className={`shrink-0 text-[var(--tone-ink-muted)] transition-transform duration-[var(--tone-dur-control)] ease-[var(--tone-ease-out)] ${
          open ? "rotate-180" : ""
        }`}
      />
    </>
  );

  return (
    <div className={toneCn("relative block w-full min-w-0", className)}>
      {resolvedName && (
        <input
          type="hidden"
          name={resolvedName}
          value={value}
          disabled={effectiveDisabled}
          required={effectiveRequired}
        />
      )}

      {useSheet ? (
        <>
          <button
            ref={mergeRefs(triggerRef, forwardedRef)}
            id={effectiveId}
            type="button"
            role="combobox"
            aria-expanded={open}
            aria-haspopup="dialog"
            aria-controls={open ? listboxId : undefined}
            aria-label={resolvedAriaLabel}
            aria-labelledby={resolvedLabelledBy}
            aria-describedby={describedBy}
            aria-invalid={hasError ? true : ariaInvalidProp}
            aria-required={effectiveRequired || ariaRequiredProp || undefined}
            disabled={effectiveDisabled}
            onClick={() => {
              if (!effectiveDisabled) setOpen((v) => !v);
            }}
            style={{ fontFamily: "var(--tone-font-sans)" }}
            className={triggerClassName}
          >
            {triggerInner}
          </button>

          <ToneSheet
            open={open}
            onClose={closeMenu}
            side="bottom"
            title={sheetTitle}
            disableNativeOverlayMask={disableNativeOverlayMask}
            locale={locale}
          >
            <div id={listboxId} role="listbox" aria-label={sheetTitle} className="space-y-2">
              {groups.map(([groupName, groupOpts]) => (
                <div key={groupName || "__default"} className="space-y-1">
                  {groupName && (
                    <div className="px-2 pt-1 pb-0.5 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink-faint)]">
                      {groupName}
                    </div>
                  )}
                  {groupOpts.map((opt) => {
                    const isSelected = opt.value === value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        disabled={opt.disabled}
                        onClick={() => {
                          if (opt.disabled) return;
                          handleSelectValue(opt.value);
                          setOpen(false);
                        }}
                        className={toneCn(
                          "tone-focus flex min-h-[44px] w-full items-center justify-between gap-3 rounded-[var(--tone-radius-md)] px-3.5 py-2.5 text-left text-[length:var(--tone-text-base)] transition-colors duration-[var(--tone-dur-instant)] ease-[var(--tone-ease-out)]",
                          isSelected
                            ? "bg-[var(--tone-bg-selected)] font-semibold text-[var(--tone-ink)]"
                            : "text-[var(--tone-ink-secondary)] active:bg-[var(--tone-bg-hover)]",
                          opt.disabled ? "cursor-not-allowed opacity-45" : "cursor-pointer",
                        )}
                      >
                        <span className="flex min-w-0 items-center gap-2.5">
                          {opt.icon && <span className="inline-flex shrink-0">{opt.icon}</span>}
                          <span className="min-w-0">
                            <span className="block truncate">{opt.label}</span>
                            {opt.description && (
                              <span className="block truncate text-[length:var(--tone-text-sm)] font-normal text-[var(--tone-ink-muted)]">
                                {opt.description}
                              </span>
                            )}
                          </span>
                        </span>
                        {isSelected && (
                          <Check
                            size={16}
                            className="shrink-0 text-[var(--tone-ink)]"
                            strokeWidth={1.5}
                            absoluteStrokeWidth
                          />
                        )}
                      </button>
                    );
                  })}
                </div>
              ))}
            </div>
          </ToneSheet>
        </>
      ) : (
        <>
          <span ref={portal.probeRef} style={{ display: "none" }} aria-hidden="true" />
          <BaseSelect.Root
            value={value || null}
            onValueChange={(next) => {
              if (typeof next === "string") handleSelectValue(next);
            }}
            open={open}
            onOpenChange={(next) => setOpen(next)}
            disabled={effectiveDisabled}
            modal={false}
          >
            <BaseSelect.Trigger
              ref={mergeRefs(triggerRef, forwardedRef)}
              id={effectiveId}
              aria-label={resolvedAriaLabel}
              aria-labelledby={resolvedLabelledBy}
              aria-describedby={describedBy}
              aria-invalid={hasError ? true : ariaInvalidProp}
              aria-required={effectiveRequired || ariaRequiredProp || undefined}
              style={{ fontFamily: "var(--tone-font-sans)" }}
              className={triggerClassName}
            >
              {triggerInner}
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
                  sideOffset={6}
                  alignItemWithTrigger={false}
                  collisionPadding={8}
                  style={{ zIndex: "var(--tone-z-popover, 60)" }}
                >
                  <BaseSelect.Popup
                    id={listboxId}
                    data-tone-glass-surface="true"
                    style={{
                      fontFamily: "var(--tone-font-sans)",
                      minWidth: "var(--anchor-width, 168px)",
                    }}
                    className="tone-glass-floating tone-popup-motion tone-focus relative min-w-[168px] overflow-visible rounded-[var(--tone-radius-lg)] border outline-none"
                  >
                    <div className="tone-scrollbar relative z-10 max-h-60 overflow-y-auto rounded-[inherit] p-1.5">
                      <ToneGlassSurfaceContext.Provider value={true}>
                        <BaseSelect.List>
                          {groups.map(([groupName, groupOpts]) => (
                            <BaseSelect.Group
                              key={groupName || "__default"}
                              className="mb-1 last:mb-0"
                            >
                              {groupName && (
                                <BaseSelect.GroupLabel className="px-2 py-1 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink-faint)]">
                                  {groupName}
                                </BaseSelect.GroupLabel>
                              )}
                              {groupOpts.map((opt) => (
                                <BaseSelect.Item
                                  key={opt.value}
                                  value={opt.value}
                                  disabled={opt.disabled}
                                  className={toneCn(
                                    "tone-focus flex w-full items-center justify-between gap-2 rounded-[var(--tone-radius-md)] px-2.5 py-1.5 text-left text-[length:var(--tone-text-caption)] text-[var(--tone-ink-secondary)] outline-none transition-colors duration-[var(--tone-dur-instant)] ease-[var(--tone-ease-out)] data-[highlighted]:bg-[var(--tone-bg-hover)] data-[selected]:font-medium data-[selected]:text-[var(--tone-ink)]",
                                    opt.disabled
                                      ? "cursor-not-allowed opacity-45"
                                      : "cursor-pointer",
                                  )}
                                >
                                  <span className="flex min-w-0 items-center gap-2">
                                    {opt.icon && (
                                      <span className="inline-flex shrink-0">{opt.icon}</span>
                                    )}
                                    <span className="min-w-0">
                                      <BaseSelect.ItemText className="block truncate">
                                        {opt.label}
                                      </BaseSelect.ItemText>
                                      {opt.description && (
                                        <span className="block truncate text-[length:var(--tone-text-sm)] font-normal text-[var(--tone-ink-faint)]">
                                          {opt.description}
                                        </span>
                                      )}
                                    </span>
                                  </span>
                                  <BaseSelect.ItemIndicator className="inline-flex shrink-0 text-[var(--tone-ink)]">
                                    <Check size={14} strokeWidth={1.5} absoluteStrokeWidth />
                                  </BaseSelect.ItemIndicator>
                                </BaseSelect.Item>
                              ))}
                            </BaseSelect.Group>
                          ))}
                        </BaseSelect.List>
                      </ToneGlassSurfaceContext.Provider>
                    </div>
                  </BaseSelect.Popup>
                </BaseSelect.Positioner>
              </div>
            </BaseSelect.Portal>
          </BaseSelect.Root>
        </>
      )}

      <ToneCollapse open={showInlineError} unmountOnExit>
        {renderedError && (
          <p
            id={errorId}
            role="alert"
            className="flex items-center gap-1.5 pt-1 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-danger-ink)]"
          >
            <AlertCircle size={12} strokeWidth={1.5} absoluteStrokeWidth className="shrink-0" />
            <span>{renderedError}</span>
          </p>
        )}
      </ToneCollapse>
    </div>
  );
});

export const Select = ToneSelect;
export type SelectOption = ToneSelectOption;
export type SelectProps = ToneSelectProps;
