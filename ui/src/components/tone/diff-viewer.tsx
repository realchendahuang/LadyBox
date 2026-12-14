"use client";

import { Check, FileCode, FileDiff, FileText, RotateCcw, UnfoldVertical, X } from "lucide-react";
import { LayoutGroup, motion } from "motion/react";
import * as React from "react";
import { resolveToneTransition, TONE_SPRING_SNAPPY } from "../../motion";
import { ToneBadge } from "./badge";
import { ToneButton } from "./button";
import { TONE_ICON_STROKE } from "./icon";
import { triggerToneHaptic, useToneLocale, useToneMotionMode } from "./portal";
import { ToneSegmentedControl } from "./segmented-control";
import { type ToneLocale, toneCn, triggerToneSound } from "./utils";

export interface ToneDiffLine {
  kind: "context" | "add" | "del";
  oldLine?: number;
  newLine?: number;
  content: string;
}

export interface ToneDiffHunk {
  id: string;
  header: string;
  lines: ReadonlyArray<ToneDiffLine>;
  decision?: "pending" | "accepted" | "rejected";
}

export interface ToneDiffFile {
  id: string;
  filename: string;
  language?: string;
  hunks: ReadonlyArray<ToneDiffHunk>;
}

export interface ToneDiffViewerProps {
  /** Single-file filename (optional when `files` is provided) */
  filename?: string;
  language?: string;
  /** Single-file hunks (optional when `files` is provided) */
  hunks?: ReadonlyArray<ToneDiffHunk>;
  /** Multi-file diff tabs; when provided, overrides single-file `filename`/`hunks` */
  files?: ReadonlyArray<ToneDiffFile>;
  /** Controlled active file id in multi-file mode */
  activeFileId?: string;
  /** Called when the user switches files in multi-file mode */
  onActiveFileChange?: (id: string) => void;
  /** Consecutive context line threshold before folding middle rows (default `6`, `0` disables folding) */
  collapseThreshold?: number;
  viewMode?: "unified" | "split";
  defaultViewMode?: "unified" | "split";
  onViewModeChange?: (mode: "unified" | "split") => void;
  onDecision?: (hunkId: string, decision: "accepted" | "rejected" | "pending") => void;
  /** Optional raw before/after text to auto-generate line diff hunks. */
  oldCode?: string;
  newCode?: string;
  onApplyAll?: () => void;
  locale?: ToneLocale;
  className?: string;
}

interface WordDiffSegment {
  text: string;
  changed: boolean;
}

interface RawEditOp {
  kind: "context" | "add" | "del";
  oldLine?: number;
  newLine?: number;
  content: string;
}

