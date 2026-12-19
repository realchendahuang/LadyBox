import {
  ChevronDown,
  ChevronRight,
  GitBranch,
  LoaderCircle,
  RefreshCw,
  RotateCcw,
  X,
} from "lucide-react";
import { memo, useEffect, useState } from "react";
import {
  createToneDiffHunks,
  ToneAlert,
  ToneBadge,
  type ToneBadgeTone,
  ToneButton,
  ToneConfirmDialog,
  type ToneDiffHunk,
  type ToneDiffLine,
  ToneDiffViewer,
  ToneEmptyState,
  ToneProgressiveBlur,
} from "../../components/tone";
import { MOTION_EASE, m } from "../../motion";
import type { IdeDiffFile, IdeDiffResponse } from "./useIdeWorkspace";

export interface IdeDiffDrawerProps {
  diff: IdeDiffResponse | null | undefined;
  loading?: boolean;
  error?: string;
  revertingPath?: string;
  onRefresh: () => void;
  onRevertFile: (path: string) => unknown;
  onClose: () => void;
}

function statusBadgeInfo(status: string): { code: string; tone: ToneBadgeTone } {
  const normalized = status.trim().toUpperCase();
  if (normalized.startsWith("A") || normalized === "??" || normalized === "UNTRACKED") {
    return {
      code: normalized === "??" ? "U" : "A",
      tone: "success",
    };
  }
  if (normalized.startsWith("D")) {
    return {
      code: "D",
      tone: "destructive",
    };
  }
  if (normalized.startsWith("R")) {
    return {
      code: "R",
      tone: "accent",
    };
  }
  return {
    code: "M",
    tone: "neutral",
  };
}

const UNIFIED_HUNK_RE = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/;

function parseUnifiedDiffToToneHunks(
  rawDiff: string | undefined,
  filename: string,
): ToneDiffHunk[] {
  if (!rawDiff?.trim()) return [];
  const rawLines = rawDiff.replace(/\r\n/g, "\n").split("\n");
  const filteredLines: string[] = [];
  for (const line of rawLines) {
    if (
      line.startsWith("diff --git") ||
      line.startsWith("index ") ||
      line.startsWith("--- ") ||
      line.startsWith("+++ ") ||
      line.startsWith("new file mode") ||
      line.startsWith("deleted file mode") ||
      line.startsWith("similarity index") ||
      line.startsWith("rename from ") ||
      line.startsWith("rename to ") ||
      line === "\\ No newline at end of file"
    ) {
      continue;
    }
    filteredLines.push(line);
  }

  while (filteredLines.length > 0 && filteredLines[filteredLines.length - 1] === "") {
    filteredLines.pop();
  }
  if (filteredLines.length === 0) return [];

  const hasHunkHeaders = filteredLines.some((line) => UNIFIED_HUNK_RE.test(line));
  if (!hasHunkHeaders) {
    const oldLines: string[] = [];
    const newLines: string[] = [];
    for (const line of filteredLines) {
      if (line.startsWith("+")) {
        newLines.push(line.slice(1));
      } else if (line.startsWith("-")) {
        oldLines.push(line.slice(1));
      } else {
        const content = line.startsWith(" ") ? line.slice(1) : line;
        oldLines.push(content);
        newLines.push(content);
      }
    }
    return createToneDiffHunks(oldLines.join("\n"), newLines.join("\n"), { filename });
  }

  const hunks: ToneDiffHunk[] = [];
  let currentHeader = "";
  let currentLines: ToneDiffLine[] = [];
  let oldLine = 1;
  let newLine = 1;

  const flush = () => {
    if (!currentHeader && currentLines.length === 0) return;
    hunks.push({
      id: `hunk-${hunks.length + 1}`,
      header: currentHeader || "@@ -1,1 +1,1 @@",
      lines: currentLines,
    });
    currentHeader = "";
    currentLines = [];
  };

  for (const line of filteredLines) {
    const match = UNIFIED_HUNK_RE.exec(line);
    if (match) {
      flush();
      currentHeader = line;
      oldLine = Math.max(1, Number.parseInt(match[1] ?? "1", 10) || 1);
      newLine = Math.max(1, Number.parseInt(match[2] ?? "1", 10) || 1);
      continue;
    }
    if (line.startsWith("+")) {
      currentLines.push({ kind: "add", newLine, content: line.slice(1) });
      newLine += 1;
    } else if (line.startsWith("-")) {
      currentLines.push({ kind: "del", oldLine, content: line.slice(1) });
      oldLine += 1;
    } else {
      const content = line.startsWith(" ") ? line.slice(1) : line;
      currentLines.push({ kind: "context", oldLine, newLine, content });
      oldLine += 1;
      newLine += 1;
    }
  }
  flush();
  return hunks;
}

