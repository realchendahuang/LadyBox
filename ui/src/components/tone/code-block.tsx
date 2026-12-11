"use client";

import { ChevronDown, WrapText } from "lucide-react";
import { LayoutGroup, motion } from "motion/react";
import * as React from "react";
import { resolveToneTransition, TONE_SPRING_SNAPPY } from "../../motion";
import { ToneCopyButton } from "./copy-button";
import { TONE_ICON_STROKE } from "./icon";
import { ToneTransitionPanel } from "./page-transition";
import { useToneLocale, useToneMotionMode } from "./portal";
import { ToneCollapse } from "./presence";
import { type ToneLocale, toneCn } from "./utils";

export type ToneCodeLanguage =
  | "tsx"
  | "ts"
  | "jsx"
  | "js"
  | "css"
  | "html"
  | "yaml"
  | "markdown"
  | "md"
  | "bash"
  | "sh"
  | "json"
  | "python"
  | "py"
  | "sql"
  | "go"
  | "rust"
  | "rs"
  | "swift"
  | "kotlin"
  | "kt"
  | "diff"
  | "text";

export interface ToneCodeTab {
  id: string;
  label: string;
  code: string;
  language?: ToneCodeLanguage;
  highlightLines?: ReadonlyArray<number>;
  /** 1-based line numbers highlighted as inline diff additions (`+`). */
  addedLines?: ReadonlyArray<number>;
  /** 1-based line numbers highlighted as inline diff removals (`−`). */
  removedLines?: ReadonlyArray<number>;
}

export interface ToneCodeBlockProps {
  /** Multi-tab mode: array of code tabs. */
  tabs?: ReadonlyArray<ToneCodeTab>;
  /** Single-snippet shorthand when `tabs` is omitted. */
  code?: string;
  /** Optional header label for single-snippet mode. */
  title?: string;
  /** Syntax language for single-snippet mode (inferred from tab label if omitted). */
  language?: ToneCodeLanguage;
  /** 1-based line numbers to highlight with a soft accent gutter bar. */
  highlightLines?: ReadonlyArray<number>;
  /** 1-based line numbers highlighted as inline diff additions (`+`). */
  addedLines?: ReadonlyArray<number>;
  /** 1-based line numbers highlighted as inline diff removals (`−`). */
  removedLines?: ReadonlyArray<number>;
  showLineNumbers?: boolean;
  /** Enable/disable soft line wrapping toggle (default `false`). */
  defaultWrap?: boolean;
  /** Show wrap toggle control in header (default `true`). */
  showWrapToggle?: boolean;
  /** Collapse long blocks behind an expand/collapse bar (defaults to `16` visible lines when `true`). */
  collapsible?: boolean;
  /** Maximum lines visible before collapsing (automatically enables collapse bar when exceeded). */
  maxVisibleLines?: number;
  /** Enable lightweight semantic token tinting (default `true`). */
  highlight?: boolean;
  locale?: ToneLocale;
  className?: string;
}

interface LightweightToken {
  text: string;
  color?: string;
}

const KEYWORD_SET = new Set([
  "const",
  "let",
  "var",
  "function",
  "return",
  "import",
  "export",
  "from",
  "type",
  "interface",
  "if",
  "else",
  "for",
  "while",
  "switch",
  "case",
  "default",
  "async",
  "await",
  "try",
  "catch",
  "true",
  "false",
  "null",
  "undefined",
  "func",
  "package",
  "struct",
  "defer",
  "go",
  "def",
  "class",
  "SELECT",
  "FROM",
  "WHERE",
]);

function inferCodeLanguage(tab?: ToneCodeTab, fallback?: ToneCodeLanguage): ToneCodeLanguage {
  if (tab?.language) return tab.language;
  if (fallback) return fallback;
  const label = (tab?.label ?? "").toLowerCase();
  if (label.endsWith(".diff") || label.endsWith(".patch") || label.includes("diff")) return "diff";
  if (label.endsWith(".json") || label.includes("json")) return "json";
  if (label.endsWith(".yml") || label.endsWith(".yaml")) return "yaml";
  if (label.endsWith(".sh") || label.includes("bash") || label.includes("cli")) return "bash";
  if (label.endsWith(".go")) return "go";
  if (label.endsWith(".css")) return "css";
  if (label.endsWith(".ts") || label.endsWith(".tsx") || label.endsWith(".js")) return "tsx";
  const sample = (tab?.code ?? "").trimStart();
  if (sample.startsWith("diff --git") || /^@@\s+-\d+/.test(sample)) return "diff";
  if (sample.startsWith("{") || sample.startsWith("[")) return "json";
  return "text";
}