function splitBufferLines(text: string): string[] {
  if (text === "") return [];
  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

/**
 * Pure TypeScript LCS line diff generator producing unified `ToneDiffHunk[]` with context windows.
 * Handles common prefix/suffix trimming first so typical edits stay fast and memory-bounded.
 */
function computeLineOps(oldLines: string[], newLines: string[]): RawEditOp[] {
  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const ops: RawEditOp[] = [];
  for (let i = 0; i < prefix; i += 1) {
    ops.push({ kind: "context", oldLine: i + 1, newLine: i + 1, content: oldLines[i] ?? "" });
  }

  const midOld = oldLines.slice(prefix, oldLines.length - suffix);
  const midNew = newLines.slice(prefix, newLines.length - suffix);
  const m = midOld.length;
  const n = midNew.length;

  if (m === 0 && n === 0) {
    // identical
  } else if (m * n > 250_000) {
    // Guardrail for massive buffers: emit deletions followed by additions without quadratic DP.
    for (let i = 0; i < m; i += 1) {
      ops.push({ kind: "del", oldLine: prefix + i + 1, content: midOld[i] ?? "" });
    }
    for (let j = 0; j < n; j += 1) {
      ops.push({ kind: "add", newLine: prefix + j + 1, content: midNew[j] ?? "" });
    }
  } else {
    const dp: Int32Array[] = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
    for (let i = m - 1; i >= 0; i -= 1) {
      const row = dp[i];
      const nextRow = dp[i + 1];
      if (!row || !nextRow) continue;
      for (let j = n - 1; j >= 0; j -= 1) {
        if (midOld[i] === midNew[j]) {
          row[j] = (nextRow[j + 1] ?? 0) + 1;
        } else {
          const down = nextRow[j] ?? 0;
          const right = row[j + 1] ?? 0;
          row[j] = Math.max(down, right);
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midOld[i] === midNew[j]) {
        ops.push({
          kind: "context",
          oldLine: prefix + i + 1,
          newLine: prefix + j + 1,
          content: midOld[i] ?? "",
        });
        i += 1;
        j += 1;
      } else if ((dp[i + 1]?.[j] ?? 0) >= (dp[i]?.[j + 1] ?? 0)) {
        ops.push({ kind: "del", oldLine: prefix + i + 1, content: midOld[i] ?? "" });
        i += 1;
      } else {
        ops.push({ kind: "add", newLine: prefix + j + 1, content: midNew[j] ?? "" });
        j += 1;
      }
    }
    while (i < m) {
      ops.push({ kind: "del", oldLine: prefix + i + 1, content: midOld[i] ?? "" });
      i += 1;
    }
    while (j < n) {
      ops.push({ kind: "add", newLine: prefix + j + 1, content: midNew[j] ?? "" });
      j += 1;
    }
  }

  const tailOldStart = oldLines.length - suffix;
  const tailNewStart = newLines.length - suffix;
  for (let k = 0; k < suffix; k += 1) {
    ops.push({
      kind: "context",
      oldLine: tailOldStart + k + 1,
      newLine: tailNewStart + k + 1,
      content: oldLines[tailOldStart + k] ?? "",
    });
  }

  return ops;
}

/**
 * Generates structured `ToneDiffHunk[]` from two raw text buffers using zero-dependency LCS diff.
 */
export function createToneDiffHunks(
  oldCode: string,
  newCode: string,
  options?: { filename?: string; context?: number },
): ToneDiffHunk[] {
  void options?.filename;
  const ctx = Math.max(0, options?.context ?? 3);
  const oldLines = splitBufferLines(oldCode);
  const newLines = splitBufferLines(newCode);
  const ops = computeLineOps(oldLines, newLines);

  const changeIndices: number[] = [];
  for (let idx = 0; idx < ops.length; idx += 1) {
    if (ops[idx]?.kind !== "context") changeIndices.push(idx);
  }
  if (changeIndices.length === 0) return [];

  const ranges: Array<{ start: number; end: number }> = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - ctx);
    const end = Math.min(ops.length - 1, idx + ctx);
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev.end + 1) {
      prev.end = Math.max(prev.end, end);
    } else {
      ranges.push({ start, end });
    }
  }

  return ranges.map((range, hIdx) => {
    const slice = ops.slice(range.start, range.end + 1);
    let oldCount = 0;
    let newCount = 0;
    let oldStart: number | undefined;
    let newStart: number | undefined;

    for (const op of slice) {
      if (op.kind !== "add") {
        oldCount += 1;
        if (oldStart === undefined && op.oldLine !== undefined) oldStart = op.oldLine;
      }
      if (op.kind !== "del") {
        newCount += 1;
        if (newStart === undefined && op.newLine !== undefined) newStart = op.newLine;
      }
    }

    const resolvedOldStart = oldStart ?? 1;
    const resolvedNewStart = newStart ?? 1;

    return {
      id: `hunk-${hIdx + 1}`,
      header: `@@ -${resolvedOldStart},${oldCount} +${resolvedNewStart},${newCount} @@`,
      lines: slice,
    };
  });
}

function tokenizeWordsWithSpace(text: string): string[] {
  if (!text) return [];
  return text.match(/\s+|[A-Za-z0-9_]+|[^A-Za-z0-9_\s]/g) ?? [text];
}

function pushWordSeg(arr: WordDiffSegment[], text: string, changed: boolean) {
  if (!text) return;
  const last = arr[arr.length - 1];
  if (last && last.changed === changed) {
    last.text += text;
  } else {
    arr.push({ text, changed });
  }
}

