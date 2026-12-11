"use client";

import { Accordion as BaseAccordion } from "@base-ui/react/accordion";
import { ChevronDown } from "lucide-react";
import { motion } from "motion/react";
import * as React from "react";
import { TONE_SPRING_SNAPPY } from "../../motion";
import { TONE_ICON_STROKE } from "./icon";
import { useToneMotionTransition } from "./portal";
import { toneCn } from "./utils";

export interface ToneAccordionItem {
  id: string;
  title: React.ReactNode;
  icon?: React.ReactNode;
  meta?: React.ReactNode;
  content: React.ReactNode;
  disabled?: boolean;
}

export type ToneAccordionVariant = "flush" | "bordered" | "cards" | "glass";

export interface ToneAccordionProps {
  items: ReadonlyArray<ToneAccordionItem>;
  type?: "single" | "multiple";
  /** Controlled open item IDs. */
  value?: ReadonlyArray<string>;
  /** Initial uncontrolled open item IDs. */
  defaultValue?: ReadonlyArray<string>;
  onValueChange?: (value: string[]) => void;
  variant?: ToneAccordionVariant;
  className?: string;
}

export const ToneAccordion = React.forwardRef<HTMLDivElement, ToneAccordionProps>(
  function ToneAccordion(
    {
      items,
      type = "single",
      value: controlledValue,
      defaultValue = [],
      onValueChange,
      variant = "flush",
      className = "",
    },
    ref,
  ) {
    const chevronTx = useToneMotionTransition(TONE_SPRING_SNAPPY);
    const [uncontrolledIds, setUncontrolledIds] = React.useState<string[]>(() => [...defaultValue]);
    const isControlled = controlledValue !== undefined;
    const openIds = isControlled ? [...controlledValue] : uncontrolledIds;

    const isGlass = variant === "glass";
    const rootClass = isGlass
      ? "space-y-2.5"
      : variant === "cards"
        ? "space-y-2"
        : variant === "bordered"
          ? "divide-y divide-[var(--tone-border)] overflow-hidden rounded-[var(--tone-radius-xl)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]"
          : "divide-y divide-[var(--tone-border)]";

    return (
      <BaseAccordion.Root
        ref={ref}
        multiple={type === "multiple"}
        value={openIds}
        onValueChange={(next) => {
          const arr = (next as string[]).map(String);
          if (!isControlled) setUncontrolledIds(arr);
          onValueChange?.(arr);
        }}
        className={toneCn(rootClass, className)}
      >
        {items.map((item) => {
          const isOpen = openIds.includes(item.id);
          return (
            <BaseAccordion.Item
              key={item.id}
              value={item.id}
              disabled={item.disabled}
              className={toneCn(
                isGlass &&
                  "tone-glass-vessel relative overflow-visible rounded-[var(--tone-radius-lg)] border",
                variant === "cards" &&
                  "overflow-hidden rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] transition-colors data-[open]:border-[var(--tone-border-strong)]",
              )}
            >
              <div
                className={isGlass ? "relative z-10 overflow-hidden rounded-[inherit]" : undefined}
              >
                <BaseAccordion.Header className="m-0">
                  <BaseAccordion.Trigger
                    disabled={item.disabled}
                    className={toneCn(
                      "tone-focus group flex w-full items-center justify-between gap-3 py-[var(--tone-row-py)] text-left text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink)] transition-colors duration-[var(--tone-dur-micro)]",
                      variant === "flush"
                        ? "-mx-2 w-[calc(100%+1rem)] rounded-[var(--tone-radius-md)] px-2 hover:bg-[var(--tone-bg-hover)]"
                        : isGlass
                          ? "px-5 hover:bg-[var(--tone-bg-hover)]"
                          : "px-4 hover:bg-[var(--tone-bg-hover)]",
                      item.disabled ? "cursor-not-allowed opacity-45" : "cursor-pointer",
                    )}
                  >
                    <span className="flex min-w-0 flex-1 items-center gap-2">
                      {item.icon && (
                        <span className="inline-flex shrink-0 text-[var(--tone-ink-muted)]">
                          {item.icon}
                        </span>
                      )}
                      <span className="truncate">{item.title}</span>
                    </span>
                    <span className="flex shrink-0 items-center gap-2">
                      {item.meta && (
                        <span className="tone-tabular text-[length:var(--tone-text-sm)] text-[var(--tone-ink-faint)]">
                          {item.meta}
                        </span>
                      )}
                      <motion.span
                        animate={{ rotate: isOpen ? 180 : 0 }}
                        transition={chevronTx}
                        className="inline-flex text-[var(--tone-ink-muted)]"
                      >
                        <ChevronDown size={14} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                      </motion.span>
                    </span>
                  </BaseAccordion.Trigger>
                </BaseAccordion.Header>
                <BaseAccordion.Panel className="h-[var(--accordion-panel-height)] overflow-hidden opacity-100 transition-[height,opacity] duration-[var(--tone-dur-panel)] ease-[var(--tone-ease-drawer)] data-[ending-style]:h-0 data-[ending-style]:opacity-0 data-[starting-style]:h-0 data-[starting-style]:opacity-0">
                  <div
                    className={toneCn(
                      "pb-3.5 text-[length:var(--tone-text-caption)] leading-relaxed text-[var(--tone-ink-secondary)]",
                      isGlass ? "px-5" : variant !== "flush" && "px-4",
                    )}
                  >
                    {item.content}
                  </div>
                </BaseAccordion.Panel>
              </div>
            </BaseAccordion.Item>
          );
        })}
      </BaseAccordion.Root>
    );
  },
);

ToneAccordion.displayName = "ToneAccordion";

export const Accordion = ToneAccordion;
export type AccordionItem = ToneAccordionItem;
export type AccordionVariant = ToneAccordionVariant;
export type AccordionProps = ToneAccordionProps;
