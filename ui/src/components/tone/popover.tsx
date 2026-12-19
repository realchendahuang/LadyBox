"use client";

import { Popover as BasePopover } from "@base-ui/react/popover";
import { X } from "lucide-react";
import * as React from "react";
import { useNativeOverlayMask } from "../../stores/native-overlay";
import { ToneGlassSurfaceContext, ToneGlassTierContext } from "./glass";
import { TONE_ICON_STROKE } from "./icon";
import { resolveBaseUiButtonTrigger, useToneBasePortal, useToneLocale } from "./portal";
import { toneCn } from "./utils";

export function TonePopoverHeader({
  className = "",
  children,
  ...rest
}: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={toneCn(
        "mb-2 flex items-center justify-between gap-2 border-b border-[var(--tone-border-subtle)] pb-2 text-[length:var(--tone-text-caption)] font-semibold text-[var(--tone-ink)]",
        className,
      )}
      {...rest}
    >
      {children}
    </div>
  );
}

export function TonePopoverBody({
  className = "",
  children,
  ...rest
}: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div className={toneCn("min-w-0", className)} {...rest}>
      {children}
    </div>
  );
}

export function TonePopoverFooter({
  className = "",
  children,
  ...rest
}: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={toneCn(
        "mt-2.5 flex items-center justify-end gap-2 border-t border-[var(--tone-border-subtle)] pt-2",
        className,
      )}
      {...rest}
    >
      {children}
    </div>
  );
}

export interface TonePopoverProps {
  trigger: React.ReactNode;
  children: React.ReactNode;
  title?: React.ReactNode;
  ariaLabel?: string;
  "aria-label"?: string;
  showClose?: boolean;
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  side?: "top" | "bottom" | "left" | "right";
  align?: "start" | "center" | "end";
  sideOffset?: number;
  alignOffset?: number;
  surface?: "glass" | "solid";
  disableNativeOverlayMask?: boolean;
  locale?: "zh" | "en";
  className?: string;
  wrapperClassName?: string;
}

export function TonePopover({
  trigger,
  children,
  title,
  ariaLabel,
  "aria-label": ariaLabelKebab,
  showClose = false,
  open: controlledOpen,
  defaultOpen = false,
  onOpenChange,
  side = "bottom",
  align = "start",
  sideOffset = 6,
  alignOffset = 0,
  surface = "glass",
  disableNativeOverlayMask = false,
  locale: localeProp,
  className = "",
  wrapperClassName = "",
}: TonePopoverProps) {
  const isControlled = controlledOpen !== undefined;
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen);
  const resolvedOpen = isControlled ? controlledOpen : uncontrolledOpen;
  useNativeOverlayMask(resolvedOpen && !disableNativeOverlayMask);

  const portal = useToneBasePortal();
  const isZh = useToneLocale(localeProp) === "zh";
  const triggerSpec = resolveBaseUiButtonTrigger(trigger);
  const isSolid = surface === "solid";
  const resolvedAriaLabel = ariaLabelKebab ?? ariaLabel;

  return (
    <span className={toneCn("contents", wrapperClassName)}>
      <span ref={portal.probeRef} style={{ display: "none" }} aria-hidden="true" />
      <BasePopover.Root
        open={isControlled ? controlledOpen : undefined}
        defaultOpen={defaultOpen}
        onOpenChange={(next) => {
          if (!isControlled) setUncontrolledOpen(next);
          onOpenChange?.(next);
        }}
      >
        <BasePopover.Trigger render={triggerSpec.render} nativeButton={triggerSpec.nativeButton}>
          {triggerSpec.children}
        </BasePopover.Trigger>
        <BasePopover.Portal container={portal.container}>
          <div
            data-tone-portal-layer="true"
            {...portal.attrs}
            className={portal.className || undefined}
            style={{
              display: "contents",
              ...(portal.inlineVars as React.CSSProperties),
            }}
          >
            <BasePopover.Positioner
              side={side}
              align={align}
              sideOffset={sideOffset}
              alignOffset={alignOffset}
              collisionPadding={8}
              style={{ zIndex: "var(--tone-z-popover, 60)" }}
            >
              <BasePopover.Popup
                data-slot="popover"
                aria-label={resolvedAriaLabel}
                data-tone-surface={isSolid ? "solid" : undefined}
                data-tone-glass-surface={!isSolid ? "true" : undefined}
                data-tone-glass-tier={!isSolid ? "floating" : undefined}
                style={
                  {
                    fontFamily: "var(--tone-font-sans)",
                    "--tone-parent-radius": "24px",
                    "--tone-parent-pad": "8px",
                    "--tone-radius-concentric": "16px",
                  } as React.CSSProperties
                }
                className={toneCn(
                  "tone-popup-motion tone-focus relative min-w-[220px] overflow-visible rounded-[var(--tone-radius-lg)] border p-4 text-[var(--tone-ink)] outline-none",
                  surface === "solid"
                    ? "border-[var(--tone-border)] bg-[var(--tone-bg-elevated)] shadow-[var(--tone-shadow-md)]"
                    : "tone-glass-floating",
                  className,
                )}
              >
                <div className="relative z-10">
                  <ToneGlassSurfaceContext.Provider value={!isSolid}>
                    <ToneGlassTierContext.Provider value="floating">
                      {(title || showClose) && (
                        <div className="mb-2 flex items-center justify-between gap-2 border-b border-[var(--tone-border-subtle)] pb-2">
                          {title ? (
                            <BasePopover.Title className="truncate text-[length:var(--tone-text-caption)] font-semibold text-[var(--tone-ink)]">
                              {title}
                            </BasePopover.Title>
                          ) : (
                            <span />
                          )}
                          {showClose && (
                            <BasePopover.Close
                              aria-label={isZh ? "关闭浮窗" : "Close popover"}
                              className="tone-focus tone-touch-target inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-[var(--tone-radius-sm)] text-[var(--tone-ink-muted)] transition-colors hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                            >
                              <X size={13} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                            </BasePopover.Close>
                          )}
                        </div>
                      )}
                      {children}
                    </ToneGlassTierContext.Provider>
                  </ToneGlassSurfaceContext.Provider>
                </div>
              </BasePopover.Popup>
            </BasePopover.Positioner>
          </div>
        </BasePopover.Portal>
      </BasePopover.Root>
    </span>
  );
}

export const Popover = TonePopover;
export const PopoverHeader = TonePopoverHeader;
export const PopoverBody = TonePopoverBody;
export const PopoverFooter = TonePopoverFooter;
export type PopoverProps = TonePopoverProps;