function computeWordDiffPair(
  oldText: string,
  newText: string,
): { oldSegs: WordDiffSegment[]; newSegs: WordDiffSegment[] } {
  if (oldText === newText) {
    return {
      oldSegs: [{ text: oldText, changed: false }],
      newSegs: [{ text: newText, changed: false }],
    };
  }
  const a = tokenizeWordsWithSpace(oldText);
  const b = tokenizeWordsWithSpace(newText);
  const m = a.length;
  const n = b.length;
  if (m * n > 16_000) {
    return {
      oldSegs: [{ text: oldText, changed: false }],
      newSegs: [{ text: newText, changed: false }],
    };
  }

  const dp: Int32Array[] = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
  for (let i = m - 1; i >= 0; i -= 1) {
    const row = dp[i];
    const nextRow = dp[i + 1];
    if (!row || !nextRow) continue;
    for (let j = n - 1; j >= 0; j -= 1) {
      if (a[i] === b[j]) row[j] = (nextRow[j + 1] ?? 0) + 1;
      else row[j] = Math.max(nextRow[j] ?? 0, row[j + 1] ?? 0);
    }
  }

  const oldSegs: WordDiffSegment[] = [];
  const newSegs: WordDiffSegment[] = [];
  let hasShared = false;
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    const tokA = a[i] ?? "";
    const tokB = b[j] ?? "";
    if (tokA === tokB) {
      if (tokA.trim().length > 0) hasShared = true;
      pushWordSeg(oldSegs, tokA, false);
      pushWordSeg(newSegs, tokB, false);
      i += 1;
      j += 1;
    } else if ((dp[i + 1]?.[j] ?? 0) >= (dp[i]?.[j + 1] ?? 0)) {
      pushWordSeg(oldSegs, tokA, true);
      i += 1;
    } else {
      pushWordSeg(newSegs, tokB, true);
      j += 1;
    }
  }
  while (i < m) {
    pushWordSeg(oldSegs, a[i] ?? "", true);
    i += 1;
  }
  while (j < n) {
    pushWordSeg(newSegs, b[j] ?? "", true);
    j += 1;
  }

  if (!hasShared) {
    return {
      oldSegs: [{ text: oldText, changed: false }],
      newSegs: [{ text: newText, changed: false }],
    };
  }
  return {
    oldSegs: oldSegs.length > 0 ? oldSegs : [{ text: "", changed: false }],
    newSegs: newSegs.length > 0 ? newSegs : [{ text: "", changed: false }],
  };
}

function computeInlineDiffMap(lines: ReadonlyArray<ToneDiffLine>): Map<number, WordDiffSegment[]> {
  const segMap = new Map<number, WordDiffSegment[]>();
  let i = 0;
  while (i < lines.length) {
    if (lines[i]?.kind === "context") {
      i += 1;
      continue;
    }
    const delIndices: number[] = [];
    const addIndices: number[] = [];
    while (i < lines.length && lines[i]?.kind !== "context") {
      if (lines[i]?.kind === "del") delIndices.push(i);
      else addIndices.push(i);
      i += 1;
    }
    const pairCount = Math.min(delIndices.length, addIndices.length);
    for (let k = 0; k < pairCount; k += 1) {
      const delIdx = delIndices[k];
      const addIdx = addIndices[k];
      if (delIdx === undefined || addIdx === undefined) continue;
      const delLine = lines[delIdx];
      const addLine = lines[addIdx];
      if (!delLine || !addLine) continue;
      const { oldSegs, newSegs } = computeWordDiffPair(delLine.content, addLine.content);
      segMap.set(delIdx, oldSegs);
      segMap.set(addIdx, newSegs);
    }
  }
  return segMap;
}

type UnifiedDiffEntry =
  | { type: "line"; line: ToneDiffLine; lineIndex: number }
  | { type: "collapsed"; collapseKey: string; count: number };

function buildUnifiedDisplayEntries(
  lines: ReadonlyArray<ToneDiffLine>,
  hunkKey: string,
  collapseThreshold: number,
  expandedKeys: ReadonlySet<string>,
): UnifiedDiffEntry[] {
  const entries: UnifiedDiffEntry[] = [];
  if (collapseThreshold <= 0) {
    lines.forEach((line, idx) => {
      entries.push({ type: "line", line, lineIndex: idx });
    });
    return entries;
  }

  let i = 0;
  while (i < lines.length) {
    const curLine = lines[i];
    if (!curLine) break;
    if (curLine.kind !== "context") {
      entries.push({ type: "line", line: curLine, lineIndex: i });
      i += 1;
      continue;
    }
    const runStart = i;
    while (i < lines.length && lines[i]?.kind === "context") {
      i += 1;
    }
    const runEnd = i;
    const runLen = runEnd - runStart;
    const collapseKey = `${hunkKey}::ctx::${runStart}`;
    if (runLen >= collapseThreshold && !expandedKeys.has(collapseKey)) {
      const keepHead = runStart === 0 ? 0 : 2;
      const keepTail = runEnd === lines.length ? 0 : 2;
      const hiddenStart = runStart + keepHead;
      const hiddenEnd = runEnd - keepTail;
      const hiddenCount = hiddenEnd - hiddenStart;
      if (hiddenCount >= 2) {
        for (let k = runStart; k < hiddenStart; k += 1) {
          const line = lines[k];
          if (line) entries.push({ type: "line", line, lineIndex: k });
        }
        entries.push({ type: "collapsed", collapseKey, count: hiddenCount });
        for (let k = hiddenEnd; k < runEnd; k += 1) {
          const line = lines[k];
          if (line) entries.push({ type: "line", line, lineIndex: k });
        }
        continue;
      }
    }
    for (let k = runStart; k < runEnd; k += 1) {
      const line = lines[k];
      if (line) entries.push({ type: "line", line, lineIndex: k });
    }
  }
  return entries;
}

