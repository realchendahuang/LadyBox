"use client";

import { Collapsible as BaseCollapsible } from "@base-ui/react/collapsible";
import { ChevronDown } from "lucide-react";
import { motion } from "motion/react";
import * as React from "react";
import { TONE_SPRING_SNAPPY } from "../../motion";
import { TONE_ICON_STROKE } from "./icon";
import { useToneMotionTransition } from "./portal";
import { toneCn } from "./utils";

export type ToneCollapsibleVariant = "default" | "subtle" | "flush";

export interface ToneCollapsibleProps extends React.HTMLAttributes<HTMLDivElement> {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  trigger: React.ReactNode;
  variant?: ToneCollapsibleVariant;
  triggerClassName?: string;
  panelClassName?: string;
  children: React.ReactNode;
  className?: string;
}

export const ToneCollapsible = React.forwardRef<HTMLDivElement, ToneCollapsibleProps>(
  function ToneCollapsible(
    {
      open: controlledOpen,
      defaultOpen = false,
      onOpenChange,
      trigger,
      variant = "default",
      triggerClassName = "",
      panelClassName = "",
      children,
      className = "",
      ...rest
    },
    ref,
  ) {
    const chevronTx = useToneMotionTransition(TONE_SPRING_SNAPPY);
    const [internalOpen, setInternalOpen] = React.useState(defaultOpen);
    const isOpen = controlledOpen ?? internalOpen;

    const triggerVariantClass: Record<ToneCollapsibleVariant, string> = {
      default:
        "flex w-full items-center justify-between gap-2 rounded-[var(--tone-radius-md)] px-2.5 py-2 text-left text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink)] transition-colors hover:bg-[var(--tone-bg-hover)]",
      subtle:
        "inline-flex items-center gap-1.5 rounded-[var(--tone-radius-sm)] py-0.5 text-left text-[length:var(--tone-text-xs)] font-normal text-[var(--tone-ink-muted)] transition-colors hover:text-[var(--tone-ink)]",
      flush:
        "flex w-full items-center justify-between gap-2 rounded-[var(--tone-radius-sm)] py-2 text-left text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink)] transition-colors hover:text-[var(--tone-accent-ink)]",
    };

    const panelInnerClass: Record<ToneCollapsibleVariant, string> = {
      default: "px-2.5 pt-1 pb-2.5",
      subtle: "pt-1.5 pb-1",
      flush: "pt-1 pb-2.5",
    };

    return (
      <BaseCollapsible.Root
        ref={ref}
        data-slot="collapsible"
        data-variant={variant}
        open={isOpen}
        onOpenChange={(next) => {
          if (controlledOpen === undefined) setInternalOpen(next);
          onOpenChange?.(next);
        }}
        className={toneCn(className)}
        {...rest}
      >
        <BaseCollapsible.Trigger
          data-slot="collapsible-trigger"
          className={toneCn(
            "tone-focus cursor-[var(--control-cursor,pointer)] select-none",
            triggerVariantClass[variant],
            triggerClassName,
          )}
        >
          <span className={variant === "subtle" ? "min-w-0" : "min-w-0 flex-1"}>{trigger}</span>
          <motion.span
            animate={{ rotate: isOpen ? 180 : 0 }}
            transition={chevronTx}
            className="inline-flex shrink-0 text-[var(--tone-ink-muted)]"
          >
            <ChevronDown
              size={variant === "subtle" ? 13 : 14}
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
              aria-hidden="true"
            />
          </motion.span>
        </BaseCollapsible.Trigger>
        <BaseCollapsible.Panel
          data-slot="collapsible-content"
          className="h-[var(--collapsible-panel-height)] overflow-hidden opacity-100 transition-[height,opacity] duration-[var(--tone-dur-panel)] ease-[var(--tone-ease-drawer)] data-[ending-style]:h-0 data-[ending-style]:opacity-0 data-[starting-style]:h-0 data-[starting-style]:opacity-0"
        >
          <div className={toneCn(panelInnerClass[variant], panelClassName)}>{children}</div>
        </BaseCollapsible.Panel>
      </BaseCollapsible.Root>
    );
  },
);

ToneCollapsible.displayName = "ToneCollapsible";

export const Collapsible = ToneCollapsible;
export type CollapsibleProps = ToneCollapsibleProps;
