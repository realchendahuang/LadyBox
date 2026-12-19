"use client";

import * as React from "react";
import { ToneCopyButton } from "./copy-button";
import { type ToneLocale, toneCn } from "./utils";

export interface ToneCodeBlockProps extends Omit<React.HTMLAttributes<HTMLDivElement>, "onCopy"> {
  code?: string;
  title?: string;
  language?: string;
  copyable?: boolean;
  copyValue?: string;
  copyLabel?: string;
  onCopy?: (value: string) => void | Promise<void>;
  showLineNumbers?: boolean;
  wrap?: boolean;
  compact?: boolean;
  maxHeight?: string;
  preClassName?: string;
  preStyle?: React.CSSProperties;
  locale?: ToneLocale;
}

/**
 * Zero-dependency Tone UI monospace code / log container pairing `.tone-code-surface`,
 * tabular numbering, optional header/line numbers, and built-in `ToneCopyButton`.
 */
export const ToneCodeBlock = React.forwardRef<HTMLDivElement, ToneCodeBlockProps>(
  function ToneCodeBlock(
    {
      code,
      children,
      title,
      language,
      copyable = false,
      copyValue,
      copyLabel,
      onCopy,
      showLineNumbers = false,
      wrap = false,
      compact = false,
      maxHeight,
      preClassName = "",
      preStyle,
      locale,
      className = "",
      ...rest
    },
    ref,
  ) {
    const resolvedCopyText = copyValue ?? (typeof code === "string" ? code : "");
    const hasHeader = Boolean(title || language || (copyable && !compact && resolvedCopyText));
    const lines = React.useMemo(
      () =>
        showLineNumbers && typeof code === "string"
          ? code.split("\n").map((text, idx) => ({
              id: `line-${idx + 1}`,
              num: idx + 1,
              text,
            }))
          : null,
      [showLineNumbers, code],
    );

    return (
      <div
        ref={ref}
        data-slot="code-block"
        data-language={language || undefined}
        className={toneCn(
          "tone-code-surface group/code relative min-w-0 overflow-hidden border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink)]",
          compact ? "rounded-[var(--tone-radius-sm)]" : "rounded-[var(--tone-radius-lg)]",
          className,
        )}
        {...rest}
      >
        {hasHeader && (
          <div className="flex items-center justify-between gap-2 border-b border-[var(--tone-border-subtle)] px-3 py-1.5">
            <div className="flex min-w-0 items-center gap-2">
              {title && (
                <span className="truncate text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
                  {title}
                </span>
              )}
              {language && (
                <span className="tone-mono shrink-0 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-faint)]">
                  {language}
                </span>
              )}
            </div>
            {copyable && resolvedCopyText && (
              <ToneCopyButton
                value={resolvedCopyText}
                label={copyLabel}
                onCopy={onCopy}
                locale={locale}
                size="sm"
              />
            )}
          </div>
        )}
        {copyable && compact && !hasHeader && resolvedCopyText && (
          <div className="tone-hover-reveal absolute top-1.5 right-1.5 z-10">
            <ToneCopyButton
              value={resolvedCopyText}
              label={copyLabel}
              onCopy={onCopy}
              locale={locale}
              size="icon-sm"
              variant="ghost"
            />
          </div>
        )}
        <pre
          style={{
            ...(maxHeight ? { maxHeight } : undefined),
            ...preStyle,
          }}
          className={toneCn(
            "tone-scrollbar tone-tabular m-0 overflow-auto font-mono text-[length:var(--tone-text-xs)] leading-[1.6] text-[var(--tone-ink)] select-text",
            compact ? "p-2" : "px-3.5 py-2.5",
            copyable && compact && !hasHeader && "pr-9",
            wrap ? "break-words whitespace-pre-wrap" : "whitespace-pre",
            preClassName,
          )}
        >
          {lines ? (
            <code className="block min-w-0 font-mono">
              {lines.map((row) => (
                <span key={row.id} className="flex gap-3">
                  <span
                    aria-hidden="true"
                    className="w-6 shrink-0 text-right text-[var(--tone-ink-faint)] select-none"
                  >
                    {row.num}
                  </span>
                  <span className="min-w-0 flex-1">{row.text || " "}</span>
                </span>
              ))}
            </code>
          ) : (
            (children ?? code)
          )}
        </pre>
      </div>
    );
  },
);

ToneCodeBlock.displayName = "ToneCodeBlock";

export const CodeBlock = ToneCodeBlock;
export type CodeBlockProps = ToneCodeBlockProps;