type SplitDiffEntry =
  | {
      type: "row";
      rowKey: string;
      left: ToneDiffLine | null;
      leftSegments?: WordDiffSegment[];
      right: ToneDiffLine | null;
      rightSegments?: WordDiffSegment[];
    }
  | { type: "collapsed"; collapseKey: string; count: number };

function buildSplitRows(
  lines: ReadonlyArray<ToneDiffLine>,
  hunkKey: string,
  collapseThreshold: number,
  expandedKeys: ReadonlySet<string>,
  segMap: Map<number, WordDiffSegment[]>,
): SplitDiffEntry[] {
  const entries: SplitDiffEntry[] = [];
  let i = 0;
  while (i < lines.length) {
    const cur = lines[i];
    if (!cur) break;
    if (cur.kind === "context") {
      const runStart = i;
      while (i < lines.length && lines[i]?.kind === "context") {
        i += 1;
      }
      const runEnd = i;
      const runLen = runEnd - runStart;
      const collapseKey = `${hunkKey}::ctx::${runStart}`;
      if (collapseThreshold > 0 && runLen >= collapseThreshold && !expandedKeys.has(collapseKey)) {
        const keepHead = runStart === 0 ? 0 : 2;
        const keepTail = runEnd === lines.length ? 0 : 2;
        const hiddenStart = runStart + keepHead;
        const hiddenEnd = runEnd - keepTail;
        const hiddenCount = hiddenEnd - hiddenStart;
        if (hiddenCount >= 2) {
          for (let k = runStart; k < hiddenStart; k += 1) {
            const line = lines[k];
            if (line) {
              entries.push({
                type: "row",
                rowKey: `${hunkKey}::ctx-h::${k}`,
                left: line,
                right: line,
              });
            }
          }
          entries.push({ type: "collapsed", collapseKey, count: hiddenCount });
          for (let k = hiddenEnd; k < runEnd; k += 1) {
            const line = lines[k];
            if (line) {
              entries.push({
                type: "row",
                rowKey: `${hunkKey}::ctx-t::${k}`,
                left: line,
                right: line,
              });
            }
          }
          continue;
        }
      }
      for (let k = runStart; k < runEnd; k += 1) {
        const line = lines[k];
        if (line) {
          entries.push({
            type: "row",
            rowKey: `${hunkKey}::ctx::${k}`,
            left: line,
            right: line,
          });
        }
      }
      continue;
    }

    const dels: Array<{ line: ToneDiffLine; idx: number }> = [];
    const adds: Array<{ line: ToneDiffLine; idx: number }> = [];
    while (i < lines.length) {
      const line = lines[i];
      if (!line || line.kind === "context") break;
      if (line.kind === "del") dels.push({ line, idx: i });
      else adds.push({ line, idx: i });
      i += 1;
    }
    const count = Math.max(dels.length, adds.length);
    for (let j = 0; j < count; j += 1) {
      const leftItem = dels[j] ?? null;
      const rightItem = adds[j] ?? null;
      entries.push({
        type: "row",
        rowKey: `${hunkKey}::chg::${leftItem?.idx ?? "x"}::${rightItem?.idx ?? "x"}`,
        left: leftItem?.line ?? null,
        leftSegments: leftItem ? segMap.get(leftItem.idx) : undefined,
        right: rightItem?.line ?? null,
        rightSegments: rightItem ? segMap.get(rightItem.idx) : undefined,
      });
    }
  }
  return entries;
}