function tokenizeLineLightweight(line: string, lang: ToneCodeLanguage): LightweightToken[] {
  if (lang === "text" || lang === "diff" || !line) {
    return [{ text: line }];
  }
  const trimmed = line.trimStart();
  if (trimmed.startsWith("//") || trimmed.startsWith("#") || trimmed.startsWith("-- ")) {
    return [{ text: line, color: "var(--tone-ink-faint)" }];
  }
  const tokens: LightweightToken[] = [];
  const regex =
    /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b)/g;
  let lastIdx = 0;
  let match = regex.exec(line);
  while (match !== null) {
    if (match.index > lastIdx) {
      tokens.push({ text: line.slice(lastIdx, match.index) });
    }
    const val = match[0];
    if (val.startsWith('"') || val.startsWith("'") || val.startsWith("`")) {
      tokens.push({ text: val, color: "var(--tone-success-ink)" });
    } else if (/^\d/.test(val)) {
      tokens.push({ text: val, color: "var(--tone-warning-ink)" });
    } else if (KEYWORD_SET.has(val)) {
      tokens.push({ text: val, color: "var(--tone-ai-ink)" });
    } else {
      tokens.push({ text: val });
    }
    lastIdx = match.index + val.length;
    match = regex.exec(line);
  }
  if (lastIdx < line.length) {
    tokens.push({ text: line.slice(lastIdx) });
  }
  return tokens;
}

/**
 * Multi-tab or single-file precision code viewer with inline diff lines,
 * long-code collapsing, line highlighting, tabular line numbers, wrap toggle, and animated copy.
 */
