"use client";

import * as React from "react";
import { toneCn } from "./utils";

export interface ToneDescriptionItem {
  id?: string;
  label: React.ReactNode;
  value: React.ReactNode;
  span?: 1 | 2 | 3;
  mono?: boolean;
}

export interface ToneDescriptionsProps extends Omit<React.HTMLAttributes<HTMLDivElement>, "title"> {
  title?: React.ReactNode;
  extra?: React.ReactNode;
  items: ReadonlyArray<ToneDescriptionItem>;
  columns?: 1 | 2 | 3 | 4;
  layout?: "horizontal" | "vertical";
  bordered?: boolean;
  compact?: boolean;
}

export const ToneDescriptions = React.forwardRef<HTMLDivElement, ToneDescriptionsProps>(
  function ToneDescriptions(
    {
      title,
      extra,
      items,
      columns = 2,
      layout = "vertical",
      bordered = true,
      compact = false,
      className = "",
      style,
      ...rest
    },
    ref,
  ) {
    const gridColsClass: Record<1 | 2 | 3 | 4, string> = {
      1: "grid-cols-1",
      2: "grid-cols-1 sm:grid-cols-2",
      3: "grid-cols-1 sm:grid-cols-2 lg:grid-cols-3",
      4: "grid-cols-1 sm:grid-cols-2 lg:grid-cols-4",
    };

    const spanClass: Record<1 | 2 | 3, string> = {
      1: "",
      2: "sm:col-span-2",
      3: "sm:col-span-2 lg:col-span-3",
    };

    return (
      <div
        ref={ref}
        data-slot="descriptions"
        style={{ fontFamily: "var(--tone-font-sans)", ...style }}
        className={toneCn(
          "min-w-0",
          bordered &&
            "overflow-hidden rounded-[var(--tone-radius-xl)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]",
          className,
        )}
        {...rest}
      >
        {(title || extra) && (
          <div
            className={toneCn(
              "flex flex-wrap items-center justify-between gap-2",
              bordered
                ? "border-b border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-4 py-3"
                : "mb-3",
            )}
          >
            {title && (
              <div className="text-[length:var(--tone-text-base)] font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)]">
                {title}
              </div>
            )}
            {extra && <div className="flex shrink-0 items-center gap-2">{extra}</div>}
          </div>
        )}
        <div className={toneCn(bordered && "overflow-hidden")}>
          <dl
            className={toneCn(
              "m-0 grid",
              gridColsClass[columns],
              bordered ? "-mt-px -ml-px" : compact ? "gap-x-3 gap-y-1.5" : "gap-x-6 gap-y-4",
            )}
          >
            {items.map((item, idx) => (
              <div
                key={item.id ?? `desc-${idx}`}
                className={toneCn(
                  "min-w-0",
                  item.span ? spanClass[item.span] : "",
                  layout === "horizontal"
                    ? "flex items-baseline justify-between gap-4"
                    : "flex flex-col gap-1",
                  bordered &&
                    (compact
                      ? "border-t border-l border-[var(--tone-border-subtle)] px-3 py-2"
                      : "border-t border-l border-[var(--tone-border-subtle)] px-4 py-3"),
                )}
              >
                <dt
                  className={toneCn(
                    "shrink-0 font-medium text-[var(--tone-ink-muted)]",
                    compact
                      ? "text-[length:var(--tone-text-xs)]"
                      : "text-[length:var(--tone-text-sm)]",
                  )}
                >
                  {item.label}
                </dt>
                <dd
                  style={item.mono ? { fontFamily: "var(--tone-font-mono)" } : undefined}
                  className={toneCn(
                    "tone-tabular m-0 min-w-0 break-words text-[var(--tone-ink)]",
                    compact
                      ? "text-[length:var(--tone-text-xs)] font-normal"
                      : "text-[length:var(--tone-text-caption)] font-medium",
                    layout === "horizontal" && "text-right",
                  )}
                >
                  {item.value}
                </dd>
              </div>
            ))}
          </dl>
        </div>
      </div>
    );
  },
);

ToneDescriptions.displayName = "ToneDescriptions";

export const Descriptions = ToneDescriptions;
export type DescriptionItem = ToneDescriptionItem;
export type DescriptionsProps = ToneDescriptionsProps;