function renderDiffLineContent(
  content: string,
  kind: "context" | "add" | "del",
  segments?: WordDiffSegment[],
): React.ReactNode {
  if (!segments || kind === "context") return content;
  let offset = 0;
  return segments.map((seg) => {
    const segKey = `${kind}-${offset}-${seg.changed ? "c" : "u"}-${seg.text.length}`;
    offset += seg.text.length;
    return seg.changed ? (
      <mark
        key={segKey}
        style={{
          backgroundColor:
            kind === "add"
              ? "color-mix(in srgb, var(--tone-success) 24%, transparent)"
              : "color-mix(in srgb, var(--tone-danger) 24%, transparent)",
          color: kind === "add" ? "var(--tone-success-ink)" : "var(--tone-danger-ink)",
        }}
        className="rounded-[2px] px-0.5 text-inherit"
      >
        {seg.text}
      </mark>
    ) : (
      <React.Fragment key={segKey}>{seg.text}</React.Fragment>
    );
  });
}

function renderDiffFileIcon(filename: string) {
  const lower = filename.toLowerCase();
  if (/\.(diff|patch)$/.test(lower)) {
    return (
      <FileDiff
        size={14}
        strokeWidth={TONE_ICON_STROKE}
        absoluteStrokeWidth
        aria-hidden="true"
        className="relative z-10 shrink-0 text-[var(--tone-ink-muted)]"
      />
    );
  }
  if (/\.(ts|tsx|js|jsx|json|yaml|yml|toml|go|rs|py|sh|css|html|conf)$/.test(lower)) {
    return (
      <FileCode
        size={14}
        strokeWidth={TONE_ICON_STROKE}
        absoluteStrokeWidth
        aria-hidden="true"
        className="relative z-10 shrink-0 text-[var(--tone-ink-muted)]"
      />
    );
  }
  return (
    <FileText
      size={14}
      strokeWidth={TONE_ICON_STROKE}
      absoluteStrokeWidth
      aria-hidden="true"
      className="relative z-10 shrink-0 text-[var(--tone-ink-muted)]"
    />
  );
}

function countFileDiffStats(hunks: ReadonlyArray<ToneDiffHunk>): { adds: number; dels: number } {
  let adds = 0;
  let dels = 0;
  for (const h of hunks) {
    for (const l of h.lines) {
      if (l.kind === "add") adds += 1;
      else if (l.kind === "del") dels += 1;
    }
  }
  return { adds, dels };
}