export const ToneCodeBlock = React.forwardRef<HTMLDivElement, ToneCodeBlockProps>(
  function ToneCodeBlock(
    {
      tabs: tabsProp,
      code,
      title,
      language,
      highlightLines: rootHighlightLines,
      addedLines: rootAddedLines,
      removedLines: rootRemovedLines,
      showLineNumbers = true,
      defaultWrap = false,
      showWrapToggle = true,
      collapsible = false,
      maxVisibleLines,
      highlight = true,
      locale: localeProp,
      className = "",
    },
    ref,
  ) {
    const locale = useToneLocale(localeProp);
    const motionMode = useToneMotionMode();
    const isZh = locale === "zh";
    const resolvedTabs = React.useMemo<ReadonlyArray<ToneCodeTab>>(() => {
      if (tabsProp && tabsProp.length > 0) return tabsProp;
      if (code !== undefined) {
        return [
          {
            id: "snippet",
            label: title ?? (language ? language.toUpperCase() : "CODE"),
            code,
            language,
            highlightLines: rootHighlightLines,
            addedLines: rootAddedLines,
            removedLines: rootRemovedLines,
          },
        ];
      }
      return [];
    }, [tabsProp, code, title, language, rootHighlightLines, rootAddedLines, rootRemovedLines]);

    const [activeId, setActiveId] = React.useState(resolvedTabs[0]?.id ?? "");
    const [tabDirection, setTabDirection] = React.useState<1 | -1>(1);
    const [wrapped, setWrapped] = React.useState(defaultWrap);
    const [expanded, setExpanded] = React.useState(false);
    const tabId = React.useId();
    const tabButtonRefs = React.useRef<Array<HTMLButtonElement | null>>([]);
    const hasMultipleTabs = resolvedTabs.length > 1;

    const currentIdx = Math.max(
      0,
      resolvedTabs.findIndex((t) => t.id === activeId),
    );
    const current = resolvedTabs[currentIdx] ?? resolvedTabs[0];

    const selectTabByIndex = (nextIdx: number) => {
      const target = resolvedTabs[nextIdx];
      if (!target) return;
      setTabDirection(nextIdx < currentIdx ? -1 : 1);
      setActiveId(target.id);
      setExpanded(false);
    };
    const currentCode = current?.code ?? "";
    const currentLang = React.useMemo(
      () => inferCodeLanguage(current, language),
      [current, language],
    );

    const lines = React.useMemo(() => currentCode.split("\n"), [currentCode]);
    const highlightedSet = React.useMemo(() => {
      const src = current?.highlightLines ?? rootHighlightLines ?? [];
      return new Set(src);
    }, [current?.highlightLines, rootHighlightLines]);
    const addedSet = React.useMemo(() => {
      const src = current?.addedLines ?? rootAddedLines ?? [];
      return new Set(src);
    }, [current?.addedLines, rootAddedLines]);
    const removedSet = React.useMemo(() => {
      const src = current?.removedLines ?? rootRemovedLines ?? [];
      return new Set(src);
    }, [current?.removedLines, rootRemovedLines]);

    const collapseLimit =
      maxVisibleLines !== undefined ? Math.max(1, maxVisibleLines) : collapsible ? 16 : null;
    const canCollapse = collapseLimit !== null && lines.length > collapseLimit;
    const headLines = canCollapse ? lines.slice(0, collapseLimit) : lines;
    const overflowLines = canCollapse ? lines.slice(collapseLimit) : [];
    const hasDiffGutter = addedSet.size > 0 || removedSet.size > 0 || currentLang === "diff";

    const renderCodeLine = (line: string, lineIdx: number) => {
      const lineNo = lineIdx + 1;
      const isAdded =
        addedSet.has(lineNo) ||
        (currentLang === "diff" && line.startsWith("+") && !line.startsWith("+++"));
      const isRemoved =
        removedSet.has(lineNo) ||
        (currentLang === "diff" && line.startsWith("-") && !line.startsWith("---"));
      const isHighlighted = !isAdded && !isRemoved && highlightedSet.has(lineNo);
      const tokens = highlight ? tokenizeLineLightweight(line, currentLang) : null;
      return (
        <div
          key={lineIdx}
          className={toneCn(
            "flex px-3.5",
            isAdded && "border-l-2 border-[var(--tone-success)] bg-[var(--tone-success-soft)] pl-3",
            isRemoved && "border-l-2 border-[var(--tone-danger)] bg-[var(--tone-danger-soft)] pl-3",
            isHighlighted &&
              "border-l-2 border-[var(--tone-accent)] bg-[var(--tone-accent-soft)] pl-3",
          )}
        >
          {showLineNumbers && (
            <span
              className={toneCn(
                "tone-tabular mr-3 inline-block w-5 shrink-0 text-right text-[length:var(--tone-text-xs)] select-none",
                isAdded
                  ? "text-[var(--tone-success-ink)]"
                  : isRemoved
                    ? "text-[var(--tone-danger-ink)]"
                    : isHighlighted
                      ? "text-[var(--tone-accent-ink)]"
                      : "text-[var(--tone-ink-faint)]",
              )}
            >
              {lineNo}
            </span>
          )}
          {hasDiffGutter && (
            <span
              aria-hidden="true"
              className={toneCn(
                "mr-2 inline-block w-3 shrink-0 text-center font-semibold select-none",
                isAdded
                  ? "text-[var(--tone-success-ink)]"
                  : isRemoved
                    ? "text-[var(--tone-danger-ink)]"
                    : "text-transparent",
              )}
            >
              {isAdded ? "+" : isRemoved ? "−" : " "}
            </span>
          )}
          <span
            className={toneCn(
              "min-w-0 flex-1",
              wrapped ? "break-words whitespace-pre-wrap" : "whitespace-pre",
            )}
          >
            {tokens && tokens.length > 0
              ? (() => {
                  let offset = 0;
                  return tokens.map((tok) => {
                    const tokenKey = `${lineNo}-${offset}-${tok.text.length}`;
                    offset += tok.text.length;
                    return tok.color ? (
                      <span key={tokenKey} style={{ color: tok.color }}>
                        {tok.text}
                      </span>
                    ) : (
                      <React.Fragment key={tokenKey}>{tok.text || " "}</React.Fragment>
                    );
                  });
                })()
              : line || " "}
          </span>
        </div>
      );
    };

    const panelId = `${tabId}-panel`;
    const activeTabDomId = current ? `${tabId}-tab-${current.id}` : undefined;

    return (
      <div
        ref={ref}
        className={toneCn(
          "tone-code-surface overflow-hidden rounded-[var(--tone-radius-xl)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]",
          className,
        )}
      >
        <div className="flex items-center justify-between gap-2 border-b border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-2.5 py-1.5">
          <LayoutGroup id={tabId}>
            {/* biome-ignore lint/a11y/useAriaPropsSupportedByRole: aria-label is only set when role="tablist" is active */}
            <div
              role={hasMultipleTabs ? "tablist" : undefined}
              aria-label={hasMultipleTabs ? (isZh ? "代码标签页" : "Code tabs") : undefined}
              className="tone-no-scrollbar flex items-center gap-1 overflow-x-auto py-0.5"
            >
              {resolvedTabs.map((tab, idx) => {
                const active = tab.id === current?.id;
                return (
                  // biome-ignore lint/a11y/useAriaPropsSupportedByRole: aria-selected is only set when role="tab" is active
                  <button
                    key={tab.id}
                    ref={(el) => {
                      tabButtonRefs.current[idx] = el;
                    }}
                    id={`${tabId}-tab-${tab.id}`}
                    type="button"
                    role={hasMultipleTabs ? "tab" : undefined}
                    aria-selected={hasMultipleTabs ? active : undefined}
                    aria-controls={hasMultipleTabs ? panelId : undefined}
                    tabIndex={hasMultipleTabs ? (active ? 0 : -1) : 0}
                    onKeyDown={
                      hasMultipleTabs
                        ? (e) => {
                            const total = resolvedTabs.length;
                            let nextIdx: number | null = null;
                            if (e.key === "ArrowRight") nextIdx = (idx + 1) % total;
                            else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + total) % total;
                            else if (e.key === "Home") nextIdx = 0;
                            else if (e.key === "End") nextIdx = total - 1;
                            if (nextIdx !== null) {
                              e.preventDefault();
                              selectTabByIndex(nextIdx);
                              tabButtonRefs.current[nextIdx]?.focus();
                            }
                          }
                        : undefined
                    }
                    onClick={() => selectTabByIndex(idx)}
                    className={toneCn(
                      "tone-pressable tone-focus relative cursor-pointer rounded-[var(--tone-radius-sm)] px-2 py-1 text-[length:var(--tone-text-sm)] font-medium whitespace-nowrap",
                      active
                        ? "text-[var(--tone-ink)]"
                        : "text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]",
                    )}
                  >
                    {active && (
                      <motion.span
                        layoutId={`${tabId}-pill`}
                        transition={resolveToneTransition(TONE_SPRING_SNAPPY, motionMode)}
                        style={{ borderRadius: 6 }}
                        className="pointer-events-none absolute inset-0 border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] shadow-[var(--tone-shadow-xs)]"
                      />
                    )}
                    <span className="relative z-10">{tab.label}</span>
                  </button>
                );
              })}
            </div>
          </LayoutGroup>
          <div className="flex shrink-0 items-center gap-1">
            {showWrapToggle && (
              <button
                type="button"
                aria-pressed={wrapped}
                aria-label={isZh ? "切换自动换行" : "Toggle line wrap"}
                title={isZh ? "切换自动换行" : "Toggle line wrap"}
                onClick={() => setWrapped((v) => !v)}
                className={toneCn(
                  "tone-focus inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-[var(--tone-radius-sm)] transition-colors",
                  wrapped
                    ? "bg-[var(--tone-bg-selected)] text-[var(--tone-ink)]"
                    : "text-[var(--tone-ink-faint)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]",
                )}
              >
                <WrapText size={13} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              </button>
            )}
            {current && (
              <ToneCopyButton
                value={current.code}
                label={isZh ? "复制" : "Copy"}
                copiedLabel={isZh ? "已复制" : "Copied"}
                variant="ghost"
                size="sm"
              />
            )}
          </div>
        </div>

        <ToneTransitionPanel activeKey={current?.id ?? "empty"} direction={tabDirection}>
          {/* biome-ignore lint/a11y/useAriaPropsSupportedByRole: aria-labelledby is only set when role="tabpanel" is active */}
          <div
            id={hasMultipleTabs ? panelId : undefined}
            role={hasMultipleTabs ? "tabpanel" : undefined}
            aria-labelledby={hasMultipleTabs ? activeTabDomId : undefined}
            className="relative"
          >
            <pre
              style={{ fontFamily: "var(--tone-font-mono)" }}
              className={toneCn(
                "tone-scrollbar py-3 text-[length:var(--tone-text-sm)] leading-[1.68] text-[var(--tone-ink)]",
                wrapped ? "overflow-x-hidden" : "overflow-x-auto",
              )}
            >
              <code>
                {headLines.map((line, i) => renderCodeLine(line, i))}
                {canCollapse && overflowLines.length > 0 && (
                  <ToneCollapse open={expanded}>
                    {overflowLines.map((line, i) => renderCodeLine(line, collapseLimit + i))}
                  </ToneCollapse>
                )}
              </code>
            </pre>
            {canCollapse && (
              <div
                aria-hidden="true"
                className={toneCn(
                  "pointer-events-none absolute inset-x-0 bottom-0 h-12 bg-gradient-to-t from-[var(--tone-bg-surface)] to-transparent transition-opacity duration-[var(--tone-dur-control)]",
                  expanded ? "opacity-0" : "opacity-100",
                )}
              />
            )}
          </div>
          {canCollapse && (
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => setExpanded((v) => !v)}
              className="tone-focus flex w-full cursor-pointer items-center justify-center gap-1.5 border-t border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-3 py-1.5 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink-muted)] transition-colors hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
            >
              <ChevronDown
                size={13}
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
                className={toneCn(
                  "transition-transform duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)]",
                  expanded && "rotate-180",
                )}
              />
              <span>
                {expanded
                  ? isZh
                    ? "收起代码"
                    : "Collapse code"
                  : isZh
                    ? `展开全部 ${lines.length} 行`
                    : `Show all ${lines.length} lines`}
              </span>
            </button>
          )}
        </ToneTransitionPanel>
      </div>
    );
  },
);

ToneCodeBlock.displayName = "ToneCodeBlock";

export const CodeBlock = ToneCodeBlock;
export type CodeTab = ToneCodeTab;
export type CodeBlockProps = ToneCodeBlockProps;
export type CodeLanguage = ToneCodeLanguage;