export const IdeDiffDrawer = memo(function IdeDiffDrawer({
  diff,
  loading = false,
  error = "",
  revertingPath = "",
  onRefresh,
  onRevertFile,
  onClose,
}: IdeDiffDrawerProps) {
  const [collapsedFiles, setCollapsedFiles] = useState<Record<string, boolean>>({});
  const [confirmPath, setConfirmPath] = useState<string | null>(null);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        if (
          event.defaultPrevented ||
          document.querySelector('[role="dialog"], [role="alertdialog"], .settings-page')
        ) {
          return;
        }
        if (confirmPath) {
          event.preventDefault();
          setConfirmPath(null);
          return;
        }
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [confirmPath, onClose]);

  const files: readonly IdeDiffFile[] = diff?.files ?? [];

  return (
    <m.aside
      initial={{ opacity: 0, width: 0 }}
      animate={{ opacity: 1, width: 420 }}
      exit={{ opacity: 0, width: 0 }}
      transition={{ duration: 0.16, ease: MOTION_EASE }}
      aria-label="Git 改动抽屉"
      className="ide-diff-drawer flex min-h-0 max-w-[54%] flex-none flex-col overflow-hidden border-l border-[var(--tone-border)] bg-[var(--tone-bg-surface)]"
    >
      <div className="flex h-workbench-header min-h-workbench-header flex-none items-center justify-between gap-2 border-b border-[var(--tone-border-subtle)] bg-[var(--tone-bg-surface)] px-3 select-none">
        <div className="flex min-w-0 items-center gap-2">
          <GitBranch
            size={13}
            strokeWidth={1.5}
            className="shrink-0 text-[var(--tone-ink-muted)]"
            aria-hidden="true"
          />
          <span className="max-w-[130px] truncate font-mono text-xs font-medium text-[var(--tone-ink)]">
            {diff?.branch || "HEAD"}
          </span>
          {diff && diff.dirty_count > 0 && (
            <span className="tone-tabular inline-flex shrink-0 items-center gap-1.5 font-sans text-xs tabular-nums">
              <span className="text-[var(--tone-ink-muted)]">{diff.dirty_count} 文件</span>
              <span className="text-[var(--tone-success-ink)]">+{diff.insertions}</span>
              <span className="text-[var(--tone-danger-ink)]">-{diff.deletions}</span>
            </span>
          )}
        </div>
        <div className="flex flex-none items-center gap-1">
          <ToneButton
            variant="ghost"
            size="icon-sm"
            className="h-6 w-6 text-[var(--tone-ink-muted)]"
            onClick={onRefresh}
            disabled={loading}
            aria-label="刷新 Git 改动"
            title="刷新改动"
          >
            <RefreshCw
              size={12.5}
              strokeWidth={1.5}
              className={loading ? "spin" : ""}
              aria-hidden="true"
            />
          </ToneButton>
          <ToneButton
            variant="ghost"
            size="icon-sm"
            className="h-6 w-6 text-[var(--tone-ink-muted)]"
            onClick={onClose}
            aria-label="关闭 Git 改动"
            title="关闭"
          >
            <X size={13} strokeWidth={1.5} aria-hidden="true" />
          </ToneButton>
        </div>
      </div>

      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-transparent">
        <div className="tone-scrollbar min-h-0 flex-1 space-y-2.5 overflow-y-auto p-2.5">
          {error && (
            <ToneAlert
              tone="destructive"
              action={
                <ToneButton variant="ghost" size="xs" disabled={loading} onClick={onRefresh}>
                  重试
                </ToneButton>
              }
            >
              <span className="break-words">{error}</span>
            </ToneAlert>
          )}
          {!diff && loading ? (
            <div
              className="flex items-center justify-center gap-2 py-10 text-xs text-[var(--tone-ink-muted)]"
              role="status"
            >
              <LoaderCircle size={14} strokeWidth={1.5} className="spin" aria-hidden="true" />
              <span>正在读取改动…</span>
            </div>
          ) : !diff && error ? null : diff?.is_git_repo === false ? (
            <ToneEmptyState compact title="当前项目不是 Git 仓库" />
          ) : files.length === 0 ? (
            <ToneEmptyState compact title="工作区无未提交改动" />
          ) : (
            files.map((file, idx) => {
              const defaultCollapsed = idx >= 3;
              const isCollapsed = collapsedFiles[file.path] ?? defaultCollapsed;
              const badge = statusBadgeInfo(file.status);
              const isReverting = revertingPath === file.path;
              const hunks =
                !isCollapsed && !file.binary
                  ? parseUnifiedDiffToToneHunks(file.diff, file.path)
                  : [];

              return (
                <section
                  key={file.path}
                  aria-label={`改动文件 ${file.path}`}
                  className="overflow-hidden rounded-[var(--tone-radius-lg)] bg-[var(--tone-bg-subtle)]/55"
                >
                  <div className="group/diff-file flex items-center justify-between gap-2 px-2.5 py-2 transition-colors duration-[var(--tone-dur-instant)] hover:bg-[var(--tone-bg-hover)]/65">
                    <ToneButton
                      variant="ghost"
                      size="xs"
                      onClick={() =>
                        setCollapsedFiles((prev) => ({
                          ...prev,
                          [file.path]: !isCollapsed,
                        }))
                      }
                      aria-expanded={!isCollapsed}
                      className="h-auto min-w-0 flex-1 justify-start gap-1.5 rounded-[var(--tone-radius-sm)] p-0 text-left font-normal hover:bg-transparent"
                      title={file.path}
                    >
                      {isCollapsed ? (
                        <ChevronRight
                          size={13}
                          strokeWidth={1.5}
                          className="shrink-0 text-[var(--tone-ink-muted)]"
                          aria-hidden="true"
                        />
                      ) : (
                        <ChevronDown
                          size={13}
                          strokeWidth={1.5}
                          className="shrink-0 text-[var(--tone-ink-muted)]"
                          aria-hidden="true"
                        />
                      )}
                      <ToneBadge
                        tone={badge.tone}
                        icon={null}
                        className="min-w-[20px] shrink-0 justify-center px-1.5 py-0 font-mono"
                      >
                        {badge.code}
                      </ToneBadge>
                      <span className="flex-1 truncate font-mono text-xs text-[var(--tone-ink)]">
                        {file.path}
                      </span>
                      {!file.binary && (
                        <span className="tone-tabular inline-flex shrink-0 items-center gap-1 font-sans text-xs tabular-nums">
                          {file.insertions > 0 && (
                            <span className="text-[var(--tone-success-ink)]">
                              +{file.insertions}
                            </span>
                          )}
                          {file.deletions > 0 && (
                            <span className="text-[var(--tone-danger-ink)]">-{file.deletions}</span>
                          )}
                        </span>
                      )}
                    </ToneButton>

                    <ToneButton
                      variant="ghost"
                      size="icon-sm"
                      disabled={Boolean(revertingPath)}
                      className={`h-6 w-6 shrink-0 text-[var(--tone-ink-muted)] transition-opacity duration-[var(--tone-dur-instant)] hover:enabled:bg-[var(--tone-danger-soft)] hover:enabled:text-[var(--tone-danger-ink)] ${
                        isReverting
                          ? "opacity-100"
                          : "tone-hover-reveal opacity-0 group-focus-within/diff-file:opacity-100 group-hover/diff-file:opacity-100 focus-visible:opacity-100"
                      }`}
                      aria-label={`放弃改动 ${file.path}`}
                      title="放弃此文件改动"
                      onClick={() => setConfirmPath(file.path)}
                    >
                      {isReverting ? (
                        <LoaderCircle
                          size={12}
                          strokeWidth={1.5}
                          className="spin"
                          aria-hidden="true"
                        />
                      ) : (
                        <RotateCcw size={12} strokeWidth={1.5} aria-hidden="true" />
                      )}
                    </ToneButton>
                  </div>

                  {!isCollapsed && (
                    <div className="border-t border-[var(--tone-border-subtle)] bg-[var(--tone-bg-surface)]">
                      {file.binary ? (
                        <ToneEmptyState
                          compact
                          title="二进制文件已修改"
                          className="rounded-none bg-transparent py-4"
                        />
                      ) : hunks.length === 0 ? (
                        <ToneEmptyState
                          compact
                          title="无行级差异预览"
                          className="rounded-none bg-transparent py-4"
                        />
                      ) : (
                        <ToneDiffViewer
                          filename={hunks.length > 1 ? `${hunks.length} 处片段` : "行级差异"}
                          hunks={hunks}
                          locale="zh"
                          className="rounded-none border-0"
                        />
                      )}
                    </div>
                  )}
                </section>
              );
            })
          )}
        </div>
        <ToneProgressiveBlur edge="bottom" height={18} intensity="subtle" sticky />
      </div>

      <ToneConfirmDialog
        open={Boolean(confirmPath)}
        onClose={() => setConfirmPath(null)}
        onConfirm={() => {
          if (!confirmPath) return;
          const target = confirmPath;
          setConfirmPath(null);
          void onRevertFile(target);
        }}
        title="放弃文件改动"
        message={confirmPath ? `将还原 ${confirmPath} 的未提交修改，此操作不可撤销。` : undefined}
        confirmLabel="确认放弃"
        cancelLabel="取消"
        destructive
        loading={Boolean(confirmPath && revertingPath === confirmPath)}
        locale="zh"
      />
    </m.aside>
  );
});