export function ToneDiffViewer({
  filename,
  language,
  hunks,
  oldCode,
  newCode,
  files,
  activeFileId: controlledFileId,
  onActiveFileChange,
  collapseThreshold = 6,
  viewMode: controlledMode,
  defaultViewMode = "unified",
  onViewModeChange,
  onDecision,
  onApplyAll,
  locale: localeProp,
  className = "",
}: ToneDiffViewerProps) {
  const isZh = useToneLocale(localeProp) === "zh";
  const motionMode = useToneMotionMode();
  const diffTabsId = React.useId();
  const [internalMode, setInternalMode] = React.useState<"unified" | "split">(defaultViewMode);
  const [internalDecisions, setInternalDecisions] = React.useState<
    Record<string, "pending" | "accepted" | "rejected">
  >({});
  const [internalFileId, setInternalFileId] = React.useState<string>(() => files?.[0]?.id ?? "");
  const [expandedContexts, setExpandedContexts] = React.useState<Set<string>>(() => new Set());

  const computedHunks = React.useMemo(() => {
    if (hunks && hunks.length > 0) return hunks;
    if (oldCode !== undefined && newCode !== undefined) {
      return createToneDiffHunks(oldCode, newCode, { filename });
    }
    return hunks ?? [];
  }, [hunks, oldCode, newCode, filename]);

  const hasMultiFiles = Boolean(files && files.length > 0);
  const activeFile: ToneDiffFile = React.useMemo(() => {
    const firstFile = files?.[0];
    if (files && firstFile) {
      const targetId = controlledFileId ?? internalFileId;
      return files.find((f) => f.id === targetId) ?? firstFile;
    }
    return {
      id: "__single__",
      filename: filename ?? "untitled",
      language,
      hunks: computedHunks,
    };
  }, [files, controlledFileId, internalFileId, filename, language, computedHunks]);

  const activeHunks = activeFile.hunks;

  const selectFile = (id: string) => {
    if (controlledFileId === undefined) setInternalFileId(id);
    triggerToneHaptic("selection");
    triggerToneSound("tick");
    onActiveFileChange?.(id);
  };

  const mode = controlledMode ?? internalMode;
  const setMode = (next: "unified" | "split") => {
    if (!controlledMode) setInternalMode(next);
    onViewModeChange?.(next);
  };

  const decisionKey = (hunkId: string) => `${activeFile.id}::${hunkId}`;

  const getDecision = (hunk: ToneDiffHunk): "pending" | "accepted" | "rejected" =>
    hunk.decision ?? internalDecisions[decisionKey(hunk.id)] ?? "pending";

  const handleDecision = (hunkId: string, decision: "accepted" | "rejected" | "pending") => {
    setInternalDecisions((prev) => ({ ...prev, [decisionKey(hunkId)]: decision }));
    onDecision?.(hunkId, decision);
  };

  const expandContextBlock = (key: string) => {
    triggerToneHaptic("selection");
    triggerToneSound("tick");
    setExpandedContexts((prev) => {
      const next = new Set(prev);
      next.add(key);
      return next;
    });
  };

  const stats = React.useMemo(() => countFileDiffStats(activeHunks), [activeHunks]);
  const pendingCount = activeHunks.filter((h) => getDecision(h) === "pending").length;

  return (
    <div
      className={toneCn(
        "overflow-hidden rounded-[var(--tone-radius-xl)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]",
        className,
      )}
    >
      {hasMultiFiles && files && files.length > 1 && (
        <LayoutGroup id={diffTabsId}>
          <div
            role="tablist"
            aria-label={isZh ? "变更文件列表" : "Changed files"}
            className="tone-scrollbar flex items-center gap-1 overflow-x-auto border-b border-[var(--tone-border)] bg-[var(--tone-bg-recessed)] px-2.5 py-1.5"
          >
            {files.map((file) => {
              const isActive = file.id === activeFile.id;
              const fileStats = countFileDiffStats(file.hunks);
              const shortName = file.filename.split("/").pop() ?? file.filename;
              return (
                <button
                  key={file.id}
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  title={file.filename}
                  onClick={() => selectFile(file.id)}
                  style={{ fontFamily: "var(--tone-font-mono)", fontSize: "var(--tone-text-sm)" }}
                  className={toneCn(
                    "tone-focus relative inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-[var(--tone-radius-md)] px-2.5 py-1 transition-colors duration-[var(--tone-dur-micro)]",
                    isActive
                      ? "font-semibold text-[var(--tone-ink)]"
                      : "text-[var(--tone-ink-muted)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]",
                  )}
                >
                  {isActive && (
                    <motion.span
                      layoutId={`${diffTabsId}-file-pill`}
                      transition={resolveToneTransition(TONE_SPRING_SNAPPY, motionMode)}
                      style={{ borderRadius: 8 }}
                      className="pointer-events-none absolute inset-0 border border-[var(--tone-border-control)] bg-[var(--tone-bg-surface)] shadow-[var(--tone-shadow-xs)]"
                    />
                  )}
                  {renderDiffFileIcon(shortName)}
                  <span className="relative z-10 max-w-[160px] truncate">{shortName}</span>
                  <span
                    style={{ fontSize: "var(--tone-text-sm)" }}
                    className="tone-tabular relative z-10 inline-flex items-center gap-1"
                  >
                    <span style={{ color: "var(--tone-success-ink)" }}>+{fileStats.adds}</span>
                    <span style={{ color: "var(--tone-danger-ink)" }}>-{fileStats.dels}</span>
                  </span>
                </button>
              );
            })}
          </div>
        </LayoutGroup>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-3.5 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          {renderDiffFileIcon(activeFile.filename.split("/").pop() ?? activeFile.filename)}
          <code
            style={{ fontFamily: "var(--tone-font-mono)", fontSize: "var(--tone-text-sm)" }}
            className="truncate font-semibold text-[var(--tone-ink)]"
          >
            {activeFile.filename}
          </code>
          {activeFile.language && <ToneBadge tone="outline">{activeFile.language}</ToneBadge>}
          <span
            style={{ fontFamily: "var(--tone-font-mono)", fontSize: "var(--tone-text-sm)" }}
            className="tone-tabular inline-flex shrink-0 items-center gap-1.5"
          >
            <span style={{ color: "var(--tone-success-ink)" }}>+{stats.adds}</span>
            <span style={{ color: "var(--tone-danger-ink)" }}>-{stats.dels}</span>
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <ToneSegmentedControl<"unified" | "split">
            ariaLabel={isZh ? "差异视图模式" : "Diff view mode"}
            size="sm"
            value={mode}
            onChange={setMode}
            options={[
              { value: "unified", label: isZh ? "单栏" : "Unified" },
              { value: "split", label: isZh ? "双栏对比" : "Side-by-Side" },
            ]}
          />
          {pendingCount > 0 && (
            <ToneButton
              variant="primary"
              size="sm"
              onClick={() => {
                activeHunks.forEach((h) => {
                  if (getDecision(h) === "pending") handleDecision(h.id, "accepted");
                });
                onApplyAll?.();
              }}
            >
              <Check size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              <span>{isZh ? "全部接受" : "Accept all"}</span>
            </ToneButton>
          )}
        </div>
      </div>

      <div className="divide-y divide-[var(--tone-border)]">
        {activeHunks.map((hunk) => {
          const decision = getDecision(hunk);
          const hunkKey = `${activeFile.id}::${hunk.id}`;
          const segMap = computeInlineDiffMap(hunk.lines);
          const unifiedEntries =
            mode === "unified"
              ? buildUnifiedDisplayEntries(hunk.lines, hunkKey, collapseThreshold, expandedContexts)
              : [];
          const splitRows =
            mode === "split"
              ? buildSplitRows(hunk.lines, hunkKey, collapseThreshold, expandedContexts, segMap)
              : [];

          return (
            <div key={hunkKey} className="min-w-0">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--tone-border-subtle)] bg-[var(--tone-bg-recessed)] px-3.5 py-1.5">
                <code
                  style={{ fontFamily: "var(--tone-font-mono)", fontSize: "var(--tone-text-sm)" }}
                  className="truncate text-[var(--tone-ink-muted)]"
                >
                  {hunk.header}
                </code>

                <div className="flex shrink-0 items-center gap-1.5">
                  {decision === "pending" ? (
                    <>
                      <ToneButton
                        variant="outline"
                        size="sm"
                        onClick={() => handleDecision(hunk.id, "rejected")}
                      >
                        <X size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                        <span>{isZh ? "拒绝" : "Reject"}</span>
                      </ToneButton>
                      <ToneButton
                        variant="primary"
                        size="sm"
                        onClick={() => handleDecision(hunk.id, "accepted")}
                      >
                        <Check size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                        <span>{isZh ? "接受" : "Accept"}</span>
                      </ToneButton>
                    </>
                  ) : (
                    <div className="inline-flex items-center gap-2">
                      <ToneBadge
                        variant="plain"
                        tone={decision === "accepted" ? "success" : "danger"}
                        dot
                      >
                        {decision === "accepted"
                          ? isZh
                            ? "已接受"
                            : "Accepted"
                          : isZh
                            ? "已拒绝"
                            : "Rejected"}
                      </ToneBadge>
                      <ToneButton
                        variant="ghost"
                        size="sm"
                        onClick={() => handleDecision(hunk.id, "pending")}
                      >
                        <RotateCcw size={11} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                        <span>{isZh ? "撤销" : "Undo"}</span>
                      </ToneButton>
                    </div>
                  )}
                </div>
              </div>

              <div
                style={{
                  fontFamily: "var(--tone-font-mono)",
                  fontSize: "var(--tone-text-sm)",
                  opacity: decision === "rejected" ? 0.52 : 1,
                }}
                className="tone-scrollbar overflow-x-auto transition-opacity duration-[var(--tone-dur-micro)]"
              >
                {mode === "unified" ? (
                  <div className="min-w-[460px]">
                    {unifiedEntries.map((entry) => {
                      if (entry.type === "collapsed") {
                        return (
                          <button
                            key={entry.collapseKey}
                            type="button"
                            onClick={() => expandContextBlock(entry.collapseKey)}
                            style={{ fontSize: "var(--tone-text-sm)" }}
                            className="tone-focus flex w-full cursor-pointer items-center justify-center gap-1.5 border-y border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-3 py-1 font-sans text-[var(--tone-ink-muted)] transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                          >
                            <UnfoldVertical
                              size={12}
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                            <span className="tone-tabular">
                              {isZh
                                ? `展开隐藏的 ${entry.count} 行上下文`
                                : `Expand ${entry.count} hidden lines`}
                            </span>
                          </button>
                        );
                      }

                      const { line, lineIndex } = entry;
                      const isAdd = line.kind === "add";
                      const isDel = line.kind === "del";
                      return (
                        <div
                          key={`line-${lineIndex}`}
                          style={{
                            backgroundColor: isAdd
                              ? "var(--tone-success-soft)"
                              : isDel
                                ? "var(--tone-danger-soft)"
                                : "transparent",
                            borderLeft: isAdd
                              ? "2px solid var(--tone-success)"
                              : isDel
                                ? "2px solid var(--tone-danger)"
                                : "2px solid transparent",
                          }}
                          className="grid grid-cols-[40px_40px_18px_minmax(0,1fr)] items-baseline px-2 py-0.5 leading-5"
                        >
                          <span className="tone-tabular pr-2 text-right text-[var(--tone-ink-faint)] select-none">
                            {line.oldLine ?? ""}
                          </span>
                          <span className="tone-tabular pr-2 text-right text-[var(--tone-ink-faint)] select-none">
                            {line.newLine ?? ""}
                          </span>
                          <span
                            className="font-semibold select-none"
                            style={{
                              color: isAdd
                                ? "var(--tone-success-ink)"
                                : isDel
                                  ? "var(--tone-danger-ink)"
                                  : "var(--tone-ink-faint)",
                            }}
                          >
                            {isAdd ? "+" : isDel ? "-" : " "}
                          </span>
                          <span className="whitespace-pre text-[var(--tone-ink)]">
                            {renderDiffLineContent(line.content, line.kind, segMap.get(lineIndex))}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <div className="min-w-[640px]">
                    {splitRows.map((row) => {
                      if (row.type === "collapsed") {
                        return (
                          <button
                            key={row.collapseKey}
                            type="button"
                            onClick={() => expandContextBlock(row.collapseKey)}
                            style={{ fontSize: "var(--tone-text-sm)" }}
                            className="tone-focus flex w-full cursor-pointer items-center justify-center gap-1.5 border-y border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-3 py-1 font-sans text-[var(--tone-ink-muted)] transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                          >
                            <UnfoldVertical
                              size={12}
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                            <span className="tone-tabular">
                              {isZh
                                ? `展开隐藏的 ${row.count} 行上下文`
                                : `Expand ${row.count} hidden lines`}
                            </span>
                          </button>
                        );
                      }

                      return (
                        <div
                          key={row.rowKey}
                          className="grid grid-cols-2 divide-x divide-[var(--tone-border-subtle)] leading-5"
                        >
                          <div
                            style={{
                              backgroundColor:
                                row.left?.kind === "del"
                                  ? "var(--tone-danger-soft)"
                                  : "transparent",
                            }}
                            className="grid grid-cols-[36px_16px_minmax(0,1fr)] items-baseline px-2 py-0.5"
                          >
                            <span className="tone-tabular pr-2 text-right text-[var(--tone-ink-faint)] select-none">
                              {row.left?.oldLine ?? ""}
                            </span>
                            <span
                              className="font-semibold select-none"
                              style={{
                                color:
                                  row.left?.kind === "del"
                                    ? "var(--tone-danger-ink)"
                                    : "var(--tone-ink-faint)",
                              }}
                            >
                              {row.left?.kind === "del" ? "-" : " "}
                            </span>
                            <span className="whitespace-pre text-[var(--tone-ink)]">
                              {row.left
                                ? renderDiffLineContent(
                                    row.left.content,
                                    row.left.kind,
                                    row.leftSegments,
                                  )
                                : ""}
                            </span>
                          </div>

                          <div
                            style={{
                              backgroundColor:
                                row.right?.kind === "add"
                                  ? "var(--tone-success-soft)"
                                  : "transparent",
                            }}
                            className="grid grid-cols-[36px_16px_minmax(0,1fr)] items-baseline px-2 py-0.5"
                          >
                            <span className="tone-tabular pr-2 text-right text-[var(--tone-ink-faint)] select-none">
                              {row.right?.newLine ?? ""}
                            </span>
                            <span
                              className="font-semibold select-none"
                              style={{
                                color:
                                  row.right?.kind === "add"
                                    ? "var(--tone-success-ink)"
                                    : "var(--tone-ink-faint)",
                              }}
                            >
                              {row.right?.kind === "add" ? "+" : " "}
                            </span>
                            <span className="whitespace-pre text-[var(--tone-ink)]">
                              {row.right
                                ? renderDiffLineContent(
                                    row.right.content,
                                    row.right.kind,
                                    row.rightSegments,
                                  )
                                : ""}
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export const DiffViewer = ToneDiffViewer;
export type DiffLine = ToneDiffLine;
export type DiffHunk = ToneDiffHunk;
export type DiffFile = ToneDiffFile;
export type DiffViewerProps = ToneDiffViewerProps;
